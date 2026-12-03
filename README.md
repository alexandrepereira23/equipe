# equipe — etapa 1

CLI local para organizar pedidos, tarefas, agentes, conversas e decisões em vários projetos Git. Todos os registros são manuais. O nome de modelo é metadado: cadastrar um agente não autentica nem executa nada.

## Instalar e executar

Pré-requisitos: Node.js 24 ou superior, npm e Git no `PATH`. Na pasta do `equipe`:

```powershell
npm ci
npm run build
node ./dist/cli.js --help
node ./dist/cli.js --version
```

Se o PowerShell bloquear `npm.ps1`, use `npm.cmd` nos mesmos comandos. Para disponibilizar o executável `equipe` no `PATH`, rode `npm link` depois do build; sem isso, use `node ./dist/cli.js` como abaixo.

## Experimentar sem tocar nos seus projetos

Este exemplo PowerShell cria um repositório e um banco temporários separados. Para usar um projeto real, informe a raiz do working tree existente, sem rodar `git init` nele.

```powershell
$demo = Join-Path ([IO.Path]::GetTempPath()) ('equipe-demo-' + [guid]::NewGuid())
$repo = Join-Path $demo 'repositorio'
git init $repo
$env:EQUIPE_DB = Join-Path $demo 'equipe.sqlite'

node ./dist/cli.js projeto cadastrar demo --caminho $repo
node ./dist/cli.js agente cadastrar coordenacao --nome 'Coordenação' --modelo manual
node ./dist/cli.js agente cadastrar revisao --nome 'Revisão' --modelo manual

$atividade = (node ./dist/cli.js --json atividade criar demo --pedido 'Revisar o relatório' | ConvertFrom-Json).id
$tarefa = (node ./dist/cli.js --json tarefa criar $atividade --descricao 'Conferir o formato' --agente revisao --criterio 'Formato definido' | ConvertFrom-Json).id
$duvida = (node ./dist/cli.js --json mensagem registrar $tarefa --tipo duvida --de revisao --para coordenacao --assunto Formato --conteudo 'Usar CSV?' | ConvertFrom-Json).id

node ./dist/cli.js mensagem responder $duvida --conteudo 'Sim, usar CSV.'
node ./dist/cli.js decisao registrar --autor coordenacao --assunto Formato --conteudo 'Adotar CSV.' --tarefa $tarefa
node ./dist/cli.js tarefa estado $tarefa em-andamento
node ./dist/cli.js tarefa estado $tarefa em-revisao
node ./dist/cli.js tarefa evidencia $tarefa --conteudo 'CSV conferido manualmente.'
node ./dist/cli.js tarefa estado $tarefa concluida
node ./dist/cli.js quadro demo
node ./dist/cli.js tarefa detalhar $tarefa
node ./dist/cli.js eventos listar --projeto demo --apos 0 --limite 20
```

Cada comando é um novo processo. Volte a executar `quadro demo` com o mesmo `EQUIPE_DB` para retomar o trabalho. O estado da atividade é manual e ficou `pendente` neste exemplo, mesmo com a tarefa concluída. O exemplo deixa os dados em `$demo` e configura `EQUIPE_DB` apenas na sessão atual do terminal.

## Referência dos comandos

Use `--help` no grupo ou subcomando, por exemplo `node ./dist/cli.js tarefa criar --help`. Os identificadores de projeto e agente são escolhidos no cadastro (`letras-minusculas`, dígitos e hífens). Os demais IDs são gerados pela ferramenta.

| Comando | Argumentos e opções |
| --- | --- |
| `projeto cadastrar <projeto>` | `--caminho <diretorio>`; aceita a raiz de um working tree Git, inclusive um worktree vinculado |
| `projeto listar` | Lista os projetos cadastrados |
| `agente cadastrar <agente>` | `--nome <texto> --modelo <nome>`; use `manual` para um agente humano |
| `agente listar` | Lista os agentes cadastrados |
| `atividade criar <projeto>` | `--pedido <texto>` |
| `atividade estado <atividade> <estado>` | Altera o estado da atividade |
| `quadro <projeto>` | Mostra atividades e tarefas do projeto |
| `tarefa criar <atividade>` | `--descricao <texto> --agente <agente> --criterio <texto>`; opcionais: `--depende-de <tarefa> --modelo <nome> --branch <nome> --worktree <caminho>` |
| `tarefa detalhar <tarefa>` | Mostra critérios, dependências, evidências, mensagens e decisões |
| `tarefa atribuir <tarefa> <agente>` | Opcional: `--modelo <nome>`; sem opção, usa o padrão do agente |
| `tarefa estado <tarefa> <estado>` | Altera o estado da tarefa |
| `tarefa evidencia <tarefa>` | `--conteudo <texto>` |
| `mensagem registrar <tarefa>` | `--tipo <aviso\|duvida> --de <agente> --para <agente> --assunto <texto> --conteudo <texto>` |
| `mensagem responder <duvida>` | `--conteudo <texto>`; usa o ID da dúvida, na mesma tarefa e com remetente e destinatário invertidos |
| `decisao registrar` | `--autor <agente> --assunto <texto> --conteudo <texto> --tarefa <id>` |
| `eventos listar` | `--projeto <projeto>` opcional, `--apos <sequencia>` (exclusivo, padrão `0`) e `--limite <numero>` (1–1000, padrão `100`) |

Repita `--criterio` e `--depende-de` em `tarefa criar`, ou `--tarefa` em `decisao registrar`, para registrar vários valores. `--json` retorna um objeto ou uma lista em stdout, sem depender da formatação para o terminal. Erros vão para stderr: código `1` para falha de operação e `2` para erro de uso.

### Estados

Atividades e tarefas começam em `pendente` e usam a mesma tabela de transições:

| Estado atual | Próximos estados |
| --- | --- |
| `pendente` | `em-andamento`, `bloqueada` |
| `em-andamento` | `bloqueada`, `em-revisao` |
| `bloqueada` | `pendente`, `em-andamento` |
| `em-revisao` | `em-andamento`, `bloqueada`, `concluida` |
| `concluida` | nenhum |

Uma tarefa só conclui com as dependências concluídas e com ao menos uma evidência. Dependências são definidas na criação e apontam para tarefas existentes do mesmo projeto, inclusive de outras atividades. O estado da atividade não muda automaticamente. A atividade só pode ser concluída se tiver pelo menos uma tarefa e todas estiverem concluídas. Uma vez concluída, ela não aceita novas tarefas. Branch e worktree são referências textuais: o `equipe` não os cria, altera nem executa comandos neles.

## Dados, serviços e testes

- O banco é `~/.equipe/equipe.sqlite` por padrão. Use `EQUIPE_DB` ou, com precedência, `--banco <caminho>` para escolher outro arquivo. Mantenha-o fora dos repositórios, em pasta privada. O cadastro consulta o Git sem alterar o repositório; não baixa nada nem exige acesso ao remoto.
- O SQLite é local e não criptografado. Não cole chaves, tokens, senhas, URLs autenticadas nem dados sensíveis no texto ou em argumentos: o terminal também pode manter histórico. Não há campo de credenciais; o filtro de formatos comuns é complementar e não detecta todos os segredos.
- A CLI (`src/cli.ts`, `src/presentation.ts`) é só apresentação. `src/index.ts` exporta `TeamService`, os tipos de domínio, as portas e as implementações locais de SQLite e validação Git. Os métodos de serviço retornam dados estruturados e não escrevem no terminal. Uma futura interface web pode usar os mesmos métodos.
- O esquema SQLite é versionado. Alterações auditadas e seus eventos compartilham a mesma transação. `listEvents({ projectId, after, limit })` permite consultar novos eventos pelo último `sequence` recebido; a etapa 1 não oferece notificações automáticas.
- `npm test` compila e roda os testes de domínio/persistência e os testes ponta a ponta que invocam a CLI em processos separados. `npm run build` gera `dist/` e as declarações TypeScript.

## Fora da etapa 1

Interface web, notificações em tempo real, autenticação, gerenciamento de worktrees e execução/orquestração automática de agentes. `AgentAdapter` é apenas um contrato para uma integração futura. Nem Codex, nem Antigravity, nem qualquer modelo são executados pela ferramenta nesta etapa.
