import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { agySettings, agyStream, hasAgyModel } from '../dist/agy-adapter.js';
import { consumeCodex } from '../dist/codex-adapter.js';

const directory = resolve('projeto de teste');
const originalDirectory = resolve('original');
function input(model = 'gpt-6.2-sol', options = {}) {
  const sessions = [];
  return { model, sessions, signal: new AbortController().signal, resumeSessionId: null,
    directory, originalDirectory, canEdit: false, onSession(id) { sessions.push(id); }, ...options };
}

function mockedAgy(request, { status = 'SUCCESS', model = request.model, id = 'sessao', stderr = '', steps = [], code = 0 } = {}) {
  const stream = agyStream(request);
  const feed = (item) => stream.onLine(JSON.stringify(item));
  feed({ event: 'init', conversation_id: id, init: { model, cwd: directory, permission_mode: 'request-review' } });
  assert.deepEqual(request.sessions, request.resumeSessionId && request.resumeSessionId !== id ? [] : [id]);
  for (const step of steps) feed({ event: 'step_update', step_update: step });
  feed({ event: 'result', result: { conversation_id: id, status, response: 'Resumo do provedor', num_turns: 1,
    usage: { output_tokens: 2, input_tokens: 4, total_tokens: 6, thinking_tokens: 0 } } });
  return stream.finish({ code, signal: null, stdout: '', stderr });
}

test('Antigravity: catálogo exige slug exato; configuração reportada não vira modelo servido', () => {
  assert.equal(hasAgyModel('gemini-4-neon-medium\tGemini Neon\r\n', 'gemini-4-neon-medium'), true);
  assert.equal(hasAgyModel('gemini-4-neon-medium\tGemini Neon\r\n', 'gemini-4-neon'), false);
  const request = input('gemini-4-neon-medium');
  const result = mockedAgy(request);
  assert.equal(result.state, 'sucesso');
  assert.equal(result.selectedModel, request.model);
  assert.equal(result.effectiveModel, null);
  assert.deepEqual(result.usage, { scope: 'session', counts: { output: 2, input: 4, total: 6, reasoning: 0 } });
});

test('Antigravity: aprovação negada mesmo com exit 0; não aceita outro modelo nem outra conversa', () => {
  const result = mockedAgy(input('neon'), { stderr: 'Tool run_command requires approval in headless mode.' });
  assert.equal(result.state, 'aprovacao-pendente');
  assert.equal(mockedAgy(input('neon'), { model: 'carbon' }).error.code, 'modelo-divergente');
  assert.equal(mockedAgy(input('neon', { resumeSessionId: 'antiga' })).error.code, 'sessao-divergente');
  const interrupted = mockedAgy(input('neon'), { status: 'INTERRUPTED', code: 1 });
  assert.equal(interrupted.state, 'interrompida');
  assert.equal(interrupted.sessionId, 'sessao');
  assert.equal(mockedAgy(input('neon'), { steps: [{ tool_name: 'invoke_subagent' }] }).error.code, 'politica');
});

test('Antigravity: limita edição, terminal, rede e MCP por sessão', () => {
  const read = JSON.parse(agySettings(input('neon')));
  const write = JSON.parse(agySettings(input('neon', { canEdit: true })));
  assert.equal(write.agentMode, 'accept-edits');
  assert.equal(write.toolPermission, 'request-review');
  assert.equal(write.allowNonWorkspaceAccess, false);
  assert.ok(read.permissions.deny.includes('write_file(*)'));
  assert.ok(write.permissions.deny.includes(`write_file(${originalDirectory.replaceAll('\\', '/')})`));
  assert.ok(write.permissions.deny.includes('command(*)'));
  assert.ok(write.permissions.deny.includes('mcp(*)'));
});

const turn = [
  { type: 'thread.started', thread_id: 'sessao-exata' },
  { type: 'item.completed', item: { type: 'agent_message', text: 'Resumo.' } },
  { type: 'turn.completed', usage: { input_tokens: 40, output_tokens: 6 } },
];

test('Codex: conserva sessão e snapshot sem fingir que o servidor confirmou o modelo', async () => {
  const request = input();
  const result = await consumeCodex(turn, request, { input: 11 });
  assert.equal(result.state, 'sucesso');
  assert.equal(result.effectiveModel, null);
  assert.deepEqual(result.usage, { scope: 'session', counts: { input: 40, output: 6 }, before: { input: 11 } });
  assert.deepEqual(request.sessions, ['sessao-exata']);
});

test('Codex: rejeita reroteamento, autorização pendente e fim de stream sem completar', async () => {
  const item = (message) => ({ type: 'item.completed', item: { type: 'error', message } });
  assert.equal((await consumeCodex([...turn, item('model rerouted: diferente')], input())).error.code, 'modelo-divergente');
  assert.equal((await consumeCodex([...turn, item('approval policy is never')], input())).state, 'aprovacao-pendente');
  assert.equal((await consumeCodex(turn.slice(0, -1), input())).state, 'falha');
  const abort = new AbortController();
  abort.abort();
  const stopped = await consumeCodex(turn.slice(0, 1), input(undefined, { signal: abort.signal }));
  assert.equal(stopped.state, 'interrompida');
  assert.equal(stopped.sessionId, 'sessao-exata');
});
