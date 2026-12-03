import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { DomainError } from './domain.js';
import type { RepositoryPaths } from './ports.js';

const exec = promisify(execFile);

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
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
    const binary = await gitBinary();
    let root: string;
    try {
      const { stdout } = await exec(binary, ['--no-optional-locks', '-C', directory, 'rev-parse', '--show-toplevel'], {
        cwd: import.meta.dirname,
        env, encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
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
