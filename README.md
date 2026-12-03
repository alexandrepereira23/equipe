# equipe — etapa 2

CLI local para organizar pedidos, tarefas, agentes, conversas e decisões em projetos Git. Execute **uma tarefa cadastrada por vez** com Codex ou Antigravity. O quadro e o histórico ficam no SQLite local. Cadastrar ou atribuir um agente não inicia a execução.

## Instalar e executar

Pré-requisitos: Node.js 24 ou superior, npm e Git no `PATH`. Na pasta do `equipe`:

```powershell
npm ci
npm run build
node ./dist/cli.js --help
node ./dist/cli.js --version
```

Se o PowerShell bloquear `npm.ps1`, use `npm.cmd` nos mesmos comandos. Para disponibilizar o executável `equipe` no `PATH`, rode `npm link` depois do build; sem isso, use `node ./dist/cli.js` como abaixo.

### Autenticação e modelos

- **Codex:** o [SDK TypeScript](https://developers.openai.com/codex/codex-sdk) usa o runtime nativo instalado por `npm ci` (não omita dependências opcionais). Entre com sua conta ChatGPT pelo `codex login` e confira `codex login status`. O SDK usa a mesma configuração de login local (inclusive `CODEX_HOME`, se definido). Opcionalmente, `EQUIPE_CODEX_BIN` aponta para um binário Codex nativo compatível; no Windows, use `codex.exe`, não o shim `.cmd`.
- **Antigravity:** instale a [CLI `agy`](https://antigravity.google/docs/cli/reference/) e abra `agy` uma vez para entrar na conta. Confira `agy --version`, `agy --help` e `agy models`. Se não estiver no `PATH`, `EQUIPE_AGY_BIN` pode apontar para o executável por caminho absoluto.
- O `equipe` não pede, lê, extrai nem armazena chaves ou tokens de autenticação. O login é gerenciado pelos respectivos provedores; acesso pela assinatura não implica acesso pela API. O texto da tarefa é enviado ao provedor; não inclua segredos.

| ID do agente, quando cadastrado sem `--modelo` | Provedor | Modelo solicitado | Esforço |
| --- | --- | --- | --- |
| `coordenador` (ou `coordenacao`) | Codex | `gpt-6.2-sol` | `high` |
| `frontend` | Antigravity | `gemini-4-neon-medium` | embutido no ID |

Para outros agentes, passe `--provedor codex` ou `--provedor antigravity` e `--modelo <id>` no cadastro. Para um agente existente, use `agente provedor <agente> <provedor>`. Use `tarefa criar` ou `tarefa atribuir` com `--modelo <id>` para selecionar o modelo da tarefa e, no Codex, `--esforco <nivel>`. Agentes/tarefas da etapa 1 com modelo `manual` continuam manuais até que um modelo executável seja atribuído à tarefa.

Se o ID padrão não estiver disponível, descubra o valor exato com `codex debug models` (campos `slug` e `supported_reasoning_levels`, ou `/model` no Codex) ou com `agy models`, que lista, por exemplo, as variantes do Neon. O catálogo do Codex pode conter dados em cache; a conta ainda pode rejeitar o turno. Não há fallback para Astra, Carbon ou outro modelo. Se o provedor reportar redirecionamento ou divergência, a tentativa falha. O quadro distingue o modelo **solicitado**, o **selecionado** quando informado pela CLI e o **efetivo** quando informado na resposta do provedor. Os eventos Codex SDK 0.166 e o envelope headless documentado do `agy` normalmente não atestam o modelo servido: nesse caso o campo fica não confirmado, mesmo com um turno válido.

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
| `agente cadastrar <agente>` | `--nome <texto>`, `--modelo <nome>` (opcional para papéis iniciais), `--provedor <provedor>` opcional; use `manual` para um agente humano |
| `agente provedor <agente> <provedor>` | Define `codex` ou `antigravity` para um agente existente |
| `agente listar` | Lista os agentes cadastrados |
| `atividade criar <projeto>` | `--pedido <texto>` |
| `atividade estado <atividade> <estado>` | Altera o estado da atividade |
| `quadro <projeto>` | Mostra atividades e tarefas do projeto |
| `tarefa criar <atividade>` | `--descricao <texto> --agente <agente> --criterio <texto>`; opcionais: `--depende-de <tarefa> --modelo <nome> --esforco <nivel> --branch <nome> --worktree <caminho>` |
| `tarefa detalhar <tarefa>` | Mostra critérios, dependências, evidências, mensagens, decisões e histórico de execução |
| `tarefa atribuir <tarefa> <agente>` | Opcionais: `--modelo <nome>` e `--esforco <nivel>`; sem modelo, usa o padrão do agente |
| `tarefa executar <tarefa>` | Somente leitura por padrão. `--editar` permite escrita isolada. `--retomar` reutiliza a sessão exata, o diretório e o modo de edição da última tentativa |
| `tarefa recuperar <execucao>` | `--confirmar` para liberar a reserva depois de verificar que **o provedor e seus processos filhos** pararam |
| `tarefa estado <tarefa> <estado>` | Altera o estado da tarefa |
| `tarefa evidencia <tarefa>` | `--conteudo <texto>` |
| `mensagem registrar <tarefa>` | `--tipo <aviso\|duvida> --de <agente> --para <agente> --assunto <texto> --conteudo <texto>` |
| `mensagem responder <duvida>` | `--conteudo <texto>`; usa o ID da dúvida, na mesma tarefa e com remetente e destinatário invertidos |
| `decisao registrar` | `--autor <agente> --assunto <texto> --conteudo <texto> --tarefa <id>` |
| `eventos listar` | `--projeto <projeto>` opcional, `--apos <sequencia>` (exclusivo, padrão `0`) e `--limite <numero>` (1–1000, padrão `100`) |
| `uso` | Totais locais observados de Codex e Antigravity, não a cota da assinatura |

Repita `--criterio` e `--depende-de` em `tarefa criar`, ou `--tarefa` em `decisao registrar`, para registrar vários valores. `--json` retorna dados em stdout. Quando a tentativa foi registrada, `tarefa executar` devolve seu resultado mesmo em falha (`1`) ou interrupção (`130`). Erros que impedem a operação vão para stderr; erros de sintaxe usam código `2`.

### Estados

Atividades e tarefas começam em `pendente` e usam a mesma tabela de transições:

| Estado atual | Próximos estados |
| --- | --- |
| `pendente` | `em-andamento`, `bloqueada` |
| `em-andamento` | `bloqueada`, `em-revisao` |
| `bloqueada` | `pendente`, `em-andamento` |
| `em-revisao` | `em-andamento`, `bloqueada`, `concluida` |
| `concluida` | nenhum |

Uma tarefa só executa depois que suas dependências forem concluídas. Enquanto roda, fica `em-andamento`. Um turno bem-sucedido leva a `em-revisao`; falha, interrupção ou aprovação pendente leva a `bloqueada`. O resumo do agente não é evidência de aceite: só conclua manualmente após validar e registrar evidência. A atividade não muda automaticamente. A atividade só pode ser concluída se tiver pelo menos uma tarefa e todas estiverem concluídas. Uma vez concluída, ela não aceita novas tarefas.

### Isolamento e retomada

- Com `--editar`, a ferramenta cria uma branch `equipe/<id>` e um worktree gerenciado ao lado do banco, a partir do commit `HEAD`. Arquivos sem commit na árvore principal não são copiados. As referências `--branch` e `--worktree` do cadastro são apenas metadados da etapa 1; não concedem acesso. O checkout não roda hooks ou filtros externos; projetos que dependem de LFS, filtros ou submódulos podem precisar de preparação manual. Worktrees e branches são preservados para revisão, não limpos automaticamente. O worktree compartilha metadados Git com o repositório original; não é uma VM.
- Codex usa o sandbox `read-only` ou `workspace-write` sem raízes adicionais ou rede para ferramentas e sem escalonamento de aprovação. Antigravity usa permissões por sessão, nega terminal, web e MCP, e só permite edições diretas no workspace gerenciado quando solicitado. Nesse provedor, rode builds/testes manualmente; uma negativa headless pode vir com exit `0` e ainda impedir a revisão. Use perfis locais e repositórios confiáveis, sem hooks, plugins ou integrações externas. Não rode código não confiável contando apenas com um worktree. A ferramenta não faz merge, push, deploy nem muda a branch em uso na árvore principal.
- Há uma reserva por banco, inclusive entre terminais. Use `Ctrl+C` para interromper. Se a reserva ficar retida (encerramento abrupto ou processo filho incerto), confirme no mesmo computador que o PID, o provedor e seus filhos pararam antes de executar `tarefa recuperar <execucao> --confirmar`. Retome com `tarefa executar <tarefa> --retomar` se a última tentativa tiver sessão, mesma atribuição e diretório. Sem `--retomar` abre-se uma sessão nova, sem perder o histórico. Não use a mesma sessão em outro terminal durante a execução.

### Teste manual com os provedores

Depois do login de ambos, faça este teste em PowerShell na raiz do `equipe`. Ele faz chamadas reais à conta e usa um repositório descartável:

```powershell
$demo = Join-Path ([IO.Path]::GetTempPath()) ('equipe-real-' + [guid]::NewGuid())
$repo = Join-Path $demo 'repo'
git init --initial-branch=main $repo
Set-Content (Join-Path $repo 'README.md') '# Demo'
git -C $repo add README.md
git -C $repo -c user.name=Demo -c user.email=demo@example.invalid -c commit.gpgSign=false commit -m 'Base'
$env:EQUIPE_DB = Join-Path $demo 'equipe.sqlite'
node ./dist/cli.js projeto cadastrar demo --caminho $repo
node ./dist/cli.js agente cadastrar coordenador --nome 'Coordenação'
node ./dist/cli.js agente cadastrar frontend --nome 'Frontend'
$a = (node ./dist/cli.js --json atividade criar demo --pedido 'Verificar execução dos provedores' | ConvertFrom-Json).id
$c = (node ./dist/cli.js --json tarefa criar $a --agente coordenador --descricao 'Informe o título do README, sem editar' --criterio 'Título descrito' | ConvertFrom-Json).id
$f = (node ./dist/cli.js --json tarefa criar $a --agente frontend --descricao 'Crie um arquivo demo.txt com o texto Olá' --criterio 'Arquivo criado no worktree' | ConvertFrom-Json).id
node ./dist/cli.js tarefa executar $c
node ./dist/cli.js tarefa executar $f --editar
node ./dist/cli.js quadro demo
node ./dist/cli.js tarefa detalhar $f
node ./dist/cli.js uso
git -C $repo status --short
```

No sucesso, as duas tarefas ficam `em-revisao`. Confira `demo.txt` no caminho gerenciado exibido em `tarefa detalhar`; a árvore principal deve continuar limpa. Para testar a sessão sem criar outra, repita uma tarefa com `--retomar` e compare o ID da sessão. Se o provedor não devolver o modelo servido ou consumo comparável, confirme a indicação de indisponibilidade em vez de esperar números inventados.

## Dados, serviços e testes

- O banco é `~/.equipe/equipe.sqlite` por padrão. Use `EQUIPE_DB` ou, com precedência, `--banco <caminho>` para escolher outro arquivo. Mantenha-o fora dos repositórios, em pasta privada. O cadastro consulta o Git sem alterar o repositório; não baixa nada nem exige acesso ao remoto.
- O SQLite é local e não criptografado. Não cole chaves, tokens, senhas, URLs autenticadas nem dados sensíveis no texto ou em argumentos: o terminal também pode manter histórico. Não há campo de credenciais; o filtro de formatos comuns é complementar e não detecta todos os segredos.
- A CLI (`src/cli.ts`, `src/presentation.ts`) é só apresentação. `src/index.ts` exporta `TeamService`, os tipos de domínio, as portas e as implementações locais de SQLite e validação Git. Os métodos de serviço retornam dados estruturados e não escrevem no terminal. Uma futura interface web pode usar os mesmos métodos.
- A migração SQLite v1 → v2 é automática e transacional. Início, sessão, worktree e término ficam no histórico; alterações auditadas e seus eventos compartilham transações. `listEvents({ projectId, after, limit })` usa o último `sequence` recebido como cursor.
- `uso` soma apenas contadores observados, por provedor e por campo; cache e raciocínio podem ser partes de entrada/saída, não some todos os campos entre si. Quando há apenas um acumulado, o delta precisa de uma referência comparável da mesma sessão. O Codex tenta obter essa referência do histórico local. Na retomada do `agy`, sem garantia de continuidade dos contadores entre processos, o acumulado é registrado mas não somado. A ausência de medição não significa consumo zero, e nada disso é saldo ou cota oficial.
- `npm test` compila e roda os testes de domínio, migração e uso, testes dos protocolos com doubles, Git/SQLite descartáveis e testes da CLI em processos separados. Não requer login, acesso a modelos nem consumo da conta. `npm run build` gera `dist/` e as declarações TypeScript.

## Fora da etapa 2

Planejamento, distribuição de tarefas, conversas diretas entre agentes, execução paralela, notificações automáticas e interface web. A porta `AgentAdapter` recebe contexto estruturado; a etapa não usa mensagens ou decisões para iniciar outras execuções.
