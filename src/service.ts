import { randomUUID } from 'node:crypto';
import { checkTransition, DomainError, MESSAGE_TYPES, slug, text } from './domain.js';
import type {
  Activity, Agent, Assignment, AuditEvent, Board, Decision, EventChange, EventQuery, Evidence, Message,
  NewMessageType, Project, Status, Task, TaskDetails,
} from './domain.js';
import type { RepositoryPaths, Store } from './ports.js';

export interface CreateTask {
  activityId: string;
  description: string;
  agentId: string;
  model?: string | undefined;
  dependencyIds?: string[] | undefined;
  acceptanceCriteria: string[];
  branch?: string | undefined;
  worktree?: string | undefined;
}

export interface RecordMessage {
  taskId: string;
  senderId: string;
  recipientId: string;
  type: NewMessageType;
  subject: string;
  content: string;
}

export interface RecordDecision {
  authorId: string;
  subject: string;
  content: string;
  taskIds: string[];
}

function required<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new DomainError('not-found', message);
  return value;
}

export class TeamService {
  constructor(private readonly store: Store, private readonly paths: RepositoryPaths) {}

  async registerProject(id: string, path: string): Promise<Project> {
    id = slug(id);
    const repositoryPath = text(await this.paths.validate(text(path, 'o caminho do repositório')), 'o caminho do repositório');
    return this.store.write(() => {
      if (this.store.findProject(id)) throw new DomainError('conflict', 'Já existe um projeto com esse identificador.');
      if (this.store.findProjectByPath(repositoryPath)) throw new DomainError('conflict', 'Esse caminho já está cadastrado.');
      const project: Project = { id, repositoryPath };
      this.store.insertProject(project);
      return project;
    });
  }

  listProjects(): Project[] {
    return this.store.listProjects();
  }

  registerAgent(id: string, name: string, defaultModel: string): Agent {
    const agent: Agent = { id: slug(id), name: text(name, 'o nome'), defaultModel: text(defaultModel, 'o modelo padrão') };
    return this.store.write(() => {
      if (this.store.findAgent(id)) throw new DomainError('conflict', 'Já existe um agente com esse identificador.');
      this.store.insertAgent(agent);
      return agent;
    });
  }

  listAgents(): Agent[] {
    return this.store.listAgents();
  }

  createActivity(projectId: string, request: string): Activity {
    return this.store.write(() => {
      const project = this.project(projectId);
      const activity: Activity = {
        id: randomUUID(), projectId: project.id, request: text(request, 'o pedido original'),
        status: 'pendente', createdAt: this.now(),
      };
      this.store.insertActivity(activity);
      this.event(project.id, { type: 'activity.created', activityId: activity.id }, activity.createdAt);
      return activity;
    });
  }

  changeActivityStatus(id: string, status: Status): Activity {
    return this.store.write(() => {
      const activity = this.activity(id);
      checkTransition(activity.status, status);
      if (status === 'concluida') {
        const tasks = this.store.listTasks(id);
        if (tasks.length === 0) {
          throw new DomainError('conflict', 'Cadastre pelo menos uma tarefa antes de concluir a atividade.');
        }
        if (tasks.some((task) => task.status !== 'concluida')) {
          throw new DomainError('conflict', 'Conclua as tarefas da atividade antes de encerrá-la.');
        }
      }
      this.store.setActivityStatus(id, status);
      this.event(activity.projectId, { type: 'activity.status_changed', activityId: id, from: activity.status, to: status });
      return { ...activity, status };
    });
  }

  getBoard(projectId: string): Board {
    return this.store.read(() => ({
      project: this.project(projectId),
      activities: this.store.listActivities(projectId).map((activity) => ({
        activity, tasks: this.store.listTasks(activity.id),
      })),
    }));
  }

  createTask(input: CreateTask): Task {
    return this.store.write(() => {
      const activity = this.activity(input.activityId);
      if (activity.status === 'concluida') throw new DomainError('conflict', 'A atividade está concluída.');
      const assignment = this.assignment(input.agentId, input.model);
      if (input.acceptanceCriteria.length === 0) throw new DomainError('invalid', 'Informe pelo menos um critério de aceite.');
      const dependencyIds = [...new Set(input.dependencyIds)];
      for (const id of dependencyIds) {
        const dependency = this.task(id);
        if (this.activity(dependency.activityId).projectId !== activity.projectId) {
          throw new DomainError('invalid', 'As dependências devem pertencer ao mesmo projeto.');
        }
      }
      const task: Task = {
        id: randomUUID(), activityId: activity.id, ...assignment, status: 'pendente',
        description: text(input.description, 'a descrição'),
        acceptanceCriteria: input.acceptanceCriteria.map((criterion) => text(criterion, 'o critério de aceite')),
        dependencyIds,
        branch: input.branch === undefined ? null : text(input.branch, 'a branch'),
        worktree: input.worktree === undefined ? null : text(input.worktree, 'a worktree'),
        evidence: [], createdAt: this.now(),
      };
      this.store.insertTask(task);
      this.event(activity.projectId, { type: 'task.created', taskId: task.id, activityId: activity.id }, task.createdAt);
      this.event(activity.projectId, { type: 'task.assignment_changed', taskId: task.id, from: null, to: assignment }, task.createdAt);
      return task;
    });
  }

  getTaskDetails(id: string): TaskDetails {
    return this.store.read(() => {
      const task = this.task(id);
      const activity = this.activity(task.activityId);
      return {
        task, activity, project: this.project(activity.projectId), agent: this.agent(task.agentId),
        dependencies: task.dependencyIds.map((dependencyId) => {
          const { id, description, status } = this.task(dependencyId);
          return { id, description, status };
        }),
        messages: this.store.listMessages(id), decisions: this.store.listDecisions(id),
      };
    });
  }

  assignTask(id: string, agentId: string, model?: string): Task {
    return this.store.write(() => {
      const task = this.task(id);
      if (task.status === 'concluida') throw new DomainError('conflict', 'Não é possível reatribuir uma tarefa concluída.');
      const to = this.assignment(agentId, model);
      const from: Assignment = { agentId: task.agentId, model: task.model };
      if (from.agentId === to.agentId && from.model === to.model) return task;
      this.store.setTaskAssignment(id, to);
      this.event(this.activity(task.activityId).projectId, { type: 'task.assignment_changed', taskId: id, from, to });
      return { ...task, ...to };
    });
  }

  changeTaskStatus(id: string, status: Status): Task {
    return this.store.write(() => {
      const task = this.task(id);
      checkTransition(task.status, status);
      if (status === 'concluida') {
        const open = task.dependencyIds.filter((dependencyId) => this.task(dependencyId).status !== 'concluida');
        if (open.length) throw new DomainError('conflict', `Dependências não concluídas: ${open.join(', ')}.`);
        if (!task.evidence.length) throw new DomainError('conflict', 'Registre pelo menos uma evidência antes de concluir a tarefa.');
      }
      this.store.setTaskStatus(id, status);
      this.event(this.activity(task.activityId).projectId, { type: 'task.status_changed', taskId: id, from: task.status, to: status });
      return { ...task, status };
    });
  }

  recordEvidence(taskId: string, content: string): Evidence {
    return this.store.write(() => {
      const task = this.task(taskId);
      const evidence: Evidence = { id: randomUUID(), taskId, content: text(content, 'a evidência'), createdAt: this.now() };
      this.store.insertEvidence(evidence);
      this.event(this.activity(task.activityId).projectId, { type: 'task.evidence_recorded', taskId, evidenceId: evidence.id }, evidence.createdAt);
      return evidence;
    });
  }

  recordMessage(input: RecordMessage): Message {
    return this.store.write(() => {
      if (!MESSAGE_TYPES.includes(input.type)) throw new DomainError('invalid', 'Use aviso ou duvida para uma nova mensagem.');
      const task = this.task(input.taskId);
      const message: Message = {
        id: randomUUID(), taskId: task.id, senderId: this.agent(input.senderId).id,
        recipientId: this.agent(input.recipientId).id, type: input.type, replyToId: null,
        subject: text(input.subject, 'o assunto'), content: text(input.content, 'o conteúdo'), createdAt: this.now(),
      };
      this.saveMessage(task, message);
      return message;
    });
  }

  answerQuestion(questionId: string, content: string): Message {
    return this.store.write(() => {
      const question = required(this.store.findMessage(questionId), 'Mensagem não encontrada.');
      if (question.type !== 'duvida') throw new DomainError('invalid', 'A mensagem indicada não é uma dúvida.');
      const message: Message = {
        id: randomUUID(), taskId: question.taskId, senderId: question.recipientId, recipientId: question.senderId,
        type: 'resposta', replyToId: question.id, subject: `Re: ${question.subject}`,
        content: text(content, 'a resposta'), createdAt: this.now(),
      };
      this.saveMessage(this.task(message.taskId), message);
      return message;
    });
  }

  recordDecision(input: RecordDecision): Decision {
    return this.store.write(() => {
      const taskIds = [...new Set(input.taskIds)];
      const [projectId, ...otherProjects] = taskIds.map((id) => this.activity(this.task(id).activityId).projectId);
      if (projectId === undefined) throw new DomainError('invalid', 'Informe pelo menos uma tarefa afetada.');
      if (otherProjects.some((id) => id !== projectId)) throw new DomainError('invalid', 'As tarefas afetadas devem pertencer ao mesmo projeto.');
      const decision: Decision = {
        id: randomUUID(), projectId, authorId: this.agent(input.authorId).id, taskIds,
        subject: text(input.subject, 'o assunto'), content: text(input.content, 'o conteúdo'), createdAt: this.now(),
      };
      this.store.insertDecision(decision);
      this.event(projectId, { type: 'decision.recorded', decisionId: decision.id, taskIds }, decision.createdAt);
      return decision;
    });
  }

  listEvents({ projectId, after = 0, limit = 100 }: EventQuery = {}): AuditEvent[] {
    if (!Number.isSafeInteger(after) || after < 0) throw new DomainError('invalid', 'O cursor deve ser um inteiro não negativo.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new DomainError('invalid', 'O limite deve ser um inteiro de 1 a 1000.');
    if (projectId !== undefined) this.project(projectId);
    return this.store.listEvents(after, limit, projectId);
  }

  private now(): string { return new Date().toISOString(); }
  private project(id: string): Project { return required(this.store.findProject(id), 'Projeto não encontrado.'); }
  private agent(id: string): Agent { return required(this.store.findAgent(id), 'Agente não encontrado.'); }
  private activity(id: string): Activity { return required(this.store.findActivity(id), 'Atividade não encontrada.'); }
  private task(id: string): Task { return required(this.store.findTask(id), 'Tarefa não encontrada.'); }

  private assignment(agentId: string, model?: string): Assignment {
    const agent = this.agent(agentId);
    return { agentId: agent.id, model: model === undefined ? agent.defaultModel : text(model, 'o modelo') };
  }

  private event(projectId: string, change: EventChange, createdAt = this.now()): void {
    this.store.appendEvent({ projectId, change, createdAt });
  }

  private saveMessage(task: Task, message: Message): void {
    this.store.insertMessage(message);
    this.event(this.activity(task.activityId).projectId, { type: 'message.recorded', taskId: task.id, messageId: message.id }, message.createdAt);
  }
}
