export const STATUSES = ['pendente', 'em-andamento', 'bloqueada', 'em-revisao', 'concluida'] as const;
export type Status = (typeof STATUSES)[number];

export const MESSAGE_TYPES = ['duvida', 'aviso'] as const;
export type NewMessageType = (typeof MESSAGE_TYPES)[number];

export const TRANSITIONS: Readonly<Record<Status, readonly Status[]>> = {
  pendente: ['em-andamento', 'bloqueada'],
  'em-andamento': ['bloqueada', 'em-revisao'],
  bloqueada: ['pendente', 'em-andamento'],
  'em-revisao': ['em-andamento', 'bloqueada', 'concluida'],
  concluida: [],
};

export class DomainError extends Error {
  constructor(
    public readonly code: 'invalid' | 'not-found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export function checkTransition(from: Status, to: Status): void {
  if (!STATUSES.includes(to)) throw new DomainError('invalid', 'Estado desconhecido.');
  if (!TRANSITIONS[from].includes(to)) {
    throw new DomainError('conflict', `Transição inválida: ${from} → ${to}.`);
  }
}

// Proteção complementar: texto livre não permite detectar todos os segredos.
const credentialPatterns = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/iu,
  /\bBearer\s+[\w.+/=-]{8,}/iu,
  /\b(?:sk-(?:proj-|ant-)?[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|glpat-[\w-]{16,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/u,
  /\b(?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|senha|secret)\s*["']?\s*[:=]\s*["']?[^\s"']{3,}/iu,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
  /[?&](?:token|access_token|api[_-]?key|password)=[^&\s]+/iu,
];

export function text(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DomainError('invalid', `Informe ${label}.`);
  }
  if (credentialPatterns.some((pattern) => pattern.test(value))) {
    throw new DomainError('invalid', 'Possível credencial detectada. Remova-a antes de registrar o texto.');
  }
  // Bloqueia NUL e controles de terminal, mas permite tabulação e texto multilinha.
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/u.test(value)) {
    throw new DomainError('invalid', `${label} contém caracteres de controle inválidos.`);
  }
  return value;
}

export function slug(value: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(text(value, 'um identificador')) || value.length > 64) {
    throw new DomainError('invalid', 'Use um identificador de até 64 caracteres com letras minúsculas, números e hífens.');
  }
  return value;
}

export interface Project {
  id: string;
  repositoryPath: string;
}

export interface Agent {
  id: string;
  name: string;
  defaultModel: string;
  provider?: Provider;
}

export interface Activity {
  id: string;
  projectId: string;
  request: string;
  status: Status;
  createdAt: string;
}

export interface Assignment {
  agentId: string;
  model: string;
  effort?: string;
}

export const PROVIDERS = ['codex', 'antigravity'] as const;
export type Provider = (typeof PROVIDERS)[number];
export const TOKEN_FIELDS = ['input', 'output', 'cachedInput', 'cacheWriteInput', 'reasoning', 'total'] as const;
export type TokenCounts = Partial<Record<(typeof TOKEN_FIELDS)[number], number>>;
export type UsageObservation =
  | { scope: 'run'; counts: TokenCounts }
  // A referência precisa ser da mesma sessão, imediatamente antes da tentativa.
  | { scope: 'session'; counts: TokenCounts; before?: TokenCounts };

export interface Workspace {
  branch: string;
  path: string;
  baseCommit: string;
}

export type RunOutcome = 'sucesso' | 'falha' | 'interrompida' | 'aprovacao-pendente';
export interface RunError { code: string; message: string }
export interface RunResult {
  state: RunOutcome;
  summary: string | null;
  sessionId: string | null;
  effectiveModel: string | null;
  selectedModel?: string;
  usage: UsageObservation | null;
  error: RunError | null;
  /** O processo ou ferramentas que ele iniciou podem ainda estar em execução. */
  isolationUncertain?: boolean;
}

export interface TaskRun {
  id: string;
  taskId: string;
  agentId: string;
  provider: Provider;
  requestedModel: string;
  effort: string | null;
  state: RunOutcome | 'executando';
  startedAt: string;
  finishedAt: string | null;
  canEdit: boolean;
  workingDirectory: string;
  workspace: Workspace | null;
  resumedFrom: string | null;
  sessionId: string | null;
  effectiveModel: string | null;
  selectedModel?: string;
  summary: string | null;
  error: RunError | null;
  usage: TokenCounts | null;
  usageObservation: UsageObservation | null;
  recoveryRequired?: boolean;
}

export interface UsageSummary {
  provider: Provider;
  runs: number;
  totals: TokenCounts;
  observed: TokenCounts;
}

export interface Evidence {
  id: string;
  taskId: string;
  content: string;
  createdAt: string;
}

export interface Task extends Assignment {
  id: string;
  activityId: string;
  description: string;
  status: Status;
  dependencyIds: string[];
  acceptanceCriteria: string[];
  branch: string | null;
  worktree: string | null;
  evidence: Evidence[];
  createdAt: string;
}

interface MessageFields {
  id: string;
  taskId: string;
  senderId: string;
  recipientId: string;
  subject: string;
  content: string;
  createdAt: string;
}

export type Message = MessageFields & (
  | { type: NewMessageType; replyToId: null }
  | { type: 'resposta'; replyToId: string }
);

export interface Decision {
  id: string;
  projectId: string;
  authorId: string;
  subject: string;
  content: string;
  taskIds: string[];
  createdAt: string;
}

export type EventChange =
  | { type: 'activity.created'; activityId: string }
  | { type: 'activity.status_changed'; activityId: string; from: Status; to: Status }
  | { type: 'task.created'; taskId: string; activityId: string }
  | { type: 'task.status_changed'; taskId: string; from: Status; to: Status }
  | { type: 'task.assignment_changed'; taskId: string; from: Assignment | null; to: Assignment }
  | { type: 'task.evidence_recorded'; taskId: string; evidenceId: string }
  | { type: 'run.started'; taskId: string; runId: string; provider: Provider; model: string; effort: string | null; resumedFrom: string | null }
  | { type: 'run.workspace'; taskId: string; runId: string; workspace: Workspace }
  | { type: 'run.session'; taskId: string; runId: string; sessionId: string }
  | { type: 'run.finished'; taskId: string; runId: string; state: RunOutcome; effectiveModel: string | null; errorCode: string | null }
  | { type: 'run.recovered'; taskId: string; runId: string }
  | { type: 'message.recorded'; taskId: string; messageId: string }
  | { type: 'decision.recorded'; decisionId: string; taskIds: string[] };

export interface NewEvent {
  projectId: string;
  createdAt: string;
  change: EventChange;
}

export interface AuditEvent extends NewEvent {
  sequence: number;
}

export interface EventQuery {
  projectId?: string;
  after?: number;
  limit?: number;
}

export interface Board {
  project: Project;
  activities: Array<{ activity: Activity; tasks: Array<Task & { lastRun?: TaskRun }> }>;
}

export interface TaskDetails {
  task: Task;
  activity: Activity;
  project: Project;
  agent: Agent;
  dependencies: Array<Pick<Task, 'id' | 'description' | 'status'>>;
  messages: Message[];
  decisions: Decision[];
  runs: TaskRun[];
  workspace: Workspace | null;
}
