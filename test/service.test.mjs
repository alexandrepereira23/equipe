import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DomainError, STATUSES, SqliteStore, TeamService, checkTransition } from '../dist/index.js';

const paths = { validate: async (path) => path };

async function fixture(t, filename = ':memory:') {
  const store = new SqliteStore(filename);
  t.after(() => store.close());
  const team = new TeamService(store, paths);
  await team.registerProject('demo', 'repo-demo');
  team.registerAgent('pessoa', 'Pessoa', 'manual');
  const activity = team.createActivity('demo', 'Pedido original\ncom duas linhas.');
  return { team, activity, store };
}

function createTask(team, activityId, options = {}) {
  return team.createTask({ activityId, agentId: 'pessoa', description: 'Tarefa', acceptanceCriteria: ['Passar nos testes'], ...options });
}

function review(team, id) {
  team.changeTaskStatus(id, 'em-andamento');
  team.changeTaskStatus(id, 'em-revisao');
}

test('valida todas as combinações de estados, incluindo conclusão terminal', () => {
  const allowed = [
    'pendente/em-andamento', 'pendente/bloqueada', 'em-andamento/bloqueada', 'em-andamento/em-revisao',
    'bloqueada/pendente', 'bloqueada/em-andamento', 'em-revisao/em-andamento', 'em-revisao/bloqueada', 'em-revisao/concluida',
  ];
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      if (allowed.includes(`${from}/${to}`)) assert.doesNotThrow(() => checkTransition(from, to));
      else assert.throws(() => checkTransition(from, to), { code: 'conflict' });
    }
  }
  assert.throws(() => checkTransition('pendente', 'inexistente'), { code: 'invalid' });
});

test('exige dependências concluídas e evidência, sem evento quando a transição falha', async (t) => {
  const { team, activity } = await fixture(t);
  const dependency = createTask(team, activity.id);
  const task = createTask(team, activity.id, { dependencyIds: [dependency.id, dependency.id] });
  assert.deepEqual(task.dependencyIds, [dependency.id]);
  review(team, task.id);
  const events = team.listEvents();
  assert.throws(() => team.changeTaskStatus(task.id, 'concluida'), /Dependências não concluídas/);
  assert.deepEqual(team.listEvents(), events);
  assert.equal(team.getTaskDetails(task.id).task.status, 'em-revisao');
  review(team, dependency.id);
  team.recordEvidence(dependency.id, 'Validação do pré-requisito.');
  team.changeTaskStatus(dependency.id, 'concluida');
  assert.throws(() => team.changeTaskStatus(task.id, 'concluida'), /Registre pelo menos uma evidência/);
  const evidence = team.recordEvidence(task.id, 'Testes passaram.');
  const completed = team.changeTaskStatus(task.id, 'concluida');
  assert.equal(completed.status, 'concluida');
  assert.deepEqual(completed.evidence, [evidence]);
  assert.deepEqual(team.listEvents().at(-1).change, { type: 'task.status_changed', taskId: task.id, from: 'em-revisao', to: 'concluida' });
  assert.throws(() => team.changeTaskStatus(task.id, 'em-andamento'), { code: 'conflict' });
});

test('restringe dependências e decisões ao projeto, mas aceita tarefas de outras atividades do mesmo projeto', async (t) => {
  const { team, activity } = await fixture(t);
  await team.registerProject('outro', 'repo-outro');
  const ownTask = createTask(team, activity.id);
  const foreignTask = createTask(team, team.createActivity('outro', 'Outro pedido.').id);
  const secondActivity = team.createActivity('demo', 'Segunda atividade.');
  const task = createTask(team, secondActivity.id, { dependencyIds: [ownTask.id] });
  assert.deepEqual(task.dependencyIds, [ownTask.id]);
  assert.throws(() => createTask(team, activity.id, { dependencyIds: ['desconhecida'] }), { code: 'not-found' });
  assert.throws(() => createTask(team, activity.id, { dependencyIds: [foreignTask.id] }), /mesmo projeto/);
  const decision = { authorId: 'pessoa', subject: 'Escopo', content: 'Manter a entrega.' };
  assert.throws(() => team.recordDecision({ ...decision, taskIds: [] }), /pelo menos uma tarefa/);
  assert.throws(() => team.recordDecision({ ...decision, taskIds: [task.id, foreignTask.id] }), /mesmo projeto/);
  const saved = team.recordDecision({ ...decision, taskIds: [task.id, ownTask.id, ownTask.id] });
  assert.deepEqual(team.getTaskDetails(ownTask.id).decisions, [saved]);
  assert.deepEqual(team.getTaskDetails(task.id).decisions, [saved]);
  assert.deepEqual(team.getTaskDetails(foreignTask.id).decisions, []);
  assert.deepEqual(team.listEvents().at(-1).change, { type: 'decision.recorded', decisionId: saved.id, taskIds: [task.id, ownTask.id] });
  assert.ok(team.listEvents({ projectId: 'demo' }).every((event) => event.projectId === 'demo'));
});

test('não conclui atividade sem tarefas nem altera seu estado ou eventos', async (t) => {
  const { team, activity } = await fixture(t);
  team.changeActivityStatus(activity.id, 'em-andamento');
  team.changeActivityStatus(activity.id, 'em-revisao');

  const events = team.listEvents();
  assert.throws(() => team.changeActivityStatus(activity.id, 'concluida'), {
    code: 'conflict', message: 'Cadastre pelo menos uma tarefa antes de concluir a atividade.',
  });
  assert.equal(team.getBoard('demo').activities[0].activity.status, 'em-revisao');
  assert.deepEqual(team.listEvents(), events);
});

test('não conclui atividade com tarefa aberta nem altera seu estado ou eventos', async (t) => {
  const { team, activity } = await fixture(t);
  createTask(team, activity.id);
  team.changeActivityStatus(activity.id, 'em-andamento');
  team.changeActivityStatus(activity.id, 'em-revisao');

  const events = team.listEvents();
  assert.throws(() => team.changeActivityStatus(activity.id, 'concluida'), {
    code: 'conflict', message: 'Conclua as tarefas da atividade antes de encerrá-la.',
  });
  assert.equal(team.getBoard('demo').activities[0].activity.status, 'em-revisao');
  assert.deepEqual(team.listEvents(), events);
});

test('conclui atividade com pelo menos uma tarefa e todas concluídas', async (t) => {
  const { team, activity } = await fixture(t);
  const task = createTask(team, activity.id);
  team.changeActivityStatus(activity.id, 'em-andamento');
  team.changeActivityStatus(activity.id, 'em-revisao');
  review(team, task.id);
  team.recordEvidence(task.id, 'Checklist validado.');
  team.changeTaskStatus(task.id, 'concluida');
  team.changeActivityStatus(activity.id, 'concluida');
  assert.equal(team.getBoard('demo').activities[0].activity.status, 'concluida');
  assert.deepEqual(team.listEvents().at(-1).change, {
    type: 'activity.status_changed', activityId: activity.id, from: 'em-revisao', to: 'concluida',
  });
  assert.throws(() => createTask(team, activity.id), /atividade está concluída/);
  assert.throws(() => team.assignTask(task.id, 'pessoa'), /tarefa concluída/);
});

test('resposta aponta para a dúvida e inverte as partes; aviso não aceita resposta', async (t) => {
  const { team, activity } = await fixture(t);
  team.registerAgent('revisor', 'Revisor', 'manual');
  const task = createTask(team, activity.id);
  const input = { taskId: task.id, senderId: 'pessoa', recipientId: 'revisor', subject: 'Verificação', content: 'Já foi verificado?' };
  const question = team.recordMessage({ ...input, type: 'duvida' });
  const answer = team.answerQuestion(question.id, 'Sim.');
  const notice = team.recordMessage({ ...input, type: 'aviso' });
  assert.equal(answer.replyToId, question.id);
  assert.equal(answer.senderId, 'revisor');
  assert.equal(answer.recipientId, 'pessoa');
  assert.equal(answer.taskId, task.id);
  assert.equal(answer.type, 'resposta');
  assert.throws(() => team.answerQuestion(notice.id, 'Sim.'), /não é uma dúvida/);
  assert.throws(() => team.recordMessage({ ...input, type: 'resposta' }), { code: 'invalid' });
  assert.deepEqual(team.getTaskDetails(task.id).messages, [question, answer, notice]);
});

test('atribuição preserva modelo anterior e cursor retorna só eventos novos', async (t) => {
  const { team, activity } = await fixture(t);
  team.registerAgent('revisor', 'Revisor', 'padrao');
  const task = createTask(team, activity.id, { model: 'especifico' });
  const first = team.listEvents({ limit: 3 });
  assert.equal(first.length, 3);
  assert.equal(first[2].change.from, null);
  assert.equal(team.assignTask(task.id, 'revisor').model, 'padrao');
  team.assignTask(task.id, 'revisor'); // Mesma atribuição não é mudança.
  const page = team.listEvents({ after: first[2].sequence });
  assert.equal(page.length, 1);
  assert.deepEqual(page[0].change, {
    type: 'task.assignment_changed', taskId: task.id,
    from: { agentId: 'pessoa', model: 'especifico' }, to: { agentId: 'revisor', model: 'padrao' },
  });
  assert.throws(() => team.listEvents({ after: -1 }), { code: 'invalid' });
  assert.throws(() => team.listEvents({ limit: 1001 }), { code: 'invalid' });
});

test('recusa entradas vazias e formatos comuns de segredo sem registrar seu conteúdo', async (t) => {
  const { team, activity } = await fixture(t);
  const counts = team.listEvents().length;
  assert.throws(() => createTask(team, activity.id, { acceptanceCriteria: [] }), { code: 'invalid' });
  assert.throws(() => team.createActivity('demo', '  '), { code: 'invalid' });
  // O marcador não é uma credencial real; é montado para exercitar o filtro.
  const marker = 'valor-de-teste-sem-acesso';
  const input = ['access', 'token'].join('_') + '=' + marker;
  assert.throws(() => team.createActivity('demo', input), (error) =>
    error instanceof DomainError && /Possível credencial/.test(error.message) && !error.message.includes(marker));
  assert.equal(team.getBoard('demo').activities.length, 1);
  assert.equal(team.listEvents().length, counts);
});

test('falha de auditoria reverte também as mudanças de estado e vínculos da decisão', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'equipe-store-'));
  const filename = join(temp, 'test.sqlite');
  let store;
  t.after(() => { store?.close(); rmSync(temp, { recursive: true, force: true }); });
  store = new SqliteStore(filename);
  const team = new TeamService(store, paths);
  await team.registerProject('demo', 'demo-repo');
  team.registerAgent('pessoa', 'Pessoa', 'manual');
  const activity = team.createActivity('demo', 'Pedido.');
  const task = createTask(team, activity.id);
  const events = team.listEvents();
  const db = new DatabaseSync(filename);
  try {
    db.exec("CREATE TRIGGER reject_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'falha de teste'); END");
  } finally {
    db.close();
  }
  assert.throws(() => team.changeTaskStatus(task.id, 'em-andamento'), /falha de teste/);
  assert.throws(() => team.recordDecision({ authorId: 'pessoa', subject: 'Teste', content: 'Decisão.', taskIds: [task.id] }), /falha de teste/);
  const details = team.getTaskDetails(task.id);
  assert.equal(details.task.status, 'pendente');
  assert.deepEqual(details.decisions, []);
  assert.deepEqual(team.listEvents(), events);
});

test('não migra nem altera banco SQLite de outra aplicação', (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'equipe-db-alheio-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const version of [0, 1]) {
    const filename = join(temp, `outro${version}.sqlite`);
    const db = new DatabaseSync(filename);
    try { db.exec(`CREATE TABLE alheia (valor TEXT); PRAGMA user_version = ${version}`); } finally { db.close(); }
    const before = readFileSync(filename);
    assert.throws(() => new SqliteStore(filename), /não é um banco vazio nem um banco compatível/);
    assert.deepEqual(readFileSync(filename), before);
  }
});

test('transação rejeita callback assíncrono e não permite gravar depois do rollback', async (t) => {
  const { store, team } = await fixture(t);
  let afterAwait;
  assert.throws(() => store.write(() => {
    store.insertAgent({ id: 'antes', name: 'Antes', defaultModel: 'manual' });
    afterAwait = Promise.resolve().then(() => store.insertAgent({ id: 'depois', name: 'Depois', defaultModel: 'manual' }));
    return afterAwait;
  }), /precisa ser síncrona/);
  await assert.rejects(afterAwait, /fora de uma transação/);
  assert.deepEqual(team.listAgents().map((agent) => agent.id), ['pessoa']);
});
