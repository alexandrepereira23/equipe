import type {
  Activity, Agent, Assignment, AuditEvent, Decision, Evidence, Message, NewEvent, Project, Provider,
  RunResult, Status, Task, TaskDetails, TaskRun, Workspace,
} from './domain.js';

export interface RepositoryPaths {
  /** Valida a raiz de um working tree existente, sem alterá-lo. */
  validate(path: string): Promise<string>;
}

export type SyncOperation<T> = () => T & (T extends PromiseLike<unknown> ? never : unknown);

export interface Store {
  read<T>(operation: SyncOperation<T>): T;
  write<T>(operation: SyncOperation<T>): T;
  findProject(id: string): Project | undefined;
  findProjectByPath(path: string): Project | undefined;
  listProjects(): Project[];
  insertProject(project: Project): void;
  findAgent(id: string): Agent | undefined;
  listAgents(): Agent[];
  insertAgent(agent: Agent): void;
  setAgentProvider(id: string, provider: Provider | null): void;
  findActivity(id: string): Activity | undefined;
  listActivities(projectId: string): Activity[];
  insertActivity(activity: Activity): void;
  setActivityStatus(id: string, status: Status): void;
  findTask(id: string): Task | undefined;
  listTasks(activityId: string): Task[];
  insertTask(task: Task): void;
  setTaskStatus(id: string, status: Status): void;
  setTaskAssignment(id: string, assignment: Assignment): void;
  insertEvidence(evidence: Evidence): void;
  findMessage(id: string): Message | undefined;
  listMessages(taskId: string): Message[];
  insertMessage(message: Message): void;
  listDecisions(taskId: string): Decision[];
  insertDecision(decision: Decision): void;
  appendEvent(event: NewEvent): void;
  listEvents(after: number, limit: number, projectId?: string): AuditEvent[];
  findWorkspace(taskId: string): Workspace | undefined;
  insertWorkspace(taskId: string, workspace: Workspace): void;
  listRuns(taskId?: string): TaskRun[];
  lastRun(taskId: string): TaskRun | undefined;
  saveRun(run: TaskRun): void;
  currentExecution(): { runId: string; pid: number; host: string } | undefined;
  lockExecution(runId: string, pid: number, host: string): void;
  unlockExecution(runId: string): void;
}

export interface ExecutionInput {
  context: Pick<TaskDetails, 'task' | 'activity' | 'project' | 'agent' | 'dependencies' | 'messages' | 'decisions'>;
  model: string;
  effort: string | null;
  directory: string;
  /** Raiz original, nunca concedida como diretório gravável. */
  originalDirectory: string;
  canEdit: boolean;
  resumeSessionId: string | null;
  onSession(id: string): void;
  signal: AbortSignal;
}

/** O adaptador não altera o quadro nem conversa diretamente com outro agente. */
export interface AgentAdapter {
  readonly id: Provider;
  execute(input: ExecutionInput): Promise<RunResult>;
}

export interface ExecutionWorkspace {
  plan(project: Project, task: Task): Promise<Workspace>;
  ensure(project: Project, workspace: Workspace): Promise<void>;
  readOnly(project: Project): Promise<string>;
}
