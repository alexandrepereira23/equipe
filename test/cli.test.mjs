import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'equipe-cli-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const db = join(temp, 'dados', 'equipe.sqlite');
  const repo = join(temp, 'projeto de teste');
  const env = { ...process.env, EQUIPE_DB: db };
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env, cwd: temp, timeout: 15000 });
  const read = (...args) => {
    const result = invoke('--json', ...args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr || result.error}`);
    return JSON.parse(result.stdout);
  };
  const initRepo = () => {
    const git = spawnSync('git', ['init', '--quiet', '--initial-branch=main', repo], { encoding: 'utf8', timeout: 15000 });
    assert.equal(git.status, 0, git.stderr || String(git.error));
  };
  return { temp, repo, db, invoke, read, initRepo };
}

test('ajuda e versão não abrem o banco, e erros de uso não repetem argumentos', (t) => {
  const { invoke, db } = fixture(t);
  const help = invoke('tarefa', 'criar', '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--criterio/);
  assert.match(help.stdout, /--json/);
  assert.equal(invoke('--version').stdout.trim(), '0.1.0');
  const marker = 'argumento-nao-repetir';
  const invalid = invoke('--' + marker);
  assert.equal(invalid.status, 2);
  assert.doesNotMatch(invalid.stderr, new RegExp(marker));
  assert.equal(invoke('--banco', '--json', 'projeto', 'listar').status, 2);
  assert.equal(invoke('atividade', 'criar', 'demo', '--pedido', '--help').status, 2);
  assert.equal(existsSync(db), false);
});

test('validação do projeto não altera a árvore Git nem cria banco dentro dela', (t) => {
  const { temp, repo, db, invoke, read, initRepo } = fixture(t);
  const plain = join(temp, 'sem-git');
  mkdirSync(plain);
  assert.equal(invoke('projeto', 'cadastrar', 'invalido', '--caminho', plain).status, 1);
  assert.equal(existsSync(db), false);
  initRepo();
  const subdir = join(repo, 'subdiretorio');
  mkdirSync(subdir);
  const marker = join(subdir, 'arquivo.txt');
  writeFileSync(marker, 'Arquivo local inalterado.');
  const before = readdirSync(repo, { recursive: true }).sort();
  const config = readFileSync(join(repo, '.git', 'config'));
  assert.match(invoke('projeto', 'cadastrar', 'subdir', '--caminho', subdir).stderr, /raiz do working tree/);
  const wrongDb = join(repo, 'nao-criar', 'dados.sqlite');
  assert.match(invoke('projeto', 'cadastrar', 'errado', '--caminho', repo, '--banco', wrongDb).stderr, /fora do repositório/);
  assert.equal(existsSync(join(repo, 'nao-criar')), false);
  const project = read('projeto', 'cadastrar', 'demo', '--caminho', repo);
  assert.equal(project.repositoryPath, realpathSync(repo));
  assert.deepEqual(readdirSync(repo, { recursive: true }).sort(), before);
  assert.deepEqual(readFileSync(join(repo, '.git', 'config')), config);
  assert.equal(readFileSync(marker, 'utf8'), 'Arquivo local inalterado.');
  assert.deepEqual(read('projeto', 'listar'), [project]);
  const aliasedDb = join(temp, 'arquivo-com-hardlink.sqlite');
  linkSync(marker, aliasedDb);
  assert.match(invoke('projeto', 'cadastrar', 'alias', '--caminho', repo, '--banco', aliasedDb).stderr, /hard links/);
});

test('CLI retoma quadro, tarefas, mensagens, decisões, evidências e eventos entre processos', (t) => {
  const { repo, db, invoke, read, initRepo } = fixture(t);
  initRepo();
  read('projeto', 'cadastrar', 'demo', '--caminho', repo);
  read('agente', 'cadastrar', 'coordenacao', '--nome', 'Coordenação', '--modelo', 'manual');
  read('agente', 'cadastrar', 'revisao', '--nome', 'Revisão', '--modelo', 'manual');
  assert.deepEqual(read('agente', 'listar').map((agent) => agent.id), ['coordenacao', 'revisao']);
  const activity = read('atividade', 'criar', 'demo', '--pedido', 'Validar relatório.');
  assert.equal(read('atividade', 'criar', 'demo', '--pedido=--opcao-literal').request, '--opcao-literal');
  read('atividade', 'estado', activity.id, 'em-andamento');
  const prepare = read('tarefa', 'criar', activity.id, '--descricao', 'Preparar dados', '--agente', 'coordenacao', '--criterio', 'Dados disponíveis');
  const task = read('tarefa', 'criar', activity.id, '--descricao', 'Conferir relatório', '--agente', 'coordenacao',
    '--criterio', 'Revisado', '--criterio', 'Reproduzível', '--depende-de', prepare.id, '--branch', 'demo/relatorio', '--worktree', 'referencia local');
  const reassigned = read('tarefa', 'atribuir', task.id, 'revisao', '--modelo', 'manual-revisao');
  assert.equal(reassigned.model, 'manual-revisao');
  const question = read('mensagem', 'registrar', task.id, '--tipo', 'duvida', '--de', 'revisao', '--para', 'coordenacao',
    '--assunto', 'Formato', '--conteudo', 'Usar CSV?');
  const answer = read('mensagem', 'responder', question.id, '--conteudo', 'Sim, usar CSV.');
  const decision = read('decisao', 'registrar', '--autor', 'coordenacao', '--assunto', 'Formato', '--conteudo', 'Adotar CSV.', '--tarefa', task.id, '--tarefa', prepare.id);
  for (const id of [task.id, prepare.id]) {
    read('tarefa', 'estado', id, 'em-andamento');
    read('tarefa', 'estado', id, 'em-revisao');
    read('tarefa', 'evidencia', id, '--conteudo', 'Verificação local bem-sucedida.');
  }
  const rejected = invoke('tarefa', 'estado', task.id, 'concluida');
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /Dependências não concluídas/);
  read('tarefa', 'estado', prepare.id, 'concluida');
  read('tarefa', 'estado', task.id, 'concluida');
  read('atividade', 'estado', activity.id, 'em-revisao');
  read('atividade', 'estado', activity.id, 'concluida');

  const board = read('quadro', 'demo');
  assert.equal(board.activities[0].activity.request, 'Validar relatório.');
  assert.equal(board.activities[0].activity.status, 'concluida');
  assert.deepEqual(board.activities[0].tasks.map((item) => item.status), ['concluida', 'concluida']);
  const details = read('tarefa', 'detalhar', task.id);
  assert.equal(details.task.branch, 'demo/relatorio');
  assert.equal(details.task.worktree, 'referencia local');
  assert.equal(details.task.agentId, 'revisao');
  assert.equal(details.task.model, 'manual-revisao');
  assert.deepEqual(details.task.acceptanceCriteria, ['Revisado', 'Reproduzível']);
  assert.equal(details.task.evidence[0].content, 'Verificação local bem-sucedida.');
  assert.deepEqual(details.dependencies.map((dep) => [dep.id, dep.status]), [[prepare.id, 'concluida']]);
  assert.deepEqual(details.messages, [question, answer]);
  assert.deepEqual(details.decisions, [decision]);
  const events = read('eventos', 'listar', '--projeto', 'demo', '--limite', '2');
  assert.equal(events.length, 2);
  const rest = read('eventos', 'listar', '--projeto', 'demo', '--apos', String(events.at(-1).sequence));
  assert.equal(rest[0].sequence, events.at(-1).sequence + 1);
  assert.equal(rest.filter((event) => event.change.type === 'decision.recorded').length, 1);
  assert.equal(rest.at(-1).change.type, 'activity.status_changed');
  assert.match(invoke('tarefa', 'detalhar', task.id).stdout, /Critérios de aceite:[\s\S]*Decisões:/);
  assert.equal(existsSync(db), true);
});

test('CLI registra provedor indisponível, reflete a falha no quadro e separa uso sem contadores', (t) => {
  const { repo, temp, db, initRepo, read } = fixture(t);
  initRepo();
  read('projeto', 'cadastrar', 'demo', '--caminho', repo);
  const agent = read('agente', 'cadastrar', 'frontend', '--nome', 'Frontend');
  assert.equal(agent.provider, 'antigravity');
  assert.equal(agent.defaultModel, 'gemini-4-neon-medium');
  const activity = read('atividade', 'criar', 'demo', '--pedido', 'Teste local.');
  const task = read('tarefa', 'criar', activity.id, '--descricao', 'Verificar o README', '--agente', agent.id, '--criterio', 'Somente leitura');
  const failure = spawnSync(process.execPath, [cli, '--json', 'tarefa', 'executar', task.id], {
    encoding: 'utf8', env: { ...process.env, EQUIPE_DB: db, EQUIPE_AGY_BIN: join(temp, 'ausente.exe') }, cwd: temp, timeout: 15000,
  });
  assert.equal(failure.status, 1, failure.stderr);
  const attempt = JSON.parse(failure.stdout);
  assert.equal(attempt.error.code, 'provedor-indisponivel');
  const summary = read('quadro', 'demo').activities[0].tasks[0];
  assert.equal(summary.status, 'bloqueada');
  assert.equal(summary.lastRun.id, attempt.id);
  assert.deepEqual(read('uso'), [
    { provider: 'codex', runs: 0, totals: {}, observed: {} },
    { provider: 'antigravity', runs: 1, totals: {}, observed: {} },
  ]);
});
