import { MESSAGE_TYPES, STATUSES } from './domain.js';

export const SCHEMA_VERSION = 2;
export const APPLICATION_ID = 0x45514950; // EQIP
const statuses = STATUSES.map((value) => `'${value}'`).join(', ');
const messageTypes = [...MESSAGE_TYPES, 'resposta'].map((value) => `'${value}'`).join(', ');

export const SCHEMA_V1 = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    repository_path TEXT NOT NULL UNIQUE
  ) STRICT;

  CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    default_model TEXT NOT NULL
  ) STRICT;

  CREATE TABLE activities (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    request TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (${statuses})),
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX activities_project ON activities(project_id);

  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    activity_id TEXT NOT NULL REFERENCES activities(id),
    description TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id),
    model TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (${statuses})),
    acceptance_criteria TEXT NOT NULL CHECK (json_type(acceptance_criteria) = 'array'),
    branch TEXT,
    worktree TEXT,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX tasks_activity ON tasks(activity_id);

  CREATE TABLE task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(id),
    dependency_id TEXT NOT NULL REFERENCES tasks(id) CHECK (dependency_id <> task_id),
    PRIMARY KEY (task_id, dependency_id)
  ) STRICT;

  CREATE TABLE evidence (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX evidence_task ON evidence(task_id);

  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    sender_id TEXT NOT NULL REFERENCES agents(id),
    recipient_id TEXT NOT NULL REFERENCES agents(id),
    type TEXT NOT NULL CHECK (type IN (${messageTypes})),
    reply_to_id TEXT,
    subject TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CHECK ((type = 'resposta') = (reply_to_id IS NOT NULL)),
    UNIQUE (task_id, id),
    FOREIGN KEY (task_id, reply_to_id) REFERENCES messages(task_id, id)
  ) STRICT;

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    author_id TEXT NOT NULL REFERENCES agents(id),
    subject TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE decision_tasks (
    decision_id TEXT NOT NULL REFERENCES decisions(id),
    task_id TEXT NOT NULL REFERENCES tasks(id),
    PRIMARY KEY (decision_id, task_id)
  ) STRICT;
  CREATE INDEX decision_tasks_task ON decision_tasks(task_id);

  CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id),
    created_at TEXT NOT NULL,
    change TEXT NOT NULL CHECK (json_type(change) = 'object')
  ) STRICT;
  CREATE INDEX events_project_sequence ON events(project_id, sequence);
`;

export const SCHEMA_V2 = `
  ALTER TABLE agents ADD COLUMN provider TEXT CHECK (provider IN ('codex', 'antigravity'));
  ALTER TABLE tasks ADD COLUMN effort TEXT;

  CREATE TABLE task_workspaces (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id),
    branch TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL UNIQUE,
    base_commit TEXT NOT NULL
  ) STRICT;

  CREATE TABLE task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id),
    data TEXT NOT NULL CHECK (json_type(data) = 'object')
  ) STRICT;
  CREATE INDEX task_runs_task ON task_runs(task_id);

  CREATE TABLE execution_lock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    run_id TEXT NOT NULL REFERENCES task_runs(id),
    pid INTEGER NOT NULL CHECK (pid > 0),
    host TEXT NOT NULL
  ) STRICT;
`;
