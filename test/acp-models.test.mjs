// Models and thinking levels an ACP agent offers (lib/acp-events.mjs choicesOf,
// lib/harness/acp.mjs): learned from session/new, kept per harness, applied
// with session/set_config_option; and Google's quota from `agy usage`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { choicesOf } from '../lib/acp-events.mjs';
import { AcpDriver } from '../lib/harness/acp.mjs';
import { AgentManager } from '../lib/agent.mjs';
import { parseAgyUsage } from '../lib/agyusage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(__dirname, 'fixtures', 'fake-acp.mjs');
const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-models-proj-')));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function until(agents, id, pred, ms = 5000) {
  return new Promise((resolve, reject) => {
    const check = () => { const st = agents.publicState(id()); if (st && pred(st)) { agents.off('change', check); clearTimeout(t); resolve(st); } };
    const t = setTimeout(() => { agents.off('change', check); reject(new Error(`timed out; state: ${JSON.stringify(agents.publicState(id()))}`)); }, ms);
    agents.on('change', check);
    check();
  });
}

function rig(t, { flavor = 'antigravity', cacheFile = null, env: extra = {} } = {}) {
  const log = path.join(tmp('deck-models-log-'), 'methods.log');
  const env = { ...process.env, FAKE_ACP_LOG: log, ...(flavor ? { FAKE_ACP_FLAVOR: flavor } : {}), ...extra };
  const acp = new AcpDriver({ bin: process.execPath, args: [FAKE], label: 'fake agy', env, cacheFile });
  const agents = new AgentManager({ drivers: { agy: acp }, defaultHarness: 'agy' });
  const metas = new Map();
  agents.on('stream', ({ id, meta }) => { if (meta) metas.set(id, { ...metas.get(id), ...meta }); });
  t.after(() => agents.shutdown());
  const methods = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n'); } catch { return []; } };
  return { acp, agents, metas, methods, configs: () => methods().filter(l => l.startsWith('config ')) };
}

const AGY_OPTIONS = [
  { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }, { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' }] },
  { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
  { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
];
const AGY_AVAILABLE = { availableModels: ['gemini-4-neon-low', 'gemini-4-neon-high', 'gemini-4-neon-xhigh', 'gemini-4-carbon-low', 'gemini-4-carbon-high', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon'].map(modelId => ({ modelId })) };

test('choicesOf: models from the config options, each model\'s levels from the current one and the model-level pairs', () => {
  const c = choicesOf(AGY_OPTIONS, AGY_AVAILABLE);
  assert.deepEqual(c.models.map(m => m.value), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon']);
  assert.equal(c.model, 'gemini-4-neon');
  assert.equal(c.effort, 'high');
  assert.deepEqual(c.efforts['gemini-4-neon'].map(l => l.value), ['low', 'high', 'xhigh']);
  assert.deepEqual(c.efforts['gemini-4-carbon'].map(l => l.value), ['low', 'high'], 'carbon has no Extra');
  assert.deepEqual(c.efforts['gemini-pro-orchestrator'], [], '"-neon" after a model id is another model, not a level');
  assert.deepEqual(c.efforts['gemini-pro-orchestrator-neon'], []);
  assert.equal(c.efforts['gemini-4-neon'][2].name, 'Extra');
});

test('choicesOf: opencode reports one model and no levels; no model option is no choices', () => {
  const c = choicesOf([{ id: 'model', category: 'model', currentValue: 'x/y', options: [{ value: 'x/y', name: 'Y' }] }]);
  assert.deepEqual(c, { models: [{ value: 'x/y', name: 'Y' }], model: 'x/y', efforts: { 'x/y': [] }, effort: null });
  assert.equal(choicesOf([{ id: 'mode', category: 'mode', currentValue: 'build' }]), null);
  assert.equal(choicesOf(undefined), null);
});

test('ACP driver: a launch learns the models, keeps them in the cache file, and caps.models turns on', async (t) => {
  const cacheFile = path.join(tmp('deck-models-cache-'), 'models-agy.json');
  const { acp, agents } = rig(t, { cacheFile });
  assert.equal(acp.caps.models, false);
  assert.equal(agents.harnessList()[0].models, false);
  let told = 0; acp.on('choices', () => told++);
  const st = await agents.launch({ cwd, prompt: 'hello' });
  await until(agents, () => st.id, x => x.status === 'idle');
  assert.equal(acp.caps.models, true);
  assert.deepEqual(acp.choices.models.map(m => m.value), ['gem-fast', 'gem-orch']);
  assert.deepEqual(acp.choices.efforts, { 'gem-fast': [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }], 'gem-orch': [] });
  assert.equal(told, 1, 'told once; the same report again is no news');
  const h = agents.harnessList()[0];
  assert.equal(h.models, true);
  assert.equal(h.choices.model, 'gem-fast');
  assert.deepEqual(JSON.parse(fs.readFileSync(cacheFile, 'utf8')), acp.choices);
  // A restarted deck has them before any session.
  const again = new AcpDriver({ bin: process.execPath, args: [FAKE], cacheFile });
  assert.equal(again.caps.models, true);
  assert.deepEqual(again.choices, acp.choices);
});

test('ACP driver: model and thinking level go out as set_config_option, the level after the model', async (t) => {
  const { agents, metas, configs } = rig(t);
  const a = await agents.launch({ cwd, prompt: 'one', effort: 'low' });
  await until(agents, () => a.id, x => x.status === 'idle');
  assert.deepEqual(configs(), ['config thought_level=low'], 'the default model is not set again; Antigravity\'s "default" mode is left alone');
  assert.equal(metas.get(a.id).effort, 'low');

  const b = await agents.launch({ cwd, prompt: 'two', model: 'gem-orch', effort: 'low' });
  await until(agents, () => b.id, x => x.status === 'idle');
  assert.deepEqual(configs().slice(1), ['config model=gem-orch'], 'a model without levels gets none');
  assert.equal(b.model, 'gem-orch');
  assert.equal(metas.get(b.id).effort, undefined);

  const c = await agents.launch({ cwd, prompt: 'three', model: 'gem-fast', effort: 'max', permissionMode: 'plan' });
  await until(agents, () => c.id, x => x.status === 'idle');
  assert.deepEqual(configs().slice(2), ['config mode=plan'], 'a level the model does not have is skipped');
});

test('ACP driver: the defaults come from a fresh session, not from what the pilot picked', async (t) => {
  const { acp, agents } = rig(t);
  const a = await agents.launch({ cwd, prompt: 'one', model: 'gem-orch' });
  await until(agents, () => a.id, x => x.status === 'idle');
  assert.equal(acp.choices.model, 'gem-fast');
  assert.equal(acp.choices.effort, 'high');
});

test('ACP driver: a woken session takes the pick it is sent with', async (t) => {
  const { agents, configs } = rig(t);
  let id = (await agents.launch({ cwd, prompt: 'hello' })).id;
  await until(agents, () => id, x => x.status === 'idle');
  agents.stop(id);
  await until(agents, () => id, x => x.status === 'exited');
  agents.wakeable = () => ({ cwd });
  await agents.send(id, 'again', [], { model: 'gem-fast', effort: 'low' });
  await until(agents, () => id, x => x.alive && x.status === 'idle');
  assert.deepEqual(configs(), ['config thought_level=low']);
});

test('ACP driver: probeChoices asks with an empty session and closes it, once', async (t) => {
  const { acp, methods } = rig(t);
  const [a, b] = await Promise.all([acp.probeChoices(), acp.probeChoices()]);
  assert.equal(a, b);
  assert.deepEqual(a.models.map(m => m.value), ['gem-fast', 'gem-orch']);
  const log = methods();
  assert.equal(log.filter(m => m === 'session/new').length, 1);
  assert.ok(log.includes('session/close'));
  assert.ok(log.includes('session/delete'), 'deleted too, where the agent can: opencode lists empty sessions');
  assert.ok(!log.includes('session/prompt'), 'no prompt, so no model call');
  assert.equal(acp.conn, null, 'the connection opened to ask is closed again');
  await acp.closing;
  assert.equal(await acp.probeChoices(), a, 'known: no second ask');
  assert.equal(methods().filter(m => m === 'session/new').length, 1);
});

test('ACP driver: opencode keeps working and reports its one model', async (t) => {
  const { acp, agents, metas, configs } = rig(t, { flavor: null });
  const a = await agents.launch({ cwd, prompt: 'hello', model: 'other/model', effort: 'high' });
  await until(agents, () => a.id, x => x.status === 'idle');
  assert.deepEqual(configs(), [], 'nothing it does not offer is set');
  assert.equal(metas.get(a.id).mode, 'build');
  assert.deepEqual(acp.choices, { models: [{ value: 'fake/model', name: 'Fake model' }], model: 'fake/model', efforts: { 'fake/model': [] }, effort: null });
});

test('agy usage: each window\'s part used and reset; an unused window has no reset', () => {
  const r = parseAgyUsage([
    'Gemini Models\tWeekly Limit Remaining\t93%\t2026-12-19T23:08:07Z',
    'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-12-13T20:48:00Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
    'Claude and GPT models\tFive Hour Limit Remaining\t40%',
    'something else',
  ].join('\n'));
  assert.deepEqual(r.groups.map(g => g.name), ['Gemini Models', 'Claude and GPT models']);
  const [five, week] = r.groups[0].windows;
  assert.equal(five.key, 'five_hour');
  assert.equal(five.utilization, 0);
  assert.equal(five.resetsAt, Date.parse('2026-12-13T20:48:00Z'));
  assert.equal(week.key, 'seven_day');
  assert.ok(Math.abs(week.utilization - 0.07) < 1e-9);
  assert.equal(week.label, 'Weekly');
  assert.equal(r.groups[1].windows[0].key, 'five_hour', 'five-hour first');
  assert.ok(Math.abs(r.groups[1].windows[0].utilization - 0.6) < 1e-9);
  assert.equal(r.groups[1].windows[1].resetsAt, null);
  assert.equal(parseAgyUsage('Error: not signed in'), null);
});

test('ACP session: after a deck restart a woken session goes back to the model and level it ran with', async (t) => {
  const store = path.join(tmp('deck-models-store-'), 'agents.json');
  const first = rig(t);
  first.agents.store = store;
  const id = (await first.agents.launch({ cwd, prompt: 'hello', model: 'gem-orch' })).id;
  await until(first.agents, () => id, x => x.status === 'idle');
  await first.agents.shutdown();
  first.agents.flush();   // as server.mjs does on exit
  assert.deepEqual(JSON.parse(fs.readFileSync(store, 'utf8')).picks[id], { model: 'gem-orch', effort: null });

  // A new agent process reopens it on its default model; the deck sets it back.
  const log = path.join(tmp('deck-models-log-'), 'methods.log');
  const acp = new AcpDriver({ bin: process.execPath, args: [FAKE], env: { ...process.env, FAKE_ACP_LOG: log, FAKE_ACP_FLAVOR: 'antigravity' } });
  const agents = new AgentManager({ drivers: { agy: acp }, defaultHarness: 'agy', store, wakeable: () => ({ cwd }) });
  t.after(() => agents.shutdown());
  await agents.send(id, 'again');
  const st = await until(agents, () => id, x => x.alive && x.status === 'idle');
  assert.equal(st.model, 'gem-orch');
  assert.ok(fs.readFileSync(log, 'utf8').includes('config model=gem-orch'));

  // A pick sent with the wake wins over it.
  agents.stop(id);
  await until(agents, () => id, x => x.status === 'exited');
  await agents.send(id, 'once more', [], { model: 'gem-fast', effort: 'low' });
  assert.equal((await until(agents, () => id, x => x.alive && x.status === 'idle')).model, 'gem-fast');
  assert.deepEqual(agents.picks.get(id), { model: 'gem-fast', effort: 'low' });
});

test('acp-events: Antigravity\'s turnUsage is the turn\'s tokens when the prompt response has none', async () => {
  const { AcpEvents } = await import('../lib/acp-events.mjs');
  const m = new AcpEvents();
  m.prompt('hi');
  m.update({ sessionUpdate: 'usage_update', used: 10, size: 100, _meta: { antigravity: { turnUsage: { inputTokens: 9, outputTokens: 2, cachedReadTokens: 4, thoughtTokens: 3 } } } });
  assert.deepEqual(m.turnEnd({ stopReason: 'end_turn' }).usage, { input_tokens: 9, output_tokens: 5, cache_read_input_tokens: 4 });
  assert.equal(m.turnEnd({ stopReason: 'end_turn' }).usage, undefined, 'used once');
});

test('ACP driver: a level the agent refuses is skipped; the session still opens', async (t) => {
  const { agents, metas, configs } = rig(t, { env: { FAKE_ACP_REFUSE: 'thought_level' } });
  const a = await agents.launch({ cwd, prompt: 'hello', effort: 'low' });
  const st = await until(agents, () => a.id, x => x.status === 'idle');
  assert.equal(st.lastResult.subtype, 'success');
  assert.deepEqual(configs(), ['config thought_level=low']);
  assert.equal(metas.get(a.id).effort, 'high', 'on the level the agent kept');
});
