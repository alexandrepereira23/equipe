import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import type { RunError, RunResult, TokenCounts } from './domain.js';
import type { ExecutionInput } from './ports.js';

export type JsonObject = Record<string, unknown>;
export const object = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
export const string = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value : null;
export const decode = (value: string): unknown => JSON.parse(value) as unknown;

export function counters(value: unknown, fields: Record<string, keyof TokenCounts>): TokenCounts {
  const source = object(value);
  const result: TokenCounts = {};
  for (const [from, to] of Object.entries(fields)) {
    const count = source?.[from];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) result[to] = count;
  }
  return result;
}

export function stopped(code: string, message: string, state: RunResult['state'] = 'falha'): RunResult {
  return { state, error: { code, message }, sessionId: null, summary: null, effectiveModel: null, usage: null };
}

export function executionError(message: string): RunError {
  if (/unauthoriz|authenticat|not logged in|sign[ -]in required|login required|\b401\b/iu.test(message)) {
    return { code: 'autenticacao', message: 'Autenticação indisponível. Entre na conta pela CLI do provedor e tente novamente.' };
  }
  if (/invalid model|unknown model|model.{0,120}(?:not supported|not found|unavailable|not available|does not exist)|unsupported model|model_not_found/iu.test(message)) {
    return { code: 'modelo-indisponivel', message: 'O modelo solicitado não está disponível para este provedor ou conta.' };
  }
  if (/rate.limit|quota|capacity|usage.limit|\b429\b/iu.test(message)) {
    return { code: 'limite', message: 'O provedor reportou limite de uso ou capacidade.' };
  }
  if (/sandbox.{0,70}(?:unavailable|not available|setup|failed|not supported)/iu.test(message)) {
    return { code: 'sandbox', message: 'O provedor não conseguiu habilitar o sandbox exigido.' };
  }
  return { code: 'provedor', message: 'O provedor não concluiu o turno. Consulte a CLI do provedor para diagnosticar.' };
}

export const approvalNotice = /requires? (?:user |explicit )?(?:approval|permission|confirmation|consent)|(?:approval|permission|tool).{0,80}(?:denied|rejected|soft.denie[ds]|not granted)|not (?:allowed|approved) in (?:headless|print)|blocked by (?:a |the )?(?:permission|policy)|permission_denied|approval_required|approval policy is never|(?:skipping|not approving) .* (?:headless|non.interactive)/iu;

export function prompt(input: ExecutionInput): string {
  const { task, activity, dependencies } = input.context;
  return [
    'Execute apenas a tarefa abaixo, sem delegar a subagentes ou iniciar trabalho em segundo plano.',
    input.canEdit ? 'Edite somente arquivos deste worktree; não altere metadados Git.' : 'Somente leitura: não edite nem crie arquivos.',
    'Não faça commit, merge, push, deploy, acesso à rede nem alteração em outro diretório. Não exponha segredos.',
    'Ao fim, resuma o que de fato fez e o que não verificou. Se houver impedimento, explique-o; a conclusão depende de revisão humana.',
    input.resumeSessionId ? 'Retome a mesma tarefa e verifique as mudanças já existentes antes de repetir trabalho.' : '',
    JSON.stringify({ tarefa: task.description, pedido: activity.request, criterios: task.acceptanceCriteria,
      dependencias: dependencies.map(({ id, description }) => ({ id, description })) }),
  ].filter(Boolean).join('\n');
}

/** Só repassa dados do SO necessários para a CLI e para o login que ela já mantém. */
export function providerEnvironment(): Record<string, string> {
  const allow = /^(path|pathext|systemroot|windir|comspec|programfiles(?:\(x86\))?|programdata|os|homedrive|homepath|userprofile|username|user|home|localappdata|appdata|xdg_(?:runtime_dir|config_home|cache_home|data_home)|tmp|temp|tmpdir|lang|lc_.*|codepage|codex_home|dbus_session_bus_address|display|wayland_display)$/iu;
  return Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => value !== undefined && allow.test(name) ? [[name, value]] : []));
}

export async function nativePath(name: string, override?: string): Promise<string> {
  const suffix = process.platform === 'win32' ? '.exe' : '';
  if (override && (!isAbsolute(override) || (suffix && !override.toLowerCase().endsWith(suffix)))) throw new Error('Caminho do executável inválido.');
  const path = Object.entries(process.env).find(([key]) => /^PATH$/iu.test(key))?.[1] ?? '';
  const candidates = override ? [override] : path.split(delimiter).map((entry) => entry.replace(/^"(.*)"$/u, '$1'))
    .filter(isAbsolute).map((entry) => join(entry, name + suffix));
  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isFile()) {
        await access(candidate, constants.X_OK);
        return await realpath(candidate);
      }
    } catch { /* próximo diretório */ }
  }
  throw new Error('Executável não localizado.');
}

export interface ProcessResult { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }

/** Sem shell. Aguarda o fechamento dos pipes inclusive após cancelamento. */
export async function runNative(binary: string, args: string[], options: {
  signal: AbortSignal; cwd?: string; input?: string; onLine?: (line: string) => void;
}): Promise<ProcessResult> {
  options.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, { cwd: options.cwd ?? import.meta.dirname, env: providerEnvironment(), windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', pending = '';
    let problem: unknown;
    const stop = () => { proc.kill(); };
    options.signal.addEventListener('abort', stop, { once: true });
    if (options.signal.aborted) stop();
    proc.once('error', (error) => { problem ??= error; });
    proc.stdin.on('error', () => {});
    proc.stdin.end(options.input);
    proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (problem) return;
      try {
        if (options.onLine) {
          pending += chunk;
          let newline: number;
          while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline).trim();
            pending = pending.slice(newline + 1);
            if (line) options.onLine(line);
          }
          if (pending.length > 4_000_000) throw new Error('Linha excede limite.');
        } else {
          stdout += chunk;
          if (stdout.length > 4_000_000) throw new Error('Saída excede limite.');
        }
      } catch (error) { problem = error; stop(); }
    });
    proc.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-64_000); });
    proc.once('close', (code, signal) => {
      options.signal.removeEventListener('abort', stop);
      if (problem) { reject(problem); return; }
      try { if (pending.trim()) options.onLine?.(pending.trim()); }
      catch (error) { reject(error); return; }
      resolve({ code, signal, stdout, stderr });
    });
  });
}
