import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { DomainError } from './domain.js';
import type { Activity, Agent, Assignment, AuditEvent, Decision, Evidence, Message, NewEvent, Project, Status, Task } from './domain.js';
import type { Store, SyncOperation } from './ports.js';
import { APPLICATION_ID, SCHEMA_V1, SCHEMA_VERSION } from './schema.js';

type TaskRow = Omit<Task, 'acceptanceCriteria' | 'dependencyIds' | 'evidence'> & {
  criteriaJson: string; dependencyJson: string; evidenceJson: string;
};
type DecisionRow = Omit<Decision, 'taskIds'> & { tasksJson: string };
type EventRow = Omit<AuditEvent, 'change'> & { changeJson: string };

// Projeções tipadas sobre as colunas do esquema local versionado (não sobre entradas da CLI).
const PROJECT = 'SELECT id, repository_path AS repositoryPath FROM projects';
const AGENT = 'SELECT id, name, default_model AS defaultModel FROM agents';
const ACTIVITY = 'SELECT id, project_id AS projectId, request, status, created_at AS createdAt FROM activities';
const MESSAGE = `SELECT id, task_id AS taskId, sender_id AS senderId, recipient_id AS recipientId,
  type, reply_to_id AS replyToId, subject, content, created_at AS createdAt FROM messages`;
const TASK = `SELECT t.id, t.activity_id AS activityId, t.description, t.agent_id AS agentId, t.model, t.status,
  t.acceptance_criteria AS criteriaJson, t.branch, t.worktree, t.created_at AS createdAt,
  (SELECT json_group_array(dependency_id ORDER BY rowid) FROM task_dependencies WHERE task_id = t.id) AS dependencyJson,
  (SELECT json_group_array(json_object('id', id, 'taskId', task_id, 'content', content, 'createdAt', created_at) ORDER BY rowid)
    FROM evidence WHERE task_id = t.id) AS evidenceJson
  FROM tasks t`;

function toTask({ criteriaJson, dependencyJson, evidenceJson, ...columns }: TaskRow): Task {
  return { ...columns, acceptanceCriteria: JSON.parse(criteriaJson), dependencyIds: JSON.parse(dependencyJson), evidence: JSON.parse(evidenceJson) };
}

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private writing = false;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
    try {
      this.db.exec('PRAGMA busy_timeout = 5000');
      this.migrate();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  read<T>(operation: SyncOperation<T>): T { return this.transaction('BEGIN', operation); }
  write<T>(operation: SyncOperation<T>): T { return this.transaction('BEGIN IMMEDIATE', operation); }

  findProject(id: string): Project | undefined { return this.one(`${PROJECT} WHERE id = ?`, id); }
  findProjectByPath(path: string): Project | undefined { return this.one(`${PROJECT} WHERE repository_path = ?`, path); }
  listProjects(): Project[] { return this.all(`${PROJECT} ORDER BY id`); }
  insertProject({ id, repositoryPath }: Project): void {
    this.run('INSERT INTO projects (id, repository_path) VALUES (?, ?)', id, repositoryPath);
  }

  findAgent(id: string): Agent | undefined { return this.one(`${AGENT} WHERE id = ?`, id); }
  listAgents(): Agent[] { return this.all(`${AGENT} ORDER BY id`); }
  insertAgent({ id, name, defaultModel }: Agent): void {
    this.run('INSERT INTO agents (id, name, default_model) VALUES (?, ?, ?)', id, name, defaultModel);
  }

  findActivity(id: string): Activity | undefined { return this.one(`${ACTIVITY} WHERE id = ?`, id); }
  listActivities(projectId: string): Activity[] { return this.all(`${ACTIVITY} WHERE project_id = ? ORDER BY rowid`, projectId); }
  insertActivity({ id, projectId, request, status, createdAt }: Activity): void {
    this.run('INSERT INTO activities (id, project_id, request, status, created_at) VALUES (?, ?, ?, ?, ?)', id, projectId, request, status, createdAt);
  }
  setActivityStatus(id: string, status: Status): void { this.run('UPDATE activities SET status = ? WHERE id = ?', status, id); }

  findTask(id: string): Task | undefined {
    const row = this.one<TaskRow>(`${TASK} WHERE t.id = ?`, id);
    return row && toTask(row);
  }
  listTasks(activityId: string): Task[] {
    return this.all<TaskRow>(`${TASK} WHERE t.activity_id = ? ORDER BY t.rowid`, activityId).map(toTask);
  }
  insertTask(task: Task): void {
    this.run(`INSERT INTO tasks (id, activity_id, description, agent_id, model, status, acceptance_criteria, branch, worktree, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, task.id, task.activityId, task.description, task.agentId, task.model,
    task.status, JSON.stringify(task.acceptanceCriteria), task.branch, task.worktree, task.createdAt);
    for (const dependencyId of task.dependencyIds) {
      this.run('INSERT INTO task_dependencies (task_id, dependency_id) VALUES (?, ?)', task.id, dependencyId);
    }
  }
  setTaskStatus(id: string, status: Status): void { this.run('UPDATE tasks SET status = ? WHERE id = ?', status, id); }
  setTaskAssignment(id: string, { agentId, model }: Assignment): void {
    this.run('UPDATE tasks SET agent_id = ?, model = ? WHERE id = ?', agentId, model, id);
  }
  insertEvidence({ id, taskId, content, createdAt }: Evidence): void {
    this.run('INSERT INTO evidence (id, task_id, content, created_at) VALUES (?, ?, ?, ?)', id, taskId, content, createdAt);
  }

  findMessage(id: string): Message | undefined { return this.one(`${MESSAGE} WHERE id = ?`, id); }
  listMessages(taskId: string): Message[] { return this.all(`${MESSAGE} WHERE task_id = ? ORDER BY rowid`, taskId); }
  insertMessage(message: Message): void {
    this.run(`INSERT INTO messages (id, task_id, sender_id, recipient_id, type, reply_to_id, subject, content, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, message.id, message.taskId, message.senderId, message.recipientId,
    message.type, message.replyToId, message.subject, message.content, message.createdAt);
  }

  listDecisions(taskId: string): Decision[] {
    return this.all<DecisionRow>(`SELECT d.id, d.project_id AS projectId, d.author_id AS authorId, d.subject,
      d.content, d.created_at AS createdAt,
      (SELECT json_group_array(task_id ORDER BY rowid) FROM decision_tasks WHERE decision_id = d.id) AS tasksJson
      FROM decisions d JOIN decision_tasks dt ON dt.decision_id = d.id WHERE dt.task_id = ? ORDER BY d.rowid`, taskId)
      .map(({ tasksJson, ...row }) => ({ ...row, taskIds: JSON.parse(tasksJson) }));
  }
  insertDecision(decision: Decision): void {
    this.run('INSERT INTO decisions (id, project_id, author_id, subject, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      decision.id, decision.projectId, decision.authorId, decision.subject, decision.content, decision.createdAt);
    for (const taskId of decision.taskIds) {
      this.run('INSERT INTO decision_tasks (decision_id, task_id) VALUES (?, ?)', decision.id, taskId);
    }
  }

  appendEvent(event: NewEvent): void {
    this.run('INSERT INTO events (project_id, created_at, change) VALUES (?, ?, ?)', event.projectId, event.createdAt, JSON.stringify(event.change));
  }
  listEvents(after: number, limit: number, projectId?: string): AuditEvent[] {
    const query = 'SELECT sequence, project_id AS projectId, created_at AS createdAt, change AS changeJson FROM events WHERE sequence > ?';
    const rows = projectId === undefined
      ? this.all<EventRow>(`${query} ORDER BY sequence LIMIT ?`, after, limit)
      : this.all<EventRow>(`${query} AND project_id = ? ORDER BY sequence LIMIT ?`, after, projectId, limit);
    return rows.map(({ changeJson, ...row }) => ({ ...row, change: JSON.parse(changeJson) }));
  }

  private migrate(): void {
    const header = () => this.one<{ app: number; version: number }>(`SELECT application_id AS app, user_version AS version
      FROM pragma_application_id, pragma_user_version`);
    const current = header();
    if (current?.app === APPLICATION_ID && current.version === SCHEMA_VERSION) return;
    this.write(() => {
      const locked = header();
      if (locked?.app === APPLICATION_ID && locked.version === SCHEMA_VERSION) return;
      if (locked?.app === 0 && locked.version === 0 && !this.one('SELECT 1 FROM sqlite_schema LIMIT 1')) {
        this.db.exec(SCHEMA_V1);
        this.db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${SCHEMA_VERSION}`);
        return;
      }
      throw new DomainError('conflict', 'O arquivo não é um banco vazio nem um banco compatível do equipe.');
    });
  }

  private transaction<T>(begin: 'BEGIN' | 'BEGIN IMMEDIATE', operation: () => T): T {
    this.db.exec(begin);
    this.writing = begin === 'BEGIN IMMEDIATE';
    try {
      const result = operation();
      if (((typeof result === 'object' && result !== null) || typeof result === 'function') &&
          'then' in result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => {});
        throw new TypeError('A operação da transação precisa ser síncrona.');
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.writing = false;
    }
  }

  private one<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row === undefined ? undefined : { ...row } as T;
  }
  private all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params).map((row) => ({ ...row }) as T);
  }
  private run(sql: string, ...params: SQLInputValue[]): void {
    if (!this.writing || !this.db.isTransaction) throw new Error('Gravação fora de uma transação de escrita.');
    this.db.prepare(sql).run(...params);
  }
}
