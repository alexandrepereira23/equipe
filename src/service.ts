import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { checkTransition, DomainError, MESSAGE_TYPES, PROVIDERS, slug, text, TOKEN_FIELDS } from './domain.js';
import type {
  Activity, Agent, Assignment, AuditEvent, Board, Decision, EventChange, EventQuery, Evidence, Message,
  NewMessageType, Project, Provider, RunResult, Status, Task, TaskDetails, TaskRun, TokenCounts, UsageSummary,
} from './domain.js';
import type { AgentAdapter, ExecutionWorkspace, RepositoryPaths, Store } from './ports.js';

export interface CreateTask {
  activityId: string;
  description: string;
  agentId: string;
  model?: string | undefined;
  effort?: string | undefined;
  dependencyIds?: string[] | undefined;
  acceptanceCriteria: string[];
  branch?: string | undefined;
  worktree?: string | undefined;
}

export interface Runner {
  adapters: Partial<Record<Provider, AgentAdapter>>;
  workspace: ExecutionWorkspace;
}

export interface ExecuteTask {
  canEdit?: boolean;
  resume?: boolean;
  signal?: AbortSignal;
}

function role(id: string): { provider: Provider; model: string; effort?: string } | undefined {
  if (id === 'coordenador' || id === 'coordenacao') return { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' };
  if (id === 'frontend') return { provider: 'antigravity', model: 'gemini-4-neon-medium' };
  return undefined;
}

export function providerModel(value: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/iu.test(text(value, 'o identificador do modelo'))) {
    throw new DomainError('invalid', 'Informe o identificador exato do modelo, sem espaços.');
  }
  return value;
}

export function safeOutput(value: string | null): string | null {
  if (!value?.trim()) return null;
  try { return text(value, 'a saída do provedor').slice(0, 8000); }
  catch { return '[Saída omitida: possível segredo ou caractere de controle.]'; }
}

const validCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function normalizedUsage(result: RunResult, resumeId: string | null, sessionId: string | null): TaskRun['usage'] {
  if (!result.usage) return null;
  const totals: TokenCounts = {};
  for (const field of TOKEN_FIELDS) {
    const count = result.usage.counts[field];
    if (!validCount(count)) continue;
    if (result.usage.scope === 'run') totals[field] = count;
    else if (sessionId) {
      const before = resumeId === null ? 0 : result.usage.before?.[field];
      if (validCount(before) && count >= before) totals[field] = count - before;
    }
  }
  return Object.keys(totals).length ? totals : null;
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
  constructor(private readonly store: Store, private readonly paths: RepositoryPaths, private readonly runner?: Runner) {}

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

  registerAgent(id: string, name: string, model?: string, provider?: Provider): Agent {
    id = slug(id);
    const known = role(id);
    const defaultModel = text(model ?? known?.model ?? '', 'o modelo padrão');
    const selected = provider ?? (defaultModel === 'manual' ? undefined : known?.provider);
    if (selected && !PROVIDERS.includes(selected)) throw new DomainError('invalid', 'Provedor desconhecido.');
    const agent: Agent = { id, name: text(name, 'o nome'), defaultModel, ...(selected ? { provider: selected } : {}) };
    return this.store.write(() => {
      if (this.store.findAgent(id)) throw new DomainError('conflict', 'Já existe um agente com esse identificador.');
      this.store.insertAgent(agent);
      return agent;
    });
  }

  listAgents(): Agent[] {
    return this.store.listAgents();
  }

  configureAgentProvider(id: string, provider: Provider): Agent {
    if (!PROVIDERS.includes(provider)) throw new DomainError('invalid', 'Provedor desconhecido.');
    return this.store.write(() => {
      const agent = this.agent(id);
      if (this.store.currentExecution()) throw new DomainError('conflict', 'Aguarde o fim da execução para configurar agentes.');
      this.store.setAgentProvider(id, provider);
      return { ...agent, provider };
    });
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
        activity, tasks: this.store.listTasks(activity.id).map((task) => {
          const lastRun = this.store.lastRun(task.id);
          return lastRun ? { ...task, lastRun } : task;
        }),
      })),
    }));
  }

  createTask(input: CreateTask): Task {
    return this.store.write(() => {
      const activity = this.activity(input.activityId);
      if (activity.status === 'concluida') throw new DomainError('conflict', 'A atividade está concluída.');
      const assignment = this.assignment(input.agentId, input.model, input.effort);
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
    return this.store.read(() => this.taskDetails(id));
  }

  private taskDetails(id: string): TaskDetails {
      const task = this.task(id);
      const activity = this.activity(task.activityId);
      return {
        task, activity, project: this.project(activity.projectId), agent: this.agent(task.agentId),
        dependencies: task.dependencyIds.map((dependencyId) => {
          const { id, description, status } = this.task(dependencyId);
          return { id, description, status };
        }),
        messages: this.store.listMessages(id), decisions: this.store.listDecisions(id),
        runs: this.store.listRuns(id), workspace: this.store.findWorkspace(id) ?? null,
      };
  }

  assignTask(id: string, agentId: string, model?: string, effort?: string): Task {
    return this.store.write(() => {
      const task = this.task(id);
      this.checkTaskNotRunning(id);
      if (task.status === 'concluida') throw new DomainError('conflict', 'Não é possível reatribuir uma tarefa concluída.');
      const to = this.assignment(agentId, model, effort);
      const from: Assignment = { agentId: task.agentId, model: task.model, ...(task.effort === undefined ? {} : { effort: task.effort }) };
      if (from.agentId === to.agentId && from.model === to.model && from.effort === to.effort) return task;
      this.store.setTaskAssignment(id, to);
      this.event(this.activity(task.activityId).projectId, { type: 'task.assignment_changed', taskId: id, from, to });
      return this.task(id);
    });
  }

  changeTaskStatus(id: string, status: Status): Task {
    return this.store.write(() => {
      const task = this.task(id);
      this.checkTaskNotRunning(id);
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

  /** Reserva uma tentativa antes de qualquer operação assíncrona ou chamada ao provedor. */
  async executeTask(id: string, options: ExecuteTask = {}): Promise<TaskRun> {
    const runner = this.runner;
    if (!runner) throw new DomainError('invalid', 'Execução de agentes não configurada.');
    const signal = options.signal ?? new AbortController().signal;
    const { context, resume, initial } = this.store.write(() => {
      const active = this.store.currentExecution();
      if (active) throw new DomainError('conflict', `Já existe uma execução reservada (${active.runId}, PID ${active.pid}, host ${active.host}).`);
      const context = this.taskDetails(id);
      const { task, project, agent, dependencies } = context;
      if (task.status === 'concluida') throw new DomainError('conflict', 'Tarefa concluída não pode ser executada.');
      const open = dependencies.filter((dependency) => dependency.status !== 'concluida');
      if (open.length) throw new DomainError('conflict', `Dependências não concluídas: ${open.map((item) => item.id).join(', ')}.`);
      const provider = agent.provider ?? role(agent.id)?.provider;
      if (!provider || task.model === 'manual') throw new DomainError('invalid', 'Tarefa sem provedor de execução ou com modelo manual. Configure o agente e atribua um modelo.');
      const requestedModel = providerModel(task.model);
      const effort = task.effort ?? (provider === 'codex' ? role(agent.id)?.effort : undefined) ?? null;
      const previous = context.runs.at(-1);
      const resume = options.resume ? previous : undefined;
      if (options.resume && (!resume || !resume.sessionId || resume.agentId !== agent.id || resume.provider !== provider ||
          resume.requestedModel !== requestedModel || resume.effort !== effort || (options.canEdit && !resume.canEdit))) {
        throw new DomainError('conflict', 'Não há sessão retomável na última tentativa com essa atribuição e modo de edição.');
      }
      const canEdit = resume?.canEdit ?? options.canEdit ?? false;
      const initial: TaskRun = {
        id: randomUUID(), taskId: id, agentId: agent.id, provider, requestedModel, effort, state: 'executando',
        startedAt: this.now(), finishedAt: null, canEdit, workingDirectory: project.repositoryPath, workspace: null,
        resumedFrom: resume?.id ?? null, sessionId: resume?.sessionId ?? null, effectiveModel: null, summary: null,
        error: null, usage: null, usageObservation: null,
      };
      this.store.saveRun(initial);
      this.store.lockExecution(initial.id, process.pid, hostname());
      this.setRunTaskStatus(task, project.id, 'em-andamento');
      this.event(project.id, { type: 'run.started', taskId: id, runId: initial.id, provider, model: requestedModel, effort, resumedFrom: initial.resumedFrom }, initial.startedAt);
      return { context, resume, initial };
    });
    const { task, project } = context;
    let run = initial;
    const checkpoint = (next: TaskRun, change?: EventChange) => {
      this.store.write(() => {
        this.store.saveRun(next);
        if (change) this.event(project.id, change);
      });
      run = next;
    };
    const saveSession = (sessionId: string) => {
      if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/iu.test(sessionId)) throw new DomainError('invalid', 'ID de sessão inválido na resposta do provedor.');
      if (run.sessionId && run.sessionId !== sessionId) throw new DomainError('conflict', 'O provedor devolveu uma sessão diferente da sessão esperada.');
      if (!run.sessionId) checkpoint({ ...run, sessionId }, { type: 'run.session', taskId: id, runId: run.id, sessionId });
    };
    let result: RunResult;
    let executingProvider = false;
    try {
      signal.throwIfAborted();
      const adapter = runner.adapters[run.provider];
      if (!adapter || adapter.id !== run.provider) throw new DomainError('invalid', 'Provedor indisponível nesta instalação.');
      if (run.canEdit) {
        const workspace = context.workspace ?? await runner.workspace.plan(project, task);
        const next = { ...run, workspace, workingDirectory: workspace.path };
        this.store.write(() => {
          if (!context.workspace) this.store.insertWorkspace(id, workspace);
          this.store.saveRun(next);
        });
        run = next;
        await runner.workspace.ensure(project, workspace);
        checkpoint(run, { type: 'run.workspace', taskId: id, runId: run.id, workspace });
      } else {
        const workingDirectory = await runner.workspace.readOnly(project);
        checkpoint({ ...run, workingDirectory });
      }
      if (resume && run.workingDirectory !== resume.workingDirectory) throw new DomainError('conflict', 'O diretório da sessão mudou.');
      signal.throwIfAborted();
      executingProvider = true;
      result = await adapter.execute({ context, model: run.requestedModel, effort: run.effort,
        directory: run.workingDirectory, originalDirectory: project.repositoryPath, canEdit: run.canEdit,
        resumeSessionId: resume?.sessionId ?? null, onSession: saveSession, signal });
      executingProvider = false;
      if (result.sessionId) saveSession(result.sessionId);
      if ((result.effectiveModel !== null && result.effectiveModel !== run.requestedModel) ||
          (result.selectedModel && result.selectedModel !== run.requestedModel)) {
        result = { ...result, state: 'falha', error: { code: 'modelo-divergente', message: 'O provedor reportou um modelo diferente do solicitado.' } };
      }
    } catch (error) {
      result = {
        state: signal.aborted ? 'interrompida' : 'falha', sessionId: null, effectiveModel: null, summary: null, usage: null,
        ...(executingProvider ? { isolationUncertain: true } : {}),
        error: signal.aborted ? { code: 'interrompida', message: 'Execução interrompida.' }
          : { code: executingProvider ? 'provedor' : 'preparacao', message: error instanceof DomainError ? error.message : 'Não foi possível executar a tentativa.' },
      };
    }
    if (signal.aborted && result.state === 'sucesso') {
      result = { ...result, state: 'interrompida', error: { code: 'interrompida', message: 'Execução interrompida.' } };
    }
    const selectedModel = safeOutput(result.selectedModel ?? null);
    const finished: TaskRun = { ...run, state: result.state, finishedAt: this.now(), effectiveModel: safeOutput(result.effectiveModel),
      ...(selectedModel ? { selectedModel } : {}), ...(result.isolationUncertain ? { recoveryRequired: true } : {}),
      summary: safeOutput(result.summary), error: result.error && { code: safeOutput(result.error.code) ?? 'provedor',
        message: safeOutput(result.error.message) ?? 'Erro do provedor.' },
      usage: normalizedUsage(result, resume?.sessionId ?? null, run.sessionId), usageObservation: result.usage };
    return this.store.write(() => {
      this.store.saveRun(finished);
      this.setRunTaskStatus(this.task(id), project.id, finished.state === 'sucesso' ? 'em-revisao' : 'bloqueada');
      this.event(project.id, { type: 'run.finished', taskId: id, runId: run.id, state: result.state,
        effectiveModel: finished.effectiveModel, errorCode: finished.error?.code ?? null });
      if (!result.isolationUncertain) this.store.unlockExecution(run.id);
      return finished;
    });
  }

  /** Só o operador pode confirmar que processos filhos de uma tentativa perdida pararam. */
  recoverExecution(runId: string, confirmed: boolean): TaskRun {
    if (!confirmed) throw new DomainError('invalid', 'Confirme que o provedor e seus processos filhos pararam.');
    return this.store.write(() => {
      const lock = this.store.currentExecution();
      if (!lock || lock.runId !== runId) throw new DomainError('not-found', 'Execução reservada não encontrada.');
      if (lock.host !== hostname()) throw new DomainError('conflict', 'Recupere no mesmo computador que iniciou a execução.');
      try { process.kill(lock.pid, 0); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
          const run = required(this.store.listRuns().find((item) => item.id === runId), 'Execução não encontrada.');
          const task = this.task(run.taskId);
          const projectId = this.activity(task.activityId).projectId;
          const recovered: TaskRun = run.state === 'executando' ? { ...run, state: 'interrompida', finishedAt: this.now(),
            error: { code: 'encerramento-abrupto', message: 'Executor saiu sem registrar o término; recuperação confirmada pelo operador.' } }
            : { ...run, recoveryRequired: false };
          this.store.saveRun(recovered);
          if (run.state === 'executando') {
            this.setRunTaskStatus(task, projectId, 'bloqueada');
            this.event(projectId, { type: 'run.finished', taskId: task.id, runId, state: 'interrompida', effectiveModel: null, errorCode: 'encerramento-abrupto' });
          }
          this.event(projectId, { type: 'run.recovered', taskId: task.id, runId });
          this.store.unlockExecution(runId);
          return recovered;
        }
      }
      throw new DomainError('conflict', 'O processo da execução pode ainda estar ativo.');
    });
  }

  getUsage(): UsageSummary[] {
    return this.store.read(() => {
      const runs = this.store.listRuns().filter((run) => run.state !== 'executando');
      return PROVIDERS.map((provider) => {
        const matching = runs.filter((run) => run.provider === provider);
        const totals: TokenCounts = {};
        const observed: TokenCounts = {};
        for (const { usage } of matching) for (const field of TOKEN_FIELDS) {
          const count = usage?.[field];
          if (count !== undefined) {
            observed[field] = (observed[field] ?? 0) + 1;
            totals[field] = (totals[field] ?? 0) + count;
          }
        }
        return { provider, runs: matching.length, totals, observed };
      });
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

  private assignment(agentId: string, model?: string, effort?: string): Assignment {
    const agent = this.agent(agentId);
    if (effort !== undefined && !/^[a-z][a-z0-9-]{0,31}$/u.test(effort)) throw new DomainError('invalid', 'Esforço inválido.');
    return { agentId: agent.id, model: model === undefined ? agent.defaultModel : text(model, 'o modelo'),
      ...(effort === undefined ? {} : { effort }) };
  }

  private checkTaskNotRunning(id: string): void {
    const lock = this.store.currentExecution();
    if (lock && this.store.lastRun(id)?.id === lock.runId) throw new DomainError('conflict', 'A tarefa tem uma execução reservada.');
  }

  private setRunTaskStatus(task: Task, projectId: string, status: Status): void {
    if (task.status === status) return;
    checkTransition(task.status, status);
    this.store.setTaskStatus(task.id, status);
    this.event(projectId, { type: 'task.status_changed', taskId: task.id, from: task.status, to: status });
  }

  private event(projectId: string, change: EventChange, createdAt = this.now()): void {
    this.store.appendEvent({ projectId, change, createdAt });
  }

  private saveMessage(task: Task, message: Message): void {
    this.store.insertMessage(message);
    this.event(this.activity(task.activityId).projectId, { type: 'message.recorded', taskId: task.id, messageId: message.id }, message.createdAt);
  }
}
