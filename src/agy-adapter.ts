import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { RunResult } from './domain.js';
import type { AgentAdapter, ExecutionInput } from './ports.js';
import { approvalNotice, counters, decode, executionError, nativePath, object, prompt, runNative, stopped, string } from './provider-runtime.js';
import type { JsonObject, ProcessResult } from './provider-runtime.js';

const agyFields = { input_tokens: 'input', output_tokens: 'output', cache_read_tokens: 'cachedInput',
  thinking_tokens: 'reasoning', total_tokens: 'total' } as const;

export function hasAgyModel(catalog: string, model: string): boolean {
  return catalog.split(/\r?\n/u).some((line) => line.trim().split(/\s+/u)[0] === model);
}

export function agyStream(input: ExecutionInput): { onLine(line: string): void; finish(process: ProcessResult): RunResult } {
  let sessionId: string | null = null, selectedModel: string | null = null;
  let terminal: JsonObject | undefined;
  let denied = false, mismatch = false, badPolicy = false, initialized = false;
  const session = (id: unknown) => {
    const received = string(id);
    if (!received) return;
    if ((sessionId && received !== sessionId) || (input.resumeSessionId && received !== input.resumeSessionId)) { mismatch = true; return; }
    if (!sessionId) { input.onSession(received); sessionId = received; }
  };
  return {
    onLine(line) {
      const item = object(decode(line));
      if (!item) throw new Error('Evento agy inválido.');
      if (item.event === 'init') {
        const init = object(item.init);
        if (initialized || !init) throw new Error('Inicialização agy inválida.');
        initialized = true;
        selectedModel = string(init.model);
        session(item.conversation_id);
        badPolicy ||= init.permission_mode !== 'request-review' || typeof init.cwd !== 'string' || relative(input.directory, init.cwd) !== '';
      } else if (item.event === 'step_update') {
        const step = object(item.step_update);
        const toolError = object(object(step?.tool_info)?.error);
        session(step?.conversation_id);
        if (toolError) denied ||= approvalNotice.test(`${string(toolError.type) ?? ''}: ${string(toolError.message) ?? ''}`);
        if (step?.subagent_info || /^(?:define_subagent|invoke_subagent|start_background_task)$/u.test(string(step?.tool_name) ?? '')) badPolicy = true;
      } else if (item.event === 'result') {
        if (terminal) throw new Error('Mais de um resultado em uma tentativa agy.');
        terminal = object(item.result);
        session(terminal?.conversation_id);
      }
    },
    finish(result) {
      const summary = string(terminal?.response);
      const usage = terminal?.usage && !(terminal.num_turns === 0) ? { scope: 'session' as const, counts: counters(terminal.usage, agyFields) } : null;
      const meta = { sessionId, summary, usage: usage || null, effectiveModel: string(terminal?.model), ...(selectedModel ? { selectedModel } : {}) };
      if (input.signal.aborted || terminal?.status === 'CANCELED' || terminal?.status === 'INTERRUPTED' || result.signal) {
        return { ...stopped('interrompida', 'Turno Antigravity interrompido.', 'interrompida'), ...meta };
      }
      if (mismatch) return { ...stopped('sessao-divergente', 'Antigravity retornou uma sessão diferente da solicitada.'), ...meta, usage: null };
      if ((selectedModel && selectedModel !== input.model) || (meta.effectiveModel && meta.effectiveModel !== input.model)) {
        return { ...stopped('modelo-divergente', 'Antigravity reportou um modelo diferente do solicitado.'), ...meta };
      }
      if (badPolicy) return { ...stopped('politica', 'Antigravity reportou diretório, permissões ou delegação incompatíveis com a execução.'), ...meta, isolationUncertain: true };
      const error = `${string(terminal?.error) ?? ''}\n${result.stderr}`;
      if (denied || approvalNotice.test(error) || terminal?.status === 'WAITING') {
        return { ...stopped('aprovacao', 'Uma ferramenta do Antigravity foi negada ou aguarda autorização não disponível em headless.', 'aprovacao-pendente'), ...meta };
      }
      if (result.code !== 0 || terminal?.status !== 'SUCCESS') return { ...meta, state: 'falha', error: executionError(error) };
      if (!initialized || !sessionId || !selectedModel || !summary) return {
        ...stopped('protocolo', 'Antigravity não confirmou sessão, modelo selecionado ou resposta no stream JSON.'), ...meta,
      };
      return { ...meta, state: 'sucesso', error: null };
    },
  };
}

function permissionPath(path: string): string {
  // A sintaxe action(target) não tem escape documentado para estes delimitadores.
  if (/[()*\x00-\x1f]/u.test(path)) throw new Error('Caminho incompatível com a política do Antigravity.');
  return path.replaceAll('\\', '/');
}

export function agySettings(input: ExecutionInput): string {
  return JSON.stringify({ toolPermission: 'request-review', agentMode: input.canEdit ? 'accept-edits' : '',
    allowNonWorkspaceAccess: false, permissions: { deny: [
      'command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)',
      ...(input.canEdit ? [`write_file(${permissionPath(input.originalDirectory)})`, `write_file(${permissionPath(join(input.directory, '.git'))})`] : ['write_file(*)']),
    ] } });
}

async function noHooks(input: ExecutionInput): Promise<boolean> {
  for (const root of new Set([input.directory, input.originalDirectory, join(homedir(), '.gemini', 'config')])) {
    const file = root === join(homedir(), '.gemini', 'config') ? join(root, 'hooks.json') : join(root, '.agents', 'hooks.json');
    try { await lstat(file); return false; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return false; }
  }
  return true;
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id = 'antigravity';

  async execute(input: ExecutionInput): Promise<RunResult> {
    let binary: string;
    try { binary = await nativePath('agy', process.env.EQUIPE_AGY_BIN); }
    catch { return stopped('provedor-indisponivel', 'Antigravity CLI não localizada. Instale agy ou configure EQUIPE_AGY_BIN.'); }
    if (/orchestrator/iu.test(input.model)) return stopped('modelo-indisponivel', 'Perfis Orchestrator não são aceitos na execução de um único agente.');
    if (!(await noHooks(input))) return stopped('politica', 'Há arquivo de hooks do Antigravity ativo ou não verificável. Use um perfil e projeto sem hooks.');
    let settings: string;
    try { settings = agySettings(input); }
    catch { return stopped('politica', 'O caminho não pode ser representado nas regras de permissão do Antigravity.'); }
    if (input.effort !== null) return stopped('esforco-indisponivel', 'Para Antigravity, escolha a variante de esforço pelo ID exato listado em agy models.');
    const querySignal = AbortSignal.any([input.signal, AbortSignal.timeout(20_000)]);
    try {
      const models = await runNative(binary, ['models'], { signal: querySignal });
      if (models.code !== 0) return { ...stopped('catalogo', 'Não foi possível consultar agy models.'), error: executionError(models.stderr) };
      if (!hasAgyModel(models.stdout, input.model)) return stopped('modelo-indisponivel', 'Modelo ausente na saída de agy models. Informe o slug exato.');
      const help = await runNative(binary, ['--help'], { signal: querySignal });
      const combined = `${help.stdout}\n${help.stderr}`;
      if (!['--input-format', '--output-format', '--model', '--settings', '--sandbox', '--disable-slash-commands',
        ...(input.canEdit ? ['accept-edits'] : []), ...(input.resumeSessionId ? ['--conversation'] : [])].every((flag) => combined.includes(flag))) {
        return stopped('cli-incompativel', 'Esta versão de agy não oferece os controles headless exigidos. Consulte agy --help.');
      }
    } catch {
      return input.signal.aborted ? stopped('interrompida', 'Consulta interrompida.', 'interrompida') :
        stopped('catalogo', 'Não foi possível validar o catálogo ou as opções de agy. Execute agy models após o login interativo.');
    }
    if (input.signal.aborted) return stopped('interrompida', 'Turno interrompido antes de iniciar.', 'interrompida');
    const stream = agyStream(input);
    try {
      const result = await runNative(binary, ['--input-format', 'stream-json', '--output-format', 'stream-json',
        '--model', input.model, '--sandbox', '--disable-slash-commands', '--settings', settings,
        ...(input.canEdit ? ['--mode', 'accept-edits'] : []), ...(input.resumeSessionId ? ['--conversation', input.resumeSessionId] : [])],
      { cwd: input.directory, input: `${JSON.stringify({ event: 'user', message: { content: prompt(input) } })}\n`,
        signal: input.signal, onLine: stream.onLine });
      return stream.finish(result);
    } catch {
      return { ...(input.signal.aborted ? stopped('interrompida', 'Turno Antigravity interrompido.', 'interrompida')
        : stopped('protocolo', 'O stream headless do Antigravity falhou ou retornou um formato inesperado.')), isolationUncertain: true };
    }
  }
}
