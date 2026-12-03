import { createRequire } from 'node:module';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Codex } from '@openai/codex-sdk';
import type { ModelReasoningEffort, ThreadEvent, ThreadOptions } from '@openai/codex-sdk';
import type { RunResult, TokenCounts } from './domain.js';
import type { AgentAdapter, ExecutionInput } from './ports.js';
import { approvalNotice, counters, decode, executionError, nativePath, object, prompt, providerEnvironment, runNative, stopped } from './provider-runtime.js';

const codexFields = { input_tokens: 'input', output_tokens: 'output', cached_input_tokens: 'cachedInput',
  cache_write_input_tokens: 'cacheWriteInput', reasoning_output_tokens: 'reasoning', total_tokens: 'total' } as const;
const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
const config = [
  'model_provider="openai"', 'forced_login_method="chatgpt"', 'mcp_servers={}', 'plugins={}', 'notify=[]',
  'features.hooks=false', 'features.apps=false', 'features.multi_agent=false', 'agents.enabled=false',
  'features.memories=false', 'allow_login_shell=false', 'sandbox_workspace_write.writable_roots=[]',
  'sandbox_workspace_write.exclude_tmpdir_env_var=true', 'sandbox_workspace_write.exclude_slash_tmp=true',
  'shell_environment_policy.inherit="none"',
  ...(process.platform === 'win32' ? ['windows.sandbox="unelevated"'] : []),
];

async function bundledCodex(): Promise<string> {
  const require = createRequire(import.meta.url);
  const base = require.resolve('@openai/codex/package.json');
  const { platform, arch } = process;
  const target = ({ win32: `pc-windows-msvc`, linux: `unknown-linux-musl`, darwin: `apple-darwin` } as Record<string, string>)[platform];
  if (!target || !['x64', 'arm64'].includes(arch)) throw new Error('Plataforma sem binário Codex.');
  const prefix = arch === 'x64' ? 'x86_64' : 'aarch64';
  const native = createRequire(base).resolve(`@openai/codex-${platform}-${arch}/package.json`);
  const home = join(dirname(native), 'vendor', `${prefix}-${target}`);
  const exe = platform === 'win32' ? 'codex.exe' : 'codex';
  for (const folder of ['bin', 'codex']) {
    try { return await nativePath('codex', join(home, folder, exe)); } catch { /* layout alternativo do pacote */ }
  }
  throw new Error('Binário Codex não localizado.');
}

// O SDK 0.166 entrega totais de thread. Busca o snapshot do próprio Codex antes
// do turno, em vez de supor que ninguém usou a sessão desde a última tentativa.
async function codexBaseline(id: string): Promise<TokenCounts | undefined> {
  if (!/^[0-9a-f-]{36}$/iu.test(id)) return undefined;
  try {
    const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    const match = entries.filter((entry) => entry.isFile() && entry.name.endsWith(`-${id}.jsonl`));
    if (match.length !== 1 || !match[0]) return undefined;
    const path = join(match[0].parentPath, match[0].name);
    if ((await stat(path)).size > 32_000_000) return undefined;
    let baseline: TokenCounts | undefined;
    let foundSession = false;
    for (const line of (await readFile(path, 'utf8')).split(/\r?\n/u)) {
      if (!line.trim()) continue;
      const record = object(decode(line));
      const payload = object(record?.payload);
      if (record?.type === 'session_meta') foundSession = payload?.id === id;
      if (record?.type === 'event_msg' && payload?.type === 'token_count') {
        const total = object(payload.info)?.total_token_usage;
        if (total) baseline = counters(total, codexFields);
      }
    }
    return foundSession ? baseline : undefined;
  } catch { return undefined; }
}

export async function consumeCodex(events: AsyncIterable<ThreadEvent>, input: ExecutionInput, before?: TokenCounts): Promise<RunResult> {
  let sessionId: string | null = null, summary: string | null = null, failure: string | null = null;
  let completed = false, denied = false, rerouted = false, streamFailed = false;
  let usage: RunResult['usage'] = null;
  try {
    for await (const event of events) {
      if (event.type === 'thread.started') {
        input.onSession(event.thread_id);
        sessionId = event.thread_id;
      } else if (event.type === 'turn.completed') {
        completed = true;
        usage = { scope: 'session', counts: counters(event.usage, codexFields), ...(before ? { before } : {}) };
      } else if (event.type === 'turn.failed' || event.type === 'error') {
        failure = event.type === 'error' ? event.message : event.error.message;
      } else if (event.type === 'item.completed') {
        const item = event.item;
        if (item.type === 'agent_message') summary = item.text;
        if (item.type === 'error') {
          rerouted ||= /model rerouted|model\/rerouted/iu.test(item.message);
          denied ||= approvalNotice.test(item.message);
        }
        if (item.type === 'command_execution') denied ||= approvalNotice.test(item.aggregated_output);
      }
    }
  } catch (error) { streamFailed = true; failure = error instanceof Error ? error.message : ''; }
  const result = { sessionId, summary, usage, effectiveModel: null };
  if (input.signal.aborted) return { ...stopped('interrompida', 'Turno Codex interrompido.', 'interrompida'), ...result, isolationUncertain: true };
  if (rerouted) return { ...stopped('modelo-divergente', 'Codex reportou redirecionamento de modelo. O resultado não foi aceito.'), ...result };
  if (denied || (failure && approvalNotice.test(failure))) return {
    ...stopped('aprovacao', 'Uma ferramenta do Codex exigiu autorização que não é concedida em modo não interativo.', 'aprovacao-pendente'), ...result,
  };
  if (!completed || !sessionId || !summary?.trim() || failure !== null) return { ...result, state: 'falha', error: executionError(failure ?? ''),
    ...(streamFailed && !completed && sessionId ? { isolationUncertain: true } : {}) };
  // JSONL não expõe metadado positivo do modelo que serviu a resposta.
  return { ...result, state: 'sucesso', error: null };
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex';

  async execute(input: ExecutionInput): Promise<RunResult> {
    let binary: string;
    try { binary = process.env.EQUIPE_CODEX_BIN ? await nativePath('codex', process.env.EQUIPE_CODEX_BIN) : await bundledCodex(); }
    catch { return stopped('provedor-indisponivel', 'Codex indisponível. Instale as dependências opcionais do SDK ou configure EQUIPE_CODEX_BIN.'); }
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]);
    let catalog: unknown;
    try {
      const login = await runNative(binary, ['login', 'status'], { signal });
      if (login.code !== 0 || !/logged in using chatgpt/iu.test(`${login.stdout}\n${login.stderr}`)) {
        return stopped('autenticacao', 'Use codex login para entrar com ChatGPT antes de executar. Chaves não são utilizadas pelo equipe.');
      }
      const models = await runNative(binary, ['debug', 'models', '-c', 'model_provider="openai"'], { signal });
      if (models.code !== 0) return stopped('catalogo', 'Não foi possível consultar o catálogo local do Codex.');
      catalog = object(decode(models.stdout))?.models;
      if (!Array.isArray(catalog)) return stopped('catalogo', 'O Codex não devolveu o catálogo de modelos esperado.');
    } catch {
      return input.signal.aborted ? stopped('interrompida', 'Consulta interrompida.', 'interrompida') :
        stopped('catalogo', 'Não foi possível consultar o login ou catálogo do Codex. Confira a versão da CLI.');
    }
    const model = (catalog as unknown[]).map(object).find((entry) => entry?.slug === input.model && entry.visibility !== 'hide');
    if (!model) return stopped('modelo-indisponivel', 'Modelo ausente no catálogo do Codex. Confira codex debug models ou /model.');
    let effort: ModelReasoningEffort | undefined;
    if (input.effort !== null) {
      effort = efforts.find((value) => value === input.effort);
      const supported: unknown = model.supported_reasoning_levels;
      if (!effort || (Array.isArray(supported) && !(supported as unknown[]).some((entry) => object(entry)?.effort === effort))) {
        return stopped('esforco-indisponivel', 'Esforço não aceito para este modelo Codex.');
      }
    }
    const before = input.resumeSessionId ? await codexBaseline(input.resumeSessionId) : undefined;
    if (input.signal.aborted) return stopped('interrompida', 'Turno interrompido antes de iniciar.', 'interrompida');
    const codex = new Codex({ codexPathOverride: binary, env: providerEnvironment(), configOverrides: config });
    const options: ThreadOptions = { model: input.model, workingDirectory: input.directory, approvalPolicy: 'never',
      sandboxMode: input.canEdit ? 'workspace-write' : 'read-only', networkAccessEnabled: false, webSearchMode: 'disabled',
      ...(effort === undefined ? {} : { modelReasoningEffort: effort }) };
    const thread = input.resumeSessionId ? codex.resumeThread(input.resumeSessionId, options) : codex.startThread(options);
    const { events } = await thread.runStreamed(prompt(input), { signal: input.signal });
    return consumeCodex(events, input, before);
  }
}
