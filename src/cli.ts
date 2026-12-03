#!/usr/bin/env node
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import { Argument, Command, CommanderError, Option } from 'commander';
import { DomainError, MESSAGE_TYPES, PROVIDERS, STATUSES, text } from './domain.js';
import type { NewMessageType, Provider, Status } from './domain.js';
import { GitExecutionWorkspace, GitRepositoryPaths } from './git-paths.js';
import type { RepositoryPaths } from './ports.js';
import { TeamService } from './service.js';
import type { Runner } from './service.js';
import {
  activityLine, agentLine, eventLine, projectLine, renderBoard, renderList, renderRun, renderTask, renderUsage, taskLine,
} from './presentation.js';

const { version }: { version: string } = createRequire(import.meta.url)('../package.json');
const cli = new Command()
  .name('equipe')
  .description('Quadro local com execução sequencial de tarefas e auditoria.')
  .version(version, '-V, --version', 'mostrar a versão')
  .helpOption('-h, --help', 'mostrar a ajuda do comando')
  .helpCommand('help [comando]', 'mostrar a ajuda')
  .option('--banco <caminho>', 'arquivo SQLite (padrão: EQUIPE_DB ou ~/.equipe/equipe.sqlite)')
  .option('--json', 'retornar o resultado como JSON')
  .configureHelp({ showGlobalOptions: true })
  .configureOutput({ outputError: () => {} })
  .exitOverride();

const git = new GitRepositoryPaths();

function databasePath(): string {
  const opts = cli.opts<{ banco?: string; json?: boolean }>();
  return resolve(text(opts.banco ?? process.env.EQUIPE_DB ?? join(homedir(), '.equipe', 'equipe.sqlite'), 'o caminho do banco'));
}

async function fileInfo(filename: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
  try {
    return await lstat(filename);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return undefined;
  }
}

// Resolve links nos pais que já existem, sem criar nada durante a validação.
async function canonicalLocation(filename: string): Promise<string> {
  try {
    return await realpath(filename);
  } catch (error) {
    const parent = dirname(filename);
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT') || filename === parent) throw error;
    if (await fileInfo(filename)) throw new DomainError('invalid', 'O caminho do banco contém um link sem destino acessível.');
    return join(await canonicalLocation(parent), relative(parent, filename));
  }
}

async function run<T>(
  action: (team: TeamService) => T | Promise<T>, format: (result: T) => string,
  filename = databasePath(), paths: RepositoryPaths = git, runner?: Runner,
): Promise<void> {
  const { SqliteStore } = await import('./sqlite-store.js');
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  const store = new SqliteStore(filename);
  try {
    const result = await action(new TeamService(store, paths, runner));
    console.log(cli.opts<{ json?: boolean }>().json ? JSON.stringify(result, null, 2) : format(result));
  } finally {
    store.close();
  }
}

function group(name: string, description: string): Command {
  return cli.command(name).description(description).helpOption('-h, --help', 'mostrar a ajuda do comando');
}

function statusArg(): Argument { return new Argument('<estado>', 'novo estado').choices(STATUSES); }
function repeated(value: string, previous: string[] = []): string[] { return [...previous, value]; }

const projects = group('projeto', 'cadastrar e listar projetos');
projects.command('cadastrar <projeto>')
  .description('cadastrar a raiz de um working tree Git sem modificá-lo')
  .requiredOption('--caminho <diretorio>', 'raiz local do working tree Git')
  .action(async (id: string, opts: { caminho: string }) => {
    const root = text(await git.validate(text(opts.caminho, 'o caminho do repositório')), 'o caminho do repositório');
    const filename = await canonicalLocation(databasePath());
    const inside = relative(root, filename);
    if (inside === '' || (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`))) {
      throw new DomainError('invalid', 'Escolha um arquivo de banco fora do repositório a cadastrar.');
    }
    if (((await fileInfo(filename))?.nlink ?? 0) > 1) {
      throw new DomainError('invalid', 'O arquivo de banco não pode ter múltiplos hard links.');
    }
    // A validação acima precede a abertura do banco; reutiliza a raiz já validada.
    return run((team) => team.registerProject(id, opts.caminho), projectLine, filename, { validate: async () => root });
  });
projects.command('listar').description('listar projetos cadastrados')
  .action(() => run((team) => team.listProjects(), (items) => renderList(items, projectLine)));

const agents = group('agente', 'cadastrar e listar agentes');
agents.command('cadastrar <agente>')
  .description('cadastrar um agente, sem executar modelos')
  .requiredOption('--nome <texto>', 'nome de exibição')
  .option('--modelo <nome>', 'modelo padrão ou rótulo manual; opcional nos papéis iniciais')
  .addOption(new Option('--provedor <provedor>', 'provedor de execução').choices(PROVIDERS))
  .action((id: string, opts: { nome: string; modelo?: string; provedor?: Provider }) =>
    run((team) => team.registerAgent(id, opts.nome, opts.modelo, opts.provedor), agentLine));
agents.command('provedor <agente>').description('configurar o provedor de um agente já cadastrado')
  .addArgument(new Argument('<provedor>').choices(PROVIDERS))
  .action((id: string, provider: Provider) => run((team) => team.configureAgentProvider(id, provider), agentLine));
agents.command('listar').description('listar agentes cadastrados')
  .action(() => run((team) => team.listAgents(), (items) => renderList(items, agentLine)));

const activities = group('atividade', 'registrar atividades e seu estado');
activities.command('criar <projeto>')
  .description('registrar o pedido original em um projeto')
  .requiredOption('--pedido <texto>', 'pedido original')
  .action((projectId: string, opts: { pedido: string }) =>
    run((team) => team.createActivity(projectId, opts.pedido), activityLine));
activities.command('estado <atividade>').addArgument(statusArg())
  .description('alterar o estado manual da atividade')
  .action((id: string, status: Status) => run((team) => team.changeActivityStatus(id, status), activityLine));

cli.command('quadro <projeto>').description('mostrar atividades e tarefas do projeto')
  .action((id: string) => run((team) => team.getBoard(id), renderBoard));
cli.command('uso').description('mostrar o uso local observado, não a cota dos provedores')
  .action(() => run((team) => team.getUsage(), renderUsage));

const tasks = group('tarefa', 'criar, consultar, atribuir e acompanhar tarefas');
tasks.command('criar <atividade>')
  .description('criar uma tarefa pendente já atribuída')
  .requiredOption('--descricao <texto>', 'descrição da tarefa')
  .requiredOption('--agente <agente>', 'identificador do responsável')
  .requiredOption('--criterio <texto>', 'critério de aceite (repetível)', repeated)
  .option('--depende-de <tarefa>', 'ID de dependência existente no mesmo projeto (repetível)', repeated)
  .option('--modelo <nome>', 'sobrescrever modelo padrão do agente')
  .option('--esforco <nivel>', 'esforço do Codex para esta tarefa')
  .option('--branch <nome>', 'branch de referência')
  .option('--worktree <caminho>', 'worktree de referência')
  .action((activityId: string, opts: {
    descricao: string; agente: string; criterio: string[]; dependeDe?: string[]; modelo?: string; esforco?: string; branch?: string; worktree?: string;
  }) => run((team) => team.createTask({
    activityId, description: opts.descricao, agentId: opts.agente, acceptanceCriteria: opts.criterio,
    dependencyIds: opts.dependeDe, model: opts.modelo, effort: opts.esforco, branch: opts.branch, worktree: opts.worktree,
  }), taskLine));
tasks.command('detalhar <tarefa>').description('mostrar tarefa, dependências, evidências, mensagens e decisões')
  .action((id: string) => run((team) => team.getTaskDetails(id), renderTask));
tasks.command('atribuir <tarefa> <agente>').description('alterar agente ou modelo da tarefa')
  .option('--modelo <nome>', 'sobrescrever modelo padrão do agente')
  .option('--esforco <nivel>', 'esforço do Codex para esta tarefa')
  .action((id: string, agentId: string, opts: { modelo?: string; esforco?: string }) =>
    run((team) => team.assignTask(id, agentId, opts.modelo, opts.esforco), taskLine));
tasks.command('executar <tarefa>').description('executar uma única tarefa com o agente atribuído')
  .option('--editar', 'permitir edição somente no worktree gerenciado da tarefa')
  .option('--retomar', 'retomar a sessão exata da última tentativa, com as mesmas permissões')
  .action(async (id: string, opts: { editar?: boolean; retomar?: boolean }) => {
    const abort = new AbortController();
    const interrupt = () => abort.abort();
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const filename = await canonicalLocation(databasePath());
      if (((await fileInfo(filename))?.nlink ?? 0) > 1) throw new DomainError('invalid', 'O arquivo de banco não pode ter múltiplos hard links.');
      const [{ CodexAdapter }, { AntigravityAdapter }] = await Promise.all([import('./codex-adapter.js'), import('./agy-adapter.js')]);
      const runner = { workspace: new GitExecutionWorkspace(git, filename), adapters: { codex: new CodexAdapter(), antigravity: new AntigravityAdapter() } };
      await run(async (team) => {
        const result = await team.executeTask(id, { canEdit: !!opts.editar, resume: !!opts.retomar, signal: abort.signal });
        if (result.state !== 'sucesso') process.exitCode = result.state === 'interrompida' ? 130 : 1;
        return result;
      }, renderRun, filename, git, runner);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  });
tasks.command('recuperar <execucao>').description('liberar uma execução cujo processo e filhos já terminaram')
  .option('--confirmar', 'confirmar que o provedor e todos os processos filhos pararam')
  .action((id: string, opts: { confirmar?: boolean }) => run((team) => team.recoverExecution(id, !!opts.confirmar), renderRun));
tasks.command('estado <tarefa>').addArgument(statusArg()).description('alterar o estado da tarefa')
  .action((id: string, status: Status) => run((team) => team.changeTaskStatus(id, status), taskLine));
tasks.command('evidencia <tarefa>').description('registrar uma evidência de conclusão')
  .requiredOption('--conteudo <texto>', 'descrição, referência ou resultado da verificação')
  .action((id: string, opts: { conteudo: string }) =>
    run((team) => team.recordEvidence(id, opts.conteudo), (evidence) => `Evidência ${evidence.id} registrada.`));

const messages = group('mensagem', 'registrar avisos, dúvidas e respostas');
messages.command('registrar <tarefa>').description('registrar uma mensagem vinculada à tarefa')
  .addOption(new Option('--tipo <tipo>', 'tipo da mensagem').choices(MESSAGE_TYPES).makeOptionMandatory())
  .requiredOption('--de <agente>', 'identificador do remetente')
  .requiredOption('--para <agente>', 'identificador do destinatário')
  .requiredOption('--assunto <texto>', 'assunto')
  .requiredOption('--conteudo <texto>', 'conteúdo da mensagem')
  .action((taskId: string, opts: { tipo: NewMessageType; de: string; para: string; assunto: string; conteudo: string }) =>
    run((team) => team.recordMessage({
      taskId, type: opts.tipo, senderId: opts.de, recipientId: opts.para, subject: opts.assunto, content: opts.conteudo,
    }), (message) => `Mensagem ${message.id} registrada.`));
messages.command('responder <duvida>').description('responder a uma dúvida pelo ID da mensagem original')
  .requiredOption('--conteudo <texto>', 'conteúdo da resposta')
  .action((id: string, opts: { conteudo: string }) =>
    run((team) => team.answerQuestion(id, opts.conteudo), (message) => `Resposta ${message.id} registrada.`));

group('decisao', 'registrar decisões e tarefas afetadas').command('registrar')
  .description('registrar uma decisão para tarefas do mesmo projeto')
  .requiredOption('--autor <agente>', 'identificador do autor')
  .requiredOption('--assunto <texto>', 'assunto')
  .requiredOption('--conteudo <texto>', 'conteúdo da decisão')
  .requiredOption('--tarefa <id>', 'ID da tarefa afetada (repetível)', repeated)
  .action((opts: { autor: string; assunto: string; conteudo: string; tarefa: string[] }) =>
    run((team) => team.recordDecision({ authorId: opts.autor, subject: opts.assunto, content: opts.conteudo, taskIds: opts.tarefa }),
      (decision) => `Decisão ${decision.id} registrada.`));

group('eventos', 'consultar a trilha de auditoria').command('listar')
  .description('listar eventos por ordem de sequência crescente')
  .option('--projeto <projeto>', 'filtrar por identificador do projeto')
  .option('--apos <sequencia>', 'cursor exclusivo (inteiro ≥ 0)', '0')
  .option('--limite <numero>', 'quantidade máxima (1–1000)', '100')
  .action((opts: { projeto?: string; apos: string; limite: string }) => run((team) => team.listEvents({
    ...(opts.projeto === undefined ? {} : { projectId: opts.projeto }),
    after: /^\d+$/u.test(opts.apos) ? Number(opts.apos) : NaN,
    limit: /^\d+$/u.test(opts.limite) ? Number(opts.limite) : NaN,
  }), (items) => renderList(items, eventLine)));

function valueOptions(command: Command): string[] {
  return [
    ...command.options.filter((option) => option.required).map((option) => option.long ?? option.short ?? ''),
    ...command.commands.flatMap(valueOptions),
  ];
}

try {
  const argv = process.argv.slice(2);
  const takesValue = new Set(valueOptions(cli));
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === undefined || !takesValue.has(arg)) continue;
    const next = argv[++i];
    if (next === undefined || /^-(?:[A-Za-z]|-)/u.test(next)) {
      throw new CommanderError(2, 'equipe.missingOptionValue', 'Opção sem valor.');
    }
  }
  await cli.parseAsync(argv, { from: 'user' });
} catch (error) {
  if (error instanceof CommanderError) {
    if (error.exitCode !== 0) {
      console.error('Argumentos inválidos ou incompletos. Consulte --help no comando desejado.');
      process.exitCode = 2;
    }
  } else if (error instanceof DomainError) {
    console.error(error.message);
    process.exitCode = 1;
  } else {
    // Evita expor entradas e detalhes locais de Git, SQLite ou do sistema de arquivos.
    console.error('Não foi possível executar o comando. Verifique o caminho, o acesso e a disponibilidade do banco.');
    process.exitCode = 1;
  }
}
