import type { Activity, Agent, AuditEvent, Board, Project, Task, TaskDetails } from './domain.js';

function lines(values: string[], empty: string): string {
  return values.length ? values.join('\n') : empty;
}

export const projectLine = (project: Project): string => `${project.id} | ${project.repositoryPath}`;
export const agentLine = (agent: Agent): string => `${agent.id} | ${agent.name} | ${agent.defaultModel}`;
export const activityLine = (activity: Activity): string => `${activity.id} [${activity.status}]`;
export const taskLine = (task: Task): string => `${task.id} [${task.status}] (${task.agentId} / ${task.model})`;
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
      lines(tasks.map((task) => `  ${taskLine(task)} — ${task.description}`), '  Nenhuma tarefa.'),
    ].join('\n')), 'Nenhuma atividade.'),
  ].join('\n');
}

export function renderTask({ task, activity, project, agent, dependencies, messages, decisions }: TaskDetails): string {
  return [
    `Tarefa ${taskLine(task)}`, task.description, `Projeto: ${project.id}`, `Atividade: ${activityLine(activity)}`,
    `Responsável: ${agent.name}`, `Criação: ${task.createdAt}`, `Branch: ${task.branch ?? '—'}`, `Worktree: ${task.worktree ?? '—'}`,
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
