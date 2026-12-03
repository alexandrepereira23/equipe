import { TOKEN_FIELDS } from './domain.js';
import type { Activity, Agent, AuditEvent, Board, Project, Task, TaskDetails, TaskRun, UsageSummary } from './domain.js';

function lines(values: string[], empty: string): string {
  return values.length ? values.join('\n') : empty;
}

export const projectLine = (project: Project): string => `${project.id} | ${project.repositoryPath}`;
export const agentLine = (agent: Agent): string => `${agent.id} | ${agent.name} | ${agent.defaultModel}${agent.provider ? ` | ${agent.provider}` : ''}`;
export const activityLine = (activity: Activity): string => `${activity.id} [${activity.status}]`;
export const taskLine = (task: Task): string => `${task.id} [${task.status}] (${task.agentId} / ${task.model}${task.effort ? ` / ${task.effort}` : ''})`;
export const eventLine = (event: AuditEvent): string =>
  `#${event.sequence} ${event.createdAt} ${event.projectId} ${JSON.stringify(event.change)}`;

export function renderList<T>(items: T[], render: (value: T) => string): string {
  return lines(items.map(render), 'Nenhum registro.');
}

export function renderBoard({ project, activities }: Board): string {
  return [
    projectLine(project),
    lines(activities.map(({ activity, tasks }) => [
      `\nAtividade ${activityLine(activity)} — ${activity.request}`,
      lines(tasks.map((task) => `  ${taskLine(task)} — ${task.description}${task.lastRun ? ` | Última execução: ${task.lastRun.state}` : ''}`), '  Nenhuma tarefa.'),
    ].join('\n')), 'Nenhuma atividade.'),
  ].join('\n');
}

export function renderTask({ task, activity, project, agent, dependencies, messages, decisions, runs, workspace }: TaskDetails): string {
  return [
    `Tarefa ${taskLine(task)}`, task.description, `Projeto: ${project.id}`, `Atividade: ${activityLine(activity)}`,
    `Responsável: ${agent.name}`, `Criação: ${task.createdAt}`, `Branch: ${task.branch ?? '—'}`, `Worktree: ${task.worktree ?? '—'}`,
    ...(workspace ? [`Branch gerenciada: ${workspace.branch}`, `Worktree gerenciado: ${workspace.path}`] : []),
    '\nExecuções:', lines(runs.map(renderRun), '  Nenhuma.'),
    '\nCritérios de aceite:', lines(task.acceptanceCriteria.map((criterion) => `  - ${criterion}`), '  Nenhum.'),
    '\nDependências:', lines(dependencies.map((dep) => `  - ${dep.id} [${dep.status}] ${dep.description}`), '  Nenhuma.'),
    '\nEvidências:', lines(task.evidence.map((item) => `  - ${item.id} (${item.createdAt}) ${item.content}`), '  Nenhuma.'),
    '\nMensagens:', lines(messages.map((msg) => [
      `  - ${msg.id} [${msg.type}] (${msg.createdAt}) ${msg.senderId} → ${msg.recipientId}: ${msg.subject}`,
      `    ${msg.content}${msg.replyToId ? `\n    Em resposta a ${msg.replyToId}` : ''}`,
    ].join('\n')), '  Nenhuma.'),
    '\nDecisões:', lines(decisions.map((decision) => [
      `  - ${decision.id} (${decision.createdAt}) ${decision.authorId}: ${decision.subject}`,
      `    ${decision.content}`, `    Tarefas afetadas: ${decision.taskIds.join(', ')}`,
    ].join('\n')), '  Nenhuma.'),
  ].join('\n');
}

export function renderRun(run: TaskRun): string {
  return [
    `${run.id} [${run.state}] ${run.provider} | Modelo solicitado: ${run.requestedModel}${run.effort ? ` (${run.effort})` : ''}`,
    `Modelo efetivo: ${run.effectiveModel ?? 'não confirmado'}${run.selectedModel ? ` | Selecionado pela CLI: ${run.selectedModel}` : ''}`,
    `Início: ${run.startedAt} | Término: ${run.finishedAt ?? '—'} | Sessão: ${run.sessionId ?? '—'}`,
    ...(run.workspace ? [`Branch: ${run.workspace.branch} | Worktree: ${run.workspace.path}`] : []),
    ...(run.summary ? [`Resumo do provedor: ${run.summary}`] : []),
    ...(run.error ? [`${run.error.code}: ${run.error.message}`] : []),
    ...(run.recoveryRequired ? [`Reserva mantida. Após verificar que o provedor e seus filhos pararam: equipe tarefa recuperar ${run.id} --confirmar`] : []),
  ].join('\n');
}

export function renderUsage(summaries: UsageSummary[]): string {
  const labels = { input: 'entrada', output: 'saída', cachedInput: 'entrada em cache', cacheWriteInput: 'gravação em cache',
    reasoning: 'raciocínio', total: 'total reportado' };
  return ['Tokens observados localmente pelo equipe. Não representam cota ou saldo de assinatura.', ...summaries.flatMap((summary) => [
    `${summary.provider === 'codex' ? 'Codex' : 'Antigravity'} — ${summary.runs} tentativa(s) encerrada(s)`,
    ...TOKEN_FIELDS.map((field) => `  ${labels[field]}: ${summary.totals[field] ?? 'indisponível'}${summary.observed[field] === undefined ? '' : ` (${summary.observed[field]}/${summary.runs} tentativas com dados)`}`),
  ])].join('\n');
}
