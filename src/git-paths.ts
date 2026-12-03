import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rmdir, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { DomainError } from './domain.js';
import type { Project, Task, Workspace } from './domain.js';
import type { ExecutionWorkspace, RepositoryPaths } from './ports.js';

const exec = promisify(execFile);

export function inside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

const missing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';

async function gitCommand(directory: string, args: string[], timeout = 5000): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
  return (await exec(await gitBinary(), ['--no-optional-locks', '-C', directory, ...args], {
    cwd: import.meta.dirname, env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    encoding: 'utf8', timeout, windowsHide: true,
  })).stdout;
}

async function gitBinary(): Promise<string> {
  const path = Object.entries(process.env).find(([key]) => /^PATH$/iu.test(key))?.[1] ?? '';
  for (const entry of path.split(delimiter)) {
    const directory = process.platform === 'win32' ? entry.replace(/^"(.*)"$/u, '$1') : entry;
    if (!isAbsolute(directory)) continue;
    const filename = join(directory, process.platform === 'win32' ? 'git.exe' : 'git');
    try {
      if (!(await stat(filename)).isFile()) continue;
      await access(filename, constants.X_OK);
      return await realpath(filename);
    } catch {
      // Procura a próxima instalação no PATH, sem buscar no diretório do projeto.
    }
  }
  throw new DomainError('invalid', 'Não foi possível localizar o executável Git no PATH.');
}

export class GitRepositoryPaths implements RepositoryPaths {
  async validate(path: string): Promise<string> {
    let directory: string;
    try {
      directory = await realpath(path);
      if (!(await stat(directory)).isDirectory()) throw new Error();
    } catch {
      throw new DomainError('invalid', 'O caminho deve apontar para um diretório local acessível.');
    }

    // Não deixe GIT_DIR, GIT_WORK_TREE ou configurações herdadas redirecionarem a consulta.
    let root: string;
    try {
      const stdout = await gitCommand(directory, ['rev-parse', '--show-toplevel']);
      root = await realpath(stdout.replace(/\r?\n$/u, ''));
    } catch {
      throw new DomainError('invalid', 'Não foi possível validar um working tree Git nesse caminho.');
    }
    if (relative(directory, root) !== '') {
      throw new DomainError('invalid', 'Informe a raiz do working tree Git, não um subdiretório.');
    }
    return root;
  }
}

export class GitExecutionWorkspace implements ExecutionWorkspace {
  constructor(private readonly paths: RepositoryPaths, private readonly database: string) {}

  private async worktrees(root: string): Promise<Array<{ path: string; branch: string | undefined }>> {
    const records = (await gitCommand(root, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0');
    const entries = records.filter(Boolean).map((record) => {
      const fields = record.split('\0');
      const first = fields[0];
      if (!first?.startsWith('worktree ')) throw new DomainError('invalid', 'Formato inesperado de git worktree list.');
      return { path: first.slice(9), branch: fields.find((field) => field.startsWith('branch '))?.slice(7) };
    });
    return Promise.all(entries.map(async ({ path, branch }) => ({ path: await realpath(path).catch((error: unknown) => {
      if (missing(error)) return path;
      throw error;
    }), branch })));
  }

  async readOnly(project: Project): Promise<string> {
    const root = await this.paths.validate(project.repositoryPath);
    if (relative(root, project.repositoryPath)) throw new DomainError('conflict', 'O caminho cadastrado do projeto mudou.');
    const common = await realpath((await gitCommand(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
    if (inside(common, this.database) || (await this.worktrees(root)).some(({ path }) => inside(path, this.database))) {
      throw new DomainError('invalid', 'O banco deve ficar fora da árvore do projeto, dos seus worktrees e dos metadados Git.');
    }
    return root;
  }

  async plan(project: Project, task: Task): Promise<Workspace> {
    const root = await this.readOnly(project);
    let baseCommit: string;
    try { baseCommit = (await gitCommand(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim(); }
    catch { throw new DomainError('invalid', 'O projeto precisa de um commit inicial para criar o worktree.'); }
    return { branch: `equipe/${task.id}`, path: join(dirname(this.database), 'worktrees', task.id), baseCommit };
  }

  async ensure(project: Project, workspace: Workspace): Promise<void> {
    const root = await this.readOnly(project);
    const entries = await this.worktrees(root);
    const parent = dirname(workspace.path);
    const common = await realpath((await gitCommand(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
    if (relative(parent, join(dirname(this.database), 'worktrees')) ||
      !/^equipe\/[0-9a-f-]{36}$/u.test(workspace.branch) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(workspace.baseCommit) ||
      relative(join(parent, workspace.branch.slice(7)), workspace.path) || inside(common, workspace.path) ||
      entries.some(({ path }) => relative(path, workspace.path) && (inside(path, workspace.path) || inside(workspace.path, path)))) {
      throw new DomainError('conflict', 'O worktree gerenciado não está isolado das outras árvores Git.');
    }
    await mkdir(parent, { mode: 0o700 }).catch((error: unknown) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    });
    if (relative(await realpath(parent), parent) || (await lstat(parent)).isSymbolicLink()) {
      throw new DomainError('conflict', 'O diretório dos worktrees não pode ser um link.');
    }
    const existing = entries.find(({ path }) => !relative(path, workspace.path));
    if (!existing) {
      if (await lstat(workspace.path).catch((error: unknown) => { if (!missing(error)) throw error; return null; })) {
        throw new DomainError('conflict', 'Já existe um caminho não gerenciado no destino do worktree.');
      }
      const hooks = await mkdtemp(join(parent, '.hooks-vazio-'));
      try {
        // Checkout não deve disparar hooks nem filtros externos, inclusive Git LFS.
        const names = await gitCommand(root, ['config', '--null', '--name-only', '--get-regexp', '^filter\.']).catch((error: unknown) => {
          if (error instanceof Error && 'code' in error && error.code === 1) return '';
          throw error;
        });
        const filters = new Set(names.split('\0').map((name) => /^filter\.(.+)\.[^.]+$/u.exec(name)?.[1]).filter(Boolean));
        const overrides = [...filters].flatMap((name) => ['-c', `filter.${name}.process=`, '-c', `filter.${name}.smudge=`, '-c', `filter.${name}.required=false`]);
        await gitCommand(root, ['-c', `core.hooksPath=${hooks}`, ...overrides, 'worktree', 'add', '--no-track', '-b', workspace.branch, workspace.path, workspace.baseCommit], 60000);
      } catch {
        throw new DomainError('conflict', 'O Git não criou o worktree. Verifique branch e destino; nenhuma árvore será removida ou substituída automaticamente.');
      } finally { await rmdir(hooks); }
    } else if (existing.branch !== `refs/heads/${workspace.branch}`) {
      throw new DomainError('conflict', 'A branch do worktree gerenciado mudou.');
    }
    if ((await lstat(workspace.path)).isSymbolicLink() || relative(await this.paths.validate(workspace.path), workspace.path) ||
        (await gitCommand(workspace.path, ['symbolic-ref', 'HEAD'])).trim() !== `refs/heads/${workspace.branch}` ||
        relative(common, await realpath((await gitCommand(workspace.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd()))) {
      throw new DomainError('conflict', 'Não foi possível confirmar o vínculo do worktree com o projeto e a branch esperada.');
    }
    await this.rejectLinks(workspace.path);
  }

  private async rejectLinks(directory: string): Promise<void> {
    for (const name of await readdir(directory)) {
      const path = join(directory, name);
      const info = await lstat(path);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink > 1))) {
        throw new DomainError('conflict', 'O worktree contém links ou arquivos especiais; a escrita foi recusada.');
      }
      if (info.isDirectory()) await this.rejectLinks(path);
    }
  }
}
