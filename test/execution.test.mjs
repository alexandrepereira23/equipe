import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { APPLICATION_ID, SCHEMA_V1 } from '../dist/schema.js';
import { TeamService } from '../dist/service.js';
import { SqliteStore } from '../dist/sqlite-store.js';

const paths = { validate: async (path) => path };

function success({ model }, overrides = {}) {
  return { state: 'sucesso', sessionId: null, effectiveModel: model, summary: null, error: null, usage: null, ...overrides };
}

function doubles(t, execute = async (input) => success(input), workspace = {}) {
  return {
    adapters: { codex: { id: 'codex', execute: t.mock.fn(execute) } },
    workspace: {
      readOnly: t.mock.fn(workspace.readOnly ?? (async ({ repositoryPath }) => `${repositoryPath}-somente-leitura`)),
      plan: t.mock.fn(async (_project, task) => ({
        branch: `equipe/${task.id}`, path: join('worktrees', task.id), baseCommit: 'a'.repeat(40),
      })),
      ensure: t.mock.fn(async () => {}),
    },
  };
}

async function fixture(t, runner = doubles(t), store) {
  if (!store) {
    store = new SqliteStore(':memory:');
    t.after(() => store.close());
  }
  const team = new TeamService(store, paths, runner);
  const project = await team.registerProject('demo', 'repo-demo');
  team.registerAgent('coordenador', 'Coordenador');
  const activity = team.createActivity(project.id, 'Entregar uma mudança pequena.');
  return { team, project, activity, store, runner };
}

function createTask(team, activityId, options = {}) {
  return team.createTask({
    activityId, agentId: 'coordenador', description: 'Revisar a mudança.', acceptanceCriteria: ['Verificar o resultado.'], ...options,
  });
}

function fileDatabase(t) {
  const temp = mkdtempSync(join(tmpdir(), 'equipe-execution-'));
  const filename = join(temp, 'test.sqlite');
  const stores = new Set();
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(temp, { recursive: true, force: true });
  });
  return {
    filename,
    open() {
      const store = new SqliteStore(filename);
      stores.add(store);
      return store;
    },
    close(store) {
      store.close();
      stores.delete(store);
    },
  };
}

test('sucesso em modo somente leitura leva a tarefa à revisão, sem concluir nem registrar evidência', async (t) => {
  const runner = doubles(t, async (input) => success(input, { sessionId: 'sessao-sucesso', summary: 'Revisão pronta.' }));
  const { team, project, activity, store } = await fixture(t, runner);
  const task = createTask(team, activity.id, { model: 'modelo-exato', effort: 'medium' });
  const after = team.listEvents().at(-1).sequence;

  const run = await team.executeTask(task.id);

  const execute = runner.adapters.codex.execute.mock;
  assert.equal(execute.callCount(), 1);
  const [input] = execute.calls[0].arguments;
  assert.deepEqual(input.context.task, task);
  assert.deepEqual(input.context.project, project);
  assert.equal(input.model, 'modelo-exato');
  assert.equal(input.effort, 'medium');
  assert.equal(input.canEdit, false);
  assert.equal(input.resumeSessionId, null);
  assert.equal(input.originalDirectory, project.repositoryPath);
  assert.equal(input.directory, 'repo-demo-somente-leitura');
  assert.equal(runner.workspace.readOnly.mock.callCount(), 1);
  assert.equal(runner.workspace.plan.mock.callCount(), 0);
  assert.equal(runner.workspace.ensure.mock.callCount(), 0);
  assert.equal(run.state, 'sucesso');
  assert.equal(run.workingDirectory, input.directory);
  assert.equal(run.workspace, null);
  assert.equal(run.summary, 'Revisão pronta.');
  assert.equal(run.error, null);
  assert.ok(run.finishedAt);
  const details = team.getTaskDetails(task.id);
  assert.equal(details.task.status, 'em-revisao');
  assert.equal(details.activity.status, 'pendente');
  assert.deepEqual(details.task.evidence, []);
  assert.deepEqual(details.runs, [run]);
  assert.equal(store.currentExecution(), undefined);
  assert.deepEqual(team.listEvents({ after }).map(({ change }) => change), [
    { type: 'task.status_changed', taskId: task.id, from: 'pendente', to: 'em-andamento' },
    { type: 'run.started', taskId: task.id, runId: run.id, provider: 'codex', model: 'modelo-exato', effort: 'medium', resumedFrom: null },
    { type: 'run.session', taskId: task.id, runId: run.id, sessionId: 'sessao-sucesso' },
    { type: 'task.status_changed', taskId: task.id, from: 'em-andamento', to: 'em-revisao' },
    { type: 'run.finished', taskId: task.id, runId: run.id, state: 'sucesso', effectiveModel: 'modelo-exato', errorCode: null },
  ]);
  assert.throws(() => team.changeTaskStatus(task.id, 'concluida'), /Registre pelo menos uma evidência/);
});

test('dependência aberta impede a tentativa sem efeitos; dependência concluída libera a execução', async (t) => {
  const { team, activity, runner, store } = await fixture(t);
  const dependency = createTask(team, activity.id, { description: 'Entregar o pré-requisito.' });
  const task = createTask(team, activity.id, { dependencyIds: [dependency.id] });
  const events = team.listEvents();

  await assert.rejects(team.executeTask(task.id), {
    code: 'conflict', message: `Dependências não concluídas: ${dependency.id}.`,
  });
  assert.equal(runner.adapters.codex.execute.mock.callCount(), 0);
  assert.equal(runner.workspace.readOnly.mock.callCount(), 0);
  assert.equal(store.currentExecution(), undefined);
  assert.equal(team.getTaskDetails(task.id).task.status, 'pendente');
  assert.deepEqual(team.getTaskDetails(task.id).runs, []);
  assert.deepEqual(team.listEvents(), events);

  team.changeTaskStatus(dependency.id, 'em-andamento');
  team.changeTaskStatus(dependency.id, 'em-revisao');
  team.recordEvidence(dependency.id, 'Pré-requisito verificado.');
  team.changeTaskStatus(dependency.id, 'concluida');
  assert.equal((await team.executeTask(task.id)).state, 'sucesso');
  assert.deepEqual(runner.adapters.codex.execute.mock.calls[0].arguments[0].context.dependencies, [
    { id: dependency.id, description: dependency.description, status: 'concluida' },
  ]);
});

test('provedor indisponível deixa falha auditável sem preparar workspace nem recorrer a outro provedor', async (t) => {
  const { team, activity, runner, store } = await fixture(t);
  team.registerAgent('frontend', 'Frontend');
  const task = createTask(team, activity.id, { agentId: 'frontend' });

  const run = await team.executeTask(task.id, { canEdit: true });

  assert.equal(run.provider, 'antigravity');
  assert.equal(run.state, 'falha');
  assert.deepEqual(run.error, { code: 'preparacao', message: 'Provedor indisponível nesta instalação.' });
  assert.equal(runner.adapters.codex.execute.mock.callCount(), 0);
  assert.equal(runner.workspace.plan.mock.callCount(), 0);
  assert.equal(runner.workspace.ensure.mock.callCount(), 0);
  assert.equal(runner.workspace.readOnly.mock.callCount(), 0);
  const details = team.getTaskDetails(task.id);
  assert.equal(details.workspace, null);
  assert.equal(details.task.status, 'bloqueada');
  assert.deepEqual(details.runs, [run]);
  assert.equal(store.currentExecution(), undefined);
  assert.deepEqual(team.listEvents().at(-1).change, {
    type: 'run.finished', taskId: task.id, runId: run.id, state: 'falha', effectiveModel: null, errorCode: 'preparacao',
  });
});

test('falha reportada pelo adaptador bloqueia a tarefa e libera o lock', async (t) => {
  const error = { code: 'falha-no-provedor', message: 'Falha simulada.' };
  const runner = doubles(t, async (input) => success(input, { state: 'falha', error }));
  const { team, activity, store } = await fixture(t, runner);
  const task = createTask(team, activity.id);

  const run = await team.executeTask(task.id);

  assert.equal(run.state, 'falha');
  assert.deepEqual(run.error, error);
  assert.equal(run.usage, null);
  assert.equal(team.getTaskDetails(task.id).task.status, 'bloqueada');
  assert.deepEqual(team.getTaskDetails(task.id).runs, [run]);
  assert.equal(store.currentExecution(), undefined);
  assert.equal(team.listEvents().at(-1).change.errorCode, error.code);
});

test('reserva permanece quando o adaptador lança e o encerramento dos processos é incerto', async (t) => {
  const runner = doubles(t, async () => { throw new Error('Detalhe interno simulado.'); });
  const { team, activity, store } = await fixture(t, runner);
  const task = createTask(team, activity.id);

  const run = await team.executeTask(task.id);

  assert.equal(run.state, 'falha');
  assert.deepEqual(run.error, { code: 'provedor', message: 'Não foi possível executar a tentativa.' });
  assert.equal(team.getTaskDetails(task.id).task.status, 'bloqueada');
  assert.deepEqual(store.currentExecution(), { runId: run.id, pid: process.pid, host: hostname() });
  await assert.rejects(team.executeTask(task.id), { code: 'conflict' });
  assert.equal(runner.adapters.codex.execute.mock.callCount(), 1);
});

test('interrupção conserva o checkpoint da sessão para retomada sem elevar o modo de edição', async (t) => {
  const entered = Promise.withResolvers();
  const controller = new AbortController();
  const runner = doubles(t, async (input) => {
    if (input.resumeSessionId) return success(input, { sessionId: input.resumeSessionId });
    input.onSession('sessao-interrompida');
    const aborted = new Promise((resolve) => input.signal.addEventListener('abort', resolve, { once: true }));
    entered.resolve(input);
    await aborted;
    return success(input); // Um resultado tardio de sucesso não deve apagar a interrupção.
  });
  const { team, activity, store } = await fixture(t, runner);
  const task = createTask(team, activity.id);

  const executing = team.executeTask(task.id, { signal: controller.signal });
  let interrupted;
  try {
    const input = await Promise.race([entered.promise, executing.then(() => assert.fail('O adaptador não chegou à sessão.'))]);
    assert.equal(input.signal, controller.signal);
    const [checkpoint] = team.getTaskDetails(task.id).runs;
    assert.equal(checkpoint.state, 'executando');
    assert.equal(checkpoint.sessionId, 'sessao-interrompida');
    assert.equal(checkpoint.finishedAt, null);
  } finally {
    controller.abort();
    interrupted = await executing;
  }

  assert.equal(interrupted.state, 'interrompida');
  assert.equal(interrupted.error.code, 'interrompida');
  assert.equal(interrupted.sessionId, 'sessao-interrompida');
  assert.equal(team.getTaskDetails(task.id).task.status, 'bloqueada');
  assert.equal(store.currentExecution(), undefined);
  await assert.rejects(team.executeTask(task.id, { resume: true, canEdit: true }), { code: 'conflict' });
  assert.deepEqual(team.getTaskDetails(task.id).runs, [interrupted]);

  const resumed = await team.executeTask(task.id, { resume: true });
  const execute = runner.adapters.codex.execute.mock;
  assert.equal(execute.callCount(), 2);
  assert.equal(execute.calls[1].arguments[0].resumeSessionId, interrupted.sessionId);
  assert.equal(resumed.state, 'sucesso');
  assert.equal(resumed.resumedFrom, interrupted.id);
  assert.equal(resumed.sessionId, interrupted.sessionId);
  assert.equal(resumed.canEdit, false);
  assert.deepEqual(team.getTaskDetails(task.id).runs, [interrupted, resumed]);
  assert.equal(team.getTaskDetails(task.id).task.status, 'em-revisao');
  assert.equal(team.listEvents().filter(({ change }) => change.type === 'run.session').length, 1);
});

test('uso cumulativo registra apenas deltas comprovados por campo, sem inventar medição ausente', async (t) => {
  const observations = [
    { scope: 'session', counts: { input: 100, output: 10, total: 110 } },
    { scope: 'session', counts: { input: 125, output: 10, cachedInput: 2, reasoning: 1, total: 135 },
      before: { input: 110, output: 10, reasoning: 2, total: 120 } },
    { scope: 'session', counts: { input: 130, output: 12, total: 142 } },
    null,
  ];
  let attempt = 0;
  const runner = doubles(t, async (input) => success(input, { sessionId: 'sessao-uso', usage: observations[attempt++] }));
  runner.adapters.antigravity = {
    id: 'antigravity', execute: async (input) => success(input, { usage: { scope: 'run', counts: { output: 4, cacheWriteInput: 8 } } }),
  };
  const { team, activity } = await fixture(t, runner);
  const task = createTask(team, activity.id);

  const initial = await team.executeTask(task.id);
  const delta = await team.executeTask(task.id, { resume: true });
  const noBaseline = await team.executeTask(task.id, { resume: true });
  const noObservation = await team.executeTask(task.id, { resume: true });
  assert.deepEqual(initial.usage, { input: 100, output: 10, total: 110 });
  assert.deepEqual(delta.usage, { input: 15, output: 0, total: 15 });
  assert.equal(noBaseline.usage, null);
  assert.equal(noObservation.usage, null);
  assert.deepEqual(team.getTaskDetails(task.id).runs.map((run) => run.usageObservation), observations);

  team.registerAgent('frontend', 'Frontend');
  const other = createTask(team, activity.id, { agentId: 'frontend' });
  const single = await team.executeTask(other.id);
  assert.deepEqual(single.usage, { output: 4, cacheWriteInput: 8 });
  assert.deepEqual(team.getUsage(), [
    { provider: 'codex', runs: 4, totals: { input: 115, output: 10, total: 125 }, observed: { input: 2, output: 2, total: 2 } },
    { provider: 'antigravity', runs: 1, totals: { output: 4, cacheWriteInput: 8 }, observed: { output: 1, cacheWriteInput: 1 } },
  ]);
});

test('reabre o SQLite com execução, workspace e auditoria intactos e permite retomar na mesma worktree', async (t) => {
  const db = fileDatabase(t);
  const store = db.open();
  const firstRunner = doubles(t, async (input) => success(input, {
    sessionId: 'sessao-persistida', usage: { scope: 'run', counts: { input: 7 } },
  }));
  const { team, project, activity } = await fixture(t, firstRunner, store);
  const task = createTask(team, activity.id, { effort: 'medium' });
  const first = await team.executeTask(task.id, { canEdit: true });
  const changes = team.listEvents({ projectId: project.id });
  const workspace = { branch: `equipe/${task.id}`, path: join('worktrees', task.id), baseCommit: 'a'.repeat(40) };
  assert.deepEqual(first.workspace, workspace);
  assert.notEqual(first.workingDirectory, project.repositoryPath);
  assert.deepEqual(firstRunner.workspace.ensure.mock.calls[0].arguments, [project, workspace]);
  db.close(store);

  const nextRunner = doubles(t);
  const reopened = db.open();
  const secondTeam = new TeamService(reopened, paths, nextRunner);
  const details = secondTeam.getTaskDetails(task.id);
  assert.deepEqual(details.runs, [first]);
  assert.deepEqual(details.workspace, workspace);
  assert.equal(details.task.effort, 'medium');
  assert.deepEqual(secondTeam.getBoard(project.id).activities[0].tasks[0], { ...details.task, lastRun: first });
  assert.deepEqual(secondTeam.listEvents({ projectId: project.id }), changes);
  assert.deepEqual(secondTeam.getUsage()[0], { provider: 'codex', runs: 1, totals: { input: 7 }, observed: { input: 1 } });
  assert.equal(reopened.currentExecution(), undefined);

  const resumed = await secondTeam.executeTask(task.id, { resume: true });
  assert.equal(resumed.state, 'sucesso');
  assert.equal(resumed.resumedFrom, first.id);
  assert.equal(resumed.canEdit, true);
  assert.equal(resumed.workingDirectory, workspace.path);
  assert.deepEqual(resumed.workspace, workspace);
  assert.equal(nextRunner.workspace.plan.mock.callCount(), 0);
  assert.equal(nextRunner.workspace.readOnly.mock.callCount(), 0);
  assert.deepEqual(nextRunner.workspace.ensure.mock.calls[0].arguments, [project, workspace]);
  assert.equal(nextRunner.adapters.codex.execute.mock.calls[0].arguments[0].resumeSessionId, first.sessionId);
  assert.deepEqual(secondTeam.getTaskDetails(task.id).runs, [first, resumed]);
});

test('segunda conexão respeita o lock global já durante a preparação e pode executar após a liberação', async (t) => {
  const db = fileDatabase(t);
  const preparing = Promise.withResolvers();
  const allowPreparation = Promise.withResolvers();
  const runner = doubles(t, undefined, { readOnly: async ({ repositoryPath }) => {
    preparing.resolve();
    await allowPreparation.promise;
    return `${repositoryPath}-somente-leitura`;
  } });
  const { team, activity } = await fixture(t, runner, db.open());
  const first = createTask(team, activity.id);
  const otherProject = await team.registerProject('outro', 'repo-outro');
  const otherActivity = team.createActivity(otherProject.id, 'Segundo projeto.');
  const second = createTask(team, otherActivity.id);
  const otherStore = db.open();
  const otherRunner = doubles(t);
  const otherTeam = new TeamService(otherStore, paths, otherRunner);

  const executing = team.executeTask(first.id);
  try {
    await Promise.race([preparing.promise, executing.then(() => assert.fail('A execução não chegou à preparação.'))]);
    const [reserved] = otherTeam.getTaskDetails(first.id).runs;
    assert.equal(reserved.state, 'executando');
    assert.equal(otherTeam.getTaskDetails(first.id).task.status, 'em-andamento');
    assert.deepEqual(otherStore.currentExecution(), { runId: reserved.id, pid: process.pid, host: hostname() });
    assert.equal(otherTeam.getUsage()[0].runs, 0);
    assert.equal(runner.adapters.codex.execute.mock.callCount(), 0);

    const events = otherTeam.listEvents();
    await assert.rejects(otherTeam.executeTask(second.id), { code: 'conflict', message: /Já existe uma execução reservada/ });
    assert.throws(() => otherTeam.assignTask(first.id, 'coordenador', 'outro-modelo'), { code: 'conflict' });
    assert.throws(() => otherTeam.changeTaskStatus(first.id, 'bloqueada'), { code: 'conflict' });
    assert.equal(otherRunner.workspace.readOnly.mock.callCount(), 0);
    assert.equal(otherRunner.adapters.codex.execute.mock.callCount(), 0);
    assert.equal(otherTeam.getTaskDetails(second.id).task.status, 'pendente');
    assert.deepEqual(otherTeam.getTaskDetails(second.id).runs, []);
    assert.deepEqual(otherTeam.listEvents(), events);
  } finally {
    allowPreparation.resolve();
    await executing;
  }
  assert.equal((await executing).state, 'sucesso');
  assert.equal(otherStore.currentExecution(), undefined);
  assert.equal((await otherTeam.executeTask(second.id)).state, 'sucesso');
  assert.equal(otherRunner.adapters.codex.execute.mock.callCount(), 1);
});

test('migra fixture V1 preservando registros e habilitando atribuição e execução V2', async (t) => {
  const db = fileDatabase(t);
  const createdAt = '2026-01-01T00:00:00.000Z';
  const legacy = new DatabaseSync(db.filename, { enableForeignKeyConstraints: true });
  try {
    legacy.exec(SCHEMA_V1);
    legacy.exec(`
      PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = 1;
      INSERT INTO projects VALUES ('legado', 'repo-legado');
      INSERT INTO agents VALUES ('operador', 'Operador', 'modelo-legado');
      INSERT INTO activities VALUES ('atividade-v1', 'legado', 'Pedido preservado.', 'pendente', '${createdAt}');
      INSERT INTO tasks VALUES ('tarefa-v1', 'atividade-v1', 'Tarefa preservada.', 'operador', 'modelo-legado', 'pendente',
        '["Critério preservado."]', 'branch-v1', 'worktree-v1', '${createdAt}');
      INSERT INTO evidence VALUES ('evidencia-v1', 'tarefa-v1', 'Registro preservado.', '${createdAt}');
      INSERT INTO events (project_id, created_at, change) VALUES
        ('legado', '${createdAt}', '{"type":"task.created","taskId":"tarefa-v1","activityId":"atividade-v1"}');
    `);
  } finally {
    legacy.close();
  }

  const store = db.open();
  const team = new TeamService(store, paths, doubles(t));
  const migrated = new DatabaseSync(db.filename, { readOnly: true });
  try {
    assert.equal(migrated.prepare('PRAGMA application_id').get().application_id, APPLICATION_ID);
    assert.equal(migrated.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    migrated.close();
  }
  const { task, activity, agent, project, runs, workspace } = team.getTaskDetails('tarefa-v1');
  assert.deepEqual(project, { id: 'legado', repositoryPath: 'repo-legado' });
  assert.deepEqual(agent, { id: 'operador', name: 'Operador', defaultModel: 'modelo-legado' });
  assert.equal(activity.request, 'Pedido preservado.');
  assert.deepEqual(task, {
    id: 'tarefa-v1', activityId: 'atividade-v1', description: 'Tarefa preservada.', agentId: 'operador', model: 'modelo-legado',
    status: 'pendente', acceptanceCriteria: ['Critério preservado.'], dependencyIds: [], branch: 'branch-v1', worktree: 'worktree-v1',
    evidence: [{ id: 'evidencia-v1', taskId: 'tarefa-v1', content: 'Registro preservado.', createdAt }], createdAt,
  });
  assert.deepEqual(runs, []);
  assert.equal(workspace, null);
  const [legacyEvent] = team.listEvents({ projectId: project.id });
  assert.deepEqual(legacyEvent, {
    sequence: 1, projectId: project.id, createdAt,
    change: { type: 'task.created', taskId: task.id, activityId: activity.id },
  });

  assert.equal(team.configureAgentProvider(agent.id, 'codex').provider, 'codex');
  assert.equal(team.assignTask(task.id, agent.id, task.model, 'medium').effort, 'medium');
  const run = await team.executeTask(task.id);
  assert.equal(run.state, 'sucesso');
  assert.equal(run.effort, 'medium');
  assert.deepEqual(team.getTaskDetails(task.id).runs, [run]);
  assert.equal(team.listEvents({ after: legacyEvent.sequence })[0].change.type, 'task.assignment_changed');
});

test('recupera reserva persistida após término abrupto só com confirmação e PID inativo', async (t) => {
  const db = fileDatabase(t);
  const store = db.open();
  const runner = doubles(t, async (input) => success(input, { sessionId: 'sessao-recuperavel' }));
  const { team, activity } = await fixture(t, runner, store);
  const task = createTask(team, activity.id);
  const sql = new DatabaseSync(db.filename);
  try {
    // Simula a perda do executor antes do commit final, sem encerrar processos reais.
    sql.exec(`CREATE TRIGGER reject_finish BEFORE UPDATE ON task_runs
      WHEN json_extract(NEW.data, '$.state') = 'sucesso'
      BEGIN SELECT RAISE(ABORT, 'termino nao gravado'); END`);
  } finally {
    sql.close();
  }
  await assert.rejects(team.executeTask(task.id), /termino nao gravado/);
  db.close(store);

  const reopened = db.open();
  const recovery = new TeamService(reopened, paths);
  const [pending] = recovery.getTaskDetails(task.id).runs;
  const lock = reopened.currentExecution();
  assert.equal(pending.state, 'executando');
  assert.equal(pending.finishedAt, null);
  assert.equal(pending.sessionId, 'sessao-recuperavel');
  assert.equal(lock.runId, pending.id);
  const events = recovery.listEvents();
  let pidIsAlive = true;
  const probe = t.mock.method(process, 'kill', () => {
    if (pidIsAlive) return true;
    throw Object.assign(new Error('PID inexistente.'), { code: 'ESRCH' });
  });
  assert.throws(() => recovery.recoverExecution(pending.id, false), { code: 'invalid' });
  assert.equal(probe.mock.callCount(), 0);
  assert.throws(() => recovery.recoverExecution(pending.id, true), { code: 'conflict', message: /processo da execução pode ainda estar ativo/ });
  assert.deepEqual(reopened.currentExecution(), lock);
  assert.deepEqual(recovery.listEvents(), events);

  pidIsAlive = false;
  const recovered = recovery.recoverExecution(pending.id, true);
  assert.deepEqual(probe.mock.calls.map(({ arguments: args }) => args), [[lock.pid, 0], [lock.pid, 0]]);
  assert.equal(recovered.id, pending.id);
  assert.equal(recovered.state, 'interrompida');
  assert.ok(recovered.finishedAt);
  assert.equal(recovered.error.code, 'encerramento-abrupto');
  assert.equal(recovered.sessionId, pending.sessionId);
  assert.deepEqual(recovery.getTaskDetails(task.id).runs, [recovered]);
  assert.equal(recovery.getTaskDetails(task.id).task.status, 'bloqueada');
  assert.equal(reopened.currentExecution(), undefined);
  assert.deepEqual(recovery.listEvents({ after: events.at(-1).sequence }).map(({ change }) => change), [
    { type: 'task.status_changed', taskId: task.id, from: 'em-andamento', to: 'bloqueada' },
    { type: 'run.finished', taskId: task.id, runId: pending.id, state: 'interrompida', effectiveModel: null, errorCode: 'encerramento-abrupto' },
    { type: 'run.recovered', taskId: task.id, runId: pending.id },
  ]);
});
