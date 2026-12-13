#!/usr/bin/env node
// Stand-in for an ACP agent (`opencode acp`) so the deck's ACP client can be
// exercised without a model. Message shapes are copied from opencode 2.0.32.
//
// Prompt words steer it: "tool" runs a read tool, "permission" asks before an
// edit (allowed: it completes; rejected: the turn ends cancelled, as in
// opencode), "fs" asks the client to read a file (the deck has no fs, so it
// expects -32601), "slow" streams until session/cancel ("deaf": and ignores
// it), "edit" changes a file (a whole-file diff), "run" runs a command,
// "retry" fails its model call over and over, as opencode does when the model
// cannot read an image, until session/cancel, "crash" exits.
//
// FAKE_ACP_LOG=<file> appends every method it receives, so a test can check
// what arrived and in what order. FAKE_ACP_STUBBORN=1 ignores the end of stdin.
// FAKE_ACP_STORE=<file> keeps each finished turn, so a later process can
// list the sessions (session/list) and replay one (session/load), as opencode
// keeps them on disk. FAKE_ACP_FLAVOR=antigravity offers models and thinking
// levels the way `agy acp` 1.5 does: modes default|plan, a level per model
// (none for one of them), and `models.availableModels` as model-level pairs.
import fs from 'node:fs';

const log = (m) => { if (process.env.FAKE_ACP_LOG) fs.appendFileSync(process.env.FAKE_ACP_LOG, m + '\n'); };
const out = (msg) => process.stdout.write(JSON.stringify(msg) + '\n');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const update = (sessionId, u) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });

const sessions = new Map();   // sessionId -> { cwd, active, cancel }
const STORE = process.env.FAKE_ACP_STORE;
const stored = () => { try { return JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { return []; } };
let nextSession = 1;
let nextRequest = 0;          // agent -> client ids start at 0, as opencode's do
const waiting = new Map();    // our request id -> resolve(reply)

function ask(method, params) {
  const id = nextRequest++;
  out({ jsonrpc: '2.0', id, method, params });
  return new Promise(r => waiting.set(id, r));
}

const AGY = process.env.FAKE_ACP_FLAVOR === 'antigravity';
const opencodeOptions = (mode = 'build') => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fake/model', options: [{ value: 'fake/model', name: 'Fake model' }] },
  { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] },
];
const AGY_MODELS = { 'gem-fast': { name: 'Gem Fast', levels: ['low', 'high'], level: 'high' }, 'gem-orch': { name: 'Gem Orchestrator', levels: [] } };
const LEVEL_NAME = { low: 'Low', high: 'High' };
const agyOptions = ({ model = 'gem-fast', level, mode = 'default' } = {}) => {
  const m = AGY_MODELS[model];
  return [
    { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: Object.entries(AGY_MODELS).map(([value, x]) => ({ value, name: x.name })) },
    ...(m.levels.length ? [{ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: level || m.level, options: m.levels.map(value => ({ value, name: LEVEL_NAME[value] })) }] : []),
    { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
  ];
};
const agyModels = () => ({ availableModels: Object.entries(AGY_MODELS).flatMap(([id, x]) => x.levels.length ? x.levels.map(l => ({ modelId: `${id}-${l}`, name: `${x.name} (${LEVEL_NAME[l]})` })) : [{ modelId: id, name: x.name }]), currentModelId: 'gem-fast-high' });
const configOptions = (s = {}) => AGY ? agyOptions(s) : opencodeOptions(s.mode);
const opened = (sessionId, s) => ({ ...(sessionId ? { sessionId } : {}), configOptions: configOptions(s), ...(AGY ? { models: agyModels() } : {}) });

const methods = {
  initialize: (p) => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true, image: true }, sessionCapabilities: { close: {}, list: {}, resume: {}, delete: {} } },
    authMethods: [], agentInfo: { name: 'FakeACP', version: '0.0.1' }, _client: p.clientCapabilities,
  }),
  'session/new': ({ cwd }) => {
    if (!cwd?.startsWith('/')) throw Object.assign(new Error('cwd must be absolute'), { code: -32602 });
    const sessionId = `ses_fake_${nextSession++}`;
    sessions.set(sessionId, { cwd, active: false, cancel: null, config: {} });
    return opened(sessionId, {});
  },
  'session/set_config_option': ({ sessionId, configId, value }) => {
    const s = sessions.get(sessionId);
    const c = s ? (s.config ||= {}) : {};
    const known = AGY ? { model: 'model', thought_level: 'level', mode: 'mode' } : { mode: 'mode' };
    if (!known[configId]) throw Object.assign(new Error(`unknown config option: ${configId}`), { code: -32602 });
    log(`config ${configId}=${value}`);
    // FAKE_ACP_REFUSE=<configId>: that option's set fails, as an agent's might.
    if (process.env.FAKE_ACP_REFUSE === configId) throw Object.assign(new Error(`cannot set ${configId}`), { code: -32603 });
    c[known[configId]] = value;
    if (configId === 'model') delete c.level;   // each model starts at its own level
    return { configOptions: configOptions(c) };
  },
  'session/resume': ({ sessionId, cwd }) => {
    // The real agent keeps closed sessions on disk; this one takes any id back.
    if (!sessions.has(sessionId)) sessions.set(sessionId, { cwd, active: false, cancel: null, config: {} });
    return opened(null, sessions.get(sessionId).config);
  },
  'session/close': ({ sessionId }) => { sessions.delete(sessionId); return {}; },
  'session/delete': ({ sessionId }) => { sessions.delete(sessionId); return {}; },
  'session/list': () => {
    const by = new Map();
    for (const t of stored()) by.set(t.sessionId, { sessionId: t.sessionId, cwd: t.cwd, title: by.get(t.sessionId)?.title || t.text, updatedAt: t.at });
    return { sessions: [...by.values()].reverse() };
  },
  'session/load': ({ sessionId, cwd }) => {
    const turns = stored().filter(t => t.sessionId === sessionId);
    if (!turns.length) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: -32602 });
    turns.forEach((t, i) => {
      update(sessionId, { sessionUpdate: 'user_message_chunk', messageId: `u${i}`, content: { type: 'text', text: t.text } });
      if (t.reply) update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `a${i}`, content: { type: 'text', text: t.reply } });
    });
    sessions.set(sessionId, { cwd, active: false, cancel: null, config: {} });
    return opened(null, {});
  },
  'session/prompt': (p) => prompt(p),
};

async function prompt({ sessionId, prompt: blocks }) {
  const s = sessions.get(sessionId);
  if (!s) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: -32602 });
  if (s.active) throw Object.assign(new Error(`Internal error: Session already has an active ACP prompt: ${sessionId}`), { code: -32603 });
  s.active = true;
  try {
    const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
    if (/crash/.test(text)) { process.stderr.write('fake-acp: crashed on purpose\n'); process.exit(3); }
    const msgId = `msg_${Date.now()}`;
    update(sessionId, { sessionUpdate: 'agent_thought_chunk', messageId: `${msgId}:reasoning:0`, content: { type: 'text', text: 'Thinking about it.' } });
    let stopReason = 'end_turn';
    let reply = `Fake reply to: ${text}`;

    // Antigravity names a session after its first prompt; opencode sends a placeholder.
    if (/name it/.test(text)) update(sessionId, { sessionUpdate: 'session_info_update', title: 'Named By Agent' });
    if (/placeholder/.test(text)) update(sessionId, { sessionUpdate: 'session_info_update', title: 'New session - 2026-12-12T23:00:00.000Z' });
    if (/deaf/.test(text)) {
      for (let i = 1; i <= 40 && sessions.has(sessionId); i++) { update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: `${i}\n` } }); await sleep(50); }
      reply = '';
    }
    if (/edit/.test(text)) {
      const toolCallId = 'call_edit_1', path = `${s.cwd}/app.js`;
      const oldText = 'one\ntwo\nthree\n', newText = 'one\nTWO\nthree\n';
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, name: 'edit', title: 'edit', kind: 'edit', status: 'pending', locations: [], rawInput: {} });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', kind: 'edit', locations: [{ path }], rawInput: { filePath: path, oldString: 'two', newString: 'TWO' },
        content: [{ type: 'diff', path, oldText, newText }] });
    }
    if (/\brun\b/.test(text)) {
      const toolCallId = 'call_bash_1';
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, name: 'bash', title: 'bash', kind: 'execute', status: 'pending', locations: [], rawInput: {} });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', kind: 'execute', rawInput: { command: 'git commit -m "fake"', description: 'Commit the change' },
        content: [{ type: 'content', content: { type: 'text', text: '[main abc1234] fake\n 1 file changed' } }] });
    }
    if (/retry/.test(text)) {
      const cancelled = new Promise(r => { s.cancel = r; });
      const error = { type: 'provider.internal', message: 'image input is not supported - hint: if this is unexpected, you may need to provide the mmproj', status: 500 };
      for (let attempt = 1; attempt <= 20; attempt++) {
        update(sessionId, { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { attempt, nextRetryAt: new Date(Date.now() + 40).toISOString(), error } } });
        if (await Promise.race([cancelled.then(() => true), sleep(40).then(() => false)])) break;
        update(sessionId, { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': null } });
      }
      stopReason = 'cancelled'; reply = '';
    }
    if (/slow/.test(text)) {
      const cancelled = new Promise(r => { s.cancel = r; });
      for (let i = 1; i <= 300; i++) {
        if (await Promise.race([cancelled.then(() => true), sleep(50).then(() => false)])) { stopReason = 'cancelled'; break; }
        update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: `${i}\n` } });
      }
      reply = '';
    }
    if (/tool/.test(text)) {
      const toolCallId = 'call_read_1', path = `${s.cwd}/README.md`;
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId, name: 'read', title: 'read', kind: 'read', status: 'pending', locations: [], rawInput: {} });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', kind: 'read', title: 'read', locations: [{ path }], rawInput: { filePath: path } });
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', locations: [{ path }], content: [{ type: 'content', content: { type: 'text', text: '# Fake readme' } }] });
    }
    if (/permission/.test(text)) {
      const toolCallId = 'call_write_1', path = `${s.cwd}/hello.txt`;
      const toolCall = { toolCallId, name: 'write', title: path, kind: 'edit', status: 'pending', locations: [{ path }], rawInput: { path, content: 'hi' }, content: [{ type: 'diff', path, oldText: null, newText: 'hi' }] };
      update(sessionId, { sessionUpdate: 'tool_call', ...toolCall, title: 'write', locations: [], rawInput: {} });
      const r = await ask('session/request_permission', { sessionId, toolCall, options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ] });
      const allowed = r.result?.outcome?.outcome === 'selected' && r.result.outcome.optionId !== 'reject';
      if (allowed) update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', locations: [{ path }], content: [{ type: 'content', content: { type: 'text', text: 'Created file successfully: hello.txt' } }] });
      else {
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', kind: 'edit', locations: [{ path }], content: [{ type: 'content', content: { type: 'text', text: 'The user declined this tool call' } }] });
        stopReason = 'cancelled'; reply = '';
      }
    }
    if (/\bfs\b/.test(text)) {
      const r = await ask('fs/read_text_file', { sessionId, path: `${s.cwd}/README.md` });
      reply = `fs reply: ${r.error ? `error ${r.error.code}` : 'ok'}`;
    }

    if (reply) {
      // Two chunks of one message, the way a model streams.
      update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: reply.slice(0, 5) } });
      update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: msgId, content: { type: 'text', text: reply.slice(5) } });
    }
    if (STORE) fs.writeFileSync(STORE, JSON.stringify([...stored(), { sessionId, cwd: s.cwd, text, reply, at: new Date().toISOString() }]));
    update(sessionId, { sessionUpdate: 'usage_update', used: 8307, size: 65536, cost: { amount: 0, currency: 'USD' } });
    // Antigravity reports the turn's tokens on usage_update, not in the prompt response.
    if (AGY) {
      update(sessionId, { sessionUpdate: 'usage_update', used: 14843, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 14841, outputTokens: 2, cachedReadTokens: 0, thoughtTokens: 5, totalTokens: 14848 } } } });
      return { stopReason };
    }
    return { stopReason, usage: { inputTokens: 1919, outputTokens: 18, totalTokens: 8307 }, _meta: {} };
  } finally {
    s.active = false; s.cancel = null;
  }
}

async function onRequest({ id, method, params }) {
  const fn = methods[method];
  if (!fn) return out({ jsonrpc: '2.0', id, error: { code: -32601, message: `"Method not found": ${method}`, data: { method } } });
  try { out({ jsonrpc: '2.0', id, result: await fn(params || {}) }); }
  catch (e) { out({ jsonrpc: '2.0', id, error: { code: e.code ?? -32603, message: e.message } }); }
}

let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    log(msg.method || (msg.error ? 'error' : 'result'));
    if (msg.method && msg.id !== undefined) onRequest(msg);
    else if (msg.method === 'session/cancel') sessions.get(msg.params.sessionId)?.cancel?.();
    else if (msg.id !== undefined) waiting.get(msg.id)?.(msg);
  }
});
process.stdin.on('end', () => {
  log('eof');
  if (process.env.FAKE_ACP_STUBBORN) setInterval(() => {}, 1000);
  else process.exit(0);
});
