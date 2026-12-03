import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import { GitExecutionWorkspace, GitRepositoryPaths, SqliteStore, TeamService } from '../dist/index.js';

function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 15000 }).trim();
}

test('execução com escrita usa worktree/branch do commit, reaproveita edição e não toca working tree principal', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'equipe-worktree-'));
  const root = join(temp, 'projeto de teste');
  mkdirSync(root);
  git(root, 'init', '--quiet', '--initial-branch=main');
  const mainFile = join(root, 'arquivo.txt');
  writeFileSync(mainFile, 'commit\n');
  git(root, 'add', 'arquivo.txt');
  git(root, '-c', 'user.name=Teste', '-c', 'user.email=teste@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD');
  writeFileSync(mainFile, 'mudança local do operador\n');
  const before = git(root, 'status', '--porcelain');
  const filename = join(temp, 'test.sqlite');
  const store = new SqliteStore(filename);
  t.after(() => { store.close(); rmSync(temp, { recursive: true, force: true }); });

  const gitPaths = new GitRepositoryPaths();
  let calls = 0;
  const adapter = { id: 'codex', async execute(input) {
    calls++;
    assert.equal(input.canEdit, true);
    assert.notEqual(relative(root, input.directory), '');
    assert.equal(git(input.directory, 'rev-parse', 'HEAD'), base);
    const edited = join(input.directory, 'arquivo.txt');
    if (calls === 1) {
      assert.match(readFileSync(edited, 'utf8'), /^commit\r?\n$/u);
      writeFileSync(edited, 'editado pelo double\n');
    } else {
      assert.equal(input.resumeSessionId, 'sessao-worktree');
      assert.equal(readFileSync(edited, 'utf8'), 'editado pelo double\n');
    }
    input.onSession('sessao-worktree');
    return { state: 'sucesso', summary: 'Edição feita.', effectiveModel: null, sessionId: 'sessao-worktree', usage: null, error: null };
  } };
  const team = new TeamService(store, gitPaths, { workspace: new GitExecutionWorkspace(gitPaths, filename), adapters: { codex: adapter } });
  await team.registerProject('demo', root);
  team.registerAgent('coordenador', 'Coordenador');
  const activity = team.createActivity('demo', 'Uma edição isolada.');
  const task = team.createTask({ activityId: activity.id, agentId: 'coordenador', description: 'Edite um arquivo.',
    acceptanceCriteria: ['Só no worktree.'], branch: 'main', worktree: root });
  const run = await team.executeTask(task.id, { canEdit: true });
  assert.equal(run.state, 'sucesso', run.error?.message);
  assert.equal(run.workspace.branch, `equipe/${task.id}`);
  assert.deepEqual(team.getTaskDetails(task.id).workspace, run.workspace);
  assert.equal((await team.executeTask(task.id, { resume: true })).state, 'sucesso');
  assert.equal(git(root, 'branch', '--show-current'), 'main');
  assert.equal(git(root, 'status', '--porcelain'), before);
  assert.equal(readFileSync(mainFile, 'utf8'), 'mudança local do operador\n');
  linkSync(mainFile, join(run.workspace.path, 'alias.txt'));
  const refused = await team.executeTask(task.id, { canEdit: true });
  assert.equal(refused.state, 'falha');
  assert.match(refused.error.message, /links ou arquivos especiais/u);
  assert.equal(calls, 2);
});
