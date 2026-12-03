import type {
  Activity, Agent, Assignment, AuditEvent, Decision, Evidence, Message, NewEvent, Project, Status, Task,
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
}

/** Contrato para uma etapa futura. A etapa 1 não fornece nem chama adaptadores. */
export interface AgentAdapter {
  readonly id: string;
  execute(input: { project: Project; task: Task }, signal?: AbortSignal): Promise<{
    summary: string;
    evidence: string[];
  }>;
}
