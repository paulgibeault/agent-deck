// lib/harness/acp.mjs — the ACP driver: deck sessions run by any Agent Client
// Protocol agent (opencode first), over one `<bin> acp` process for all of
// them. The connection starts with the first session and closes, gracefully,
// when the last one stops.
//
// Same session handle as lib/harness/claude.mjs (start() → session emitting
// init, result, permission, permission-cancel, exit), plus 'events'
// {events, meta}: ACP sessions have no transcript file, so their normalized
// events (lib/acp-events.mjs) travel with the handle.
//
// Modes: 'default' asks in the deck for every edit and command (opencode's
// global config sets them to "ask"), 'auto' answers allow on the deck's
// behalf, 'plan' switches the agent to its read-only plan mode.
//
// Models and thinking levels come from the agent (session/new's config
// options), never a list here: the driver keeps the last ones it was told in
// `choices` (and in `cacheFile`, across restarts), and probeChoices() asks
// for them with a session that never gets a prompt (no model call), then
// closes and, where the agent can, deletes it: opencode keeps empty ones.
// A launch's model and level go out as session/set_config_option.
import fs from 'node:fs';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { AcpConnection } from '../acp.mjs';
import { AcpEvents, configValues, choicesOf } from '../acp-events.mjs';

const MODE_LABELS = { default: 'Ask me in the deck', auto: 'Allow everything', plan: 'Plan only, no changes' };
const DECISION_KIND = { allow: 'allow_once', always: 'allow_always', deny: 'reject_once' };
const MAX_RETRIES = 4;

/**
 * opencode retries a failed model call with backoff, for as long as the turn
 * lasts, even an error that can only repeat (a model sent an image it cannot
 * read fails the same way every time). The deck ends the turn on one of those,
 * or after MAX_RETRIES of anything.
 */
export function hopelessRetry(ev) {
  const s = ev.status;
  if (s >= 400 && s < 500 && ![408, 409, 429].includes(s)) return true;
  if (/not supported|unsupported|mmproj/i.test(ev.text || '')) return true;
  return (ev.retry ?? 0) >= MAX_RETRIES;
}

function readChoices(file) {
  try { const c = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(c?.models) && c.models.length ? c : null; } catch { return null; }
}

/** Emits 'choices' when the models or levels the agent offers change. */
export class AcpDriver extends EventEmitter {
  /**
   * `actor` names the agent in the UI ("OPENCODE is working"); `resumeCommand` reopens a session in a terminal, `{id}` for its id;
   * `cacheFile` keeps the models it offers across restarts.
   */
  constructor({ bin = 'opencode', args = ['acp'], label = bin, actor, resumeCommand = null, env = process.env, clientInfo, cacheFile = null } = {}) {
    super();
    this.bin = bin; this.args = args; this.label = label; this.env = env; this.clientInfo = clientInfo;
    this.type = 'acp';
    this.actor = actor || String(label).split(/[\s·]+/)[0] || 'agent';
    this.resumeCommand = resumeCommand;
    this.cacheFile = cacheFile;
    this.choices = cacheFile ? readChoices(cacheFile) : null;
    this.probing = null;
    this.caps = { modes: Object.keys(MODE_LABELS), modeLabels: MODE_LABELS, models: !!this.choices, resume: true, events: 'stream' };
    this.conn = null;
    this.ready = null;          // initialize() of the current connection
    this.closing = null;        // conn.close() once the last session went
    this.sessions = new Set();  // live handles on this connection
  }

  _connect() {
    if (this.conn?.alive) return this.conn;
    const conn = new AcpConnection({ bin: this.bin, args: this.args, env: this.env, cwd: os.homedir(), clientInfo: this.clientInfo });
    this.conn = conn;
    this.ready = conn.initialize();
    this.ready.catch(() => { /* each session reports it */ });
    conn.onRequest('session/request_permission', (params) => {
      const s = [...this.sessions].find(x => x.sessionId === params?.sessionId);
      return s ? s._permission(params) : { outcome: { outcome: 'cancelled' } };
    });
    conn.on('update', ({ sessionId, update }) => { for (const s of this.sessions) if (s.sessionId === sessionId) s._update(update); });
    conn.on('exit', (info) => {
      if (this.conn === conn) this.conn = null;
      for (const s of [...this.sessions]) if (s.conn === conn) s._exit(info.code ?? 1, info.signal, info.stderr);
    });
    return conn;
  }

  /**
   * Start (or, with `resume`, reopen) one session. Resolves through the handle's
   * 'init'. `replay` reopens it with its history streamed back as events, for a
   * deck that has none of them (it restarted since).
   */
  start({ cwd, model, effort, permissionMode = 'default', resume, replay = false }) {
    const conn = this._connect();
    const s = new AcpSession(this, conn, { cwd, model, effort, permissionMode, resume, replay });
    this.sessions.add(s);
    return s;
  }

  /** The agent's sessions, every folder: [{ sessionId, cwd, title, updatedAt }]. */
  async list() {
    const temp = !this.conn?.alive;
    const conn = this._connect();
    try {
      await this.ready;
      if (!conn.agent?.agentCapabilities?.sessionCapabilities?.list) return [];
      const out = [];
      let cursor = null;
      do {
        const r = await conn.request('session/list', cursor ? { cursor } : {});
        out.push(...(r?.sessions || []));
        cursor = r?.sessions?.length ? r.nextCursor : null;
      } while (cursor && out.length < 1000);
      return out;
    } finally {
      // Opened just to ask: close it again unless a session started meanwhile.
      if (temp && !this.sessions.size && this.conn === conn) { this.conn = null; this.closing = conn.close().catch(() => {}); }
    }
  }

  /**
   * Note what a session/new (`fresh`) or a later reply reports. The defaults
   * (model, effort) are a fresh session's only: a resumed one or a set reply
   * shows the pilot's pick. A model's levels, once known, are kept.
   */
  _learn(r, fresh = false) {
    const c = choicesOf(r?.configOptions, r?.models);
    if (!c) return;
    const old = this.choices;
    const next = { models: c.models, model: fresh || !old ? c.model : old.model, effort: fresh || !old ? c.effort : old.effort,
      efforts: { ...old?.efforts, ...c.efforts } };
    if (JSON.stringify(next) === JSON.stringify(old)) return;
    this.choices = next;
    this.caps.models = true;
    if (this.cacheFile) {
      try { fs.writeFileSync(this.cacheFile, JSON.stringify(next), { mode: 0o600 }); }
      catch (e) { console.error(`agent-deck: cannot keep ${this.label}'s models: ${e.message}`); }
    }
    this.emit('choices', next);
  }

  /**
   * The models and levels the agent offers. Known ones come back at once;
   * otherwise a session is opened to read them, with no prompt (no model
   * call), then closed and deleted where the agent offers that (opencode
   * lists an empty session; Antigravity drops it on close).
   */
  probeChoices() {
    if (this.choices) return Promise.resolve(this.choices);
    return (this.probing ||= this._probe().finally(() => { this.probing = null; }));
  }

  async _probe() {
    const temp = !this.conn?.alive;
    const conn = this._connect();
    try {
      await this.ready;
      const r = await conn.request('session/new', { cwd: os.tmpdir(), mcpServers: [] });
      this._learn(r, true);
      const can = conn.agent?.agentCapabilities?.sessionCapabilities || {};
      if (r?.sessionId && can.close) await conn.request('session/close', { sessionId: r.sessionId }).catch(() => {});
      if (r?.sessionId && can.delete) await conn.request('session/delete', { sessionId: r.sessionId }).catch(() => {});
      return this.choices;
    } finally {
      if (temp && !this.sessions.size && this.conn === conn) { this.conn = null; this.closing = conn.close().catch(() => {}); }
    }
  }

  _gone(s) {
    this.sessions.delete(s);
    if (!this.sessions.size && this.conn === s.conn) { this.conn = null; this.closing = s.conn.close().catch(() => {}); }
  }

  /** Close every session and the connection; resolves when the agent has exited. */
  async close() {
    await Promise.allSettled([...this.sessions].map(s => s.stop()));
    if (this.conn) await this.conn.close();
    await this.closing;
  }
}

class AcpSession extends EventEmitter {
  constructor(driver, conn, { cwd, model, effort, permissionMode, resume, replay }) {
    super();
    this.driver = driver; this.conn = conn;
    this.pid = conn.child?.pid ?? null;
    this.cwd = cwd; this.permissionMode = permissionMode;
    this.sessionId = resume || null;
    // A reopened session gets a fresh mapper; its ids must not land on the earlier ones'.
    this.map = new AcpEvents(resume ? `${Date.now().toString(36)}.` : '');
    this.replaying = false;     // session/load is streaming history back
    this.pending = new Map();   // requestId -> { params, resolve }
    this.exited = false;
    this.prompting = false;
    this.gaveUp = null;         // the error this turn's retries were stopped on
    this.n = 0;
    this.ready = this._open({ model, effort, resume, replay });
    this.ready.catch((e) => this._exit(1, null, e.message));
  }

  async _open({ model, effort, resume, replay }) {
    await this.driver.ready;
    const params = { cwd: this.cwd, mcpServers: [] };
    // session/load streams the history back before it returns; session/resume only reopens.
    const load = resume && replay && this.conn.agent?.agentCapabilities?.loadSession;
    this.replaying = !!load;
    let r;
    try {
      r = resume
        ? await this.conn.request(load ? 'session/load' : 'session/resume', { sessionId: resume, ...params })
        : await this.conn.request('session/new', params);
    } finally { this.replaying = false; }
    if (!resume) this.sessionId = r.sessionId;
    this.driver._learn(r, !resume);
    let options = r?.configOptions || [];
    // A pick the agent refuses is skipped: the session still opens, on what the agent chose.
    const set = async (configId, value) => {
      let x;
      try { x = await this.conn.request('session/set_config_option', { sessionId: this.sessionId, configId, value }); }
      catch (e) { if (!this.conn.alive) throw e; return; }
      options = x?.configOptions || options;
      this.driver._learn(x);
    };
    // The agent's own modes: opencode builds unless planning, Antigravity's ordinary one is "default".
    const modeOpt = options.find(o => o.category === 'mode' || o.id === 'mode');
    const has = (o, v) => o?.options?.some(x => x.value === v);
    const wantMode = this.permissionMode === 'plan' ? 'plan' : ['build', 'default'].find(v => has(modeOpt, v));
    if (wantMode && modeOpt?.currentValue !== wantMode && has(modeOpt, wantMode)) await set(modeOpt.id, wantMode);
    const modelOpt = options.find(o => o.category === 'model');
    if (model && modelOpt?.currentValue !== model && has(modelOpt, model)) await set(modelOpt.id, model);
    // After the model: each model has its own levels (and some have none).
    const levelOpt = options.find(o => o.category === 'thought_level');
    if (effort && levelOpt?.currentValue !== effort && has(levelOpt, effort)) await set(levelOpt.id, effort);
    const values = configValues(options);
    // init first: it gives the deck the session's real id, which the events then travel under.
    this.emit('init', { sessionId: this.sessionId, model: values.model || null, permissionMode: this.permissionMode });
    this.emit('events', { events: [], meta: values });
  }

  /** Send a prompt. Prompts sent before the session is open wait for it. */
  send(text, attachments) {
    if (this.exited) return false;
    this.ready.then(() => this._prompt(text, attachments), () => {});
    return true;
  }

  async _prompt(text, attachments = []) {
    if (this.exited) return;
    const blocks = [];
    for (const a of attachments) {
      if (a.kind === 'image') blocks.push({ type: 'image', mimeType: a.mediaType, data: a.data });
      else if (a.kind === 'pdf') blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: a.mediaType, blob: a.data } });
      else blocks.push({ type: 'text', text: `Attached file ${a.name}:\n\n${Buffer.from(a.data, 'base64').toString('utf8')}` });
    }
    if (text?.trim()) blocks.push({ type: 'text', text });
    // Described the way lib/transcript.mjs promptParts() describes them; the files themselves are not kept.
    this.emit('events', { events: [this.map.prompt(text, attachments.map((a, index) => ({ kind: a.kind, index, name: a.name, mediaType: a.mediaType, bytes: a.data.length })))] });
    const started = Date.now();
    this.prompting = true;
    this.gaveUp = null;
    let r, error = null;
    try { r = await this.conn.request('session/prompt', { sessionId: this.sessionId, prompt: blocks }); }
    catch (e) { error = e; }
    finally { this.prompting = false; }
    if (this.exited) return;
    this._cancelPermissions();
    const failed = error ? String(error.message) : this.gaveUp?.text;
    if (!error) this.emit('events', { events: [this.map.turnEnd(this.gaveUp ? { ...r, stopReason: 'failed' } : r)] });
    this.emit('result', { subtype: failed ? 'error' : r?.stopReason === 'end_turn' ? 'success' : r?.stopReason || null, isError: !!failed,
      durationMs: Date.now() - started, costUsd: null, stopReason: r?.stopReason ?? null, at: Date.now(),
      error: failed ? failed.slice(0, 500) : null });
  }

  /** Ask the agent to end the turn; pending permission prompts are cancelled with it. */
  interrupt() {
    if (this.exited || !this.sessionId) return;
    this._cancelPermissions();
    this.conn.notify('session/cancel', { sessionId: this.sessionId });
  }

  _permission(params) {
    const tc = params.toolCall || {};
    const pick = (kind) => ({ outcome: { outcome: 'selected', optionId: (params.options || []).find(o => o.kind === kind)?.optionId } });
    if (this.permissionMode === 'auto') return pick('allow_once');
    const requestId = `acp-${++this.n}`;
    return new Promise((resolve) => {
      this.pending.set(requestId, { params, resolve, pick });
      const diff = (tc.content || []).find(c => c?.type === 'diff');
      this.emit('permission', {
        requestId, toolName: tc.name || tc.kind || 'tool', displayName: tc.title || tc.name || tc.kind, kind: tc.kind || null,
        input: tc.rawInput ?? {}, rawInput: tc.rawInput ?? {}, description: null, toolUseId: tc.toolCallId || null,
        suggestions: [], blockedPath: null, reason: null, at: Date.now(),
        diff: diff ? { path: diff.path, oldText: diff.oldText ?? null, newText: diff.newText ?? '' } : undefined,
      });
    });
  }

  /** Answer a 'permission' this session emitted. decision: allow | always | deny. */
  answer(p, decision) {
    const w = this.pending.get(p.requestId);
    if (!w) return;
    this.pending.delete(p.requestId);
    w.resolve(w.pick(DECISION_KIND[decision] || 'reject_once'));
  }

  _cancelPermissions() {
    for (const [requestId, w] of this.pending) { w.resolve({ outcome: { outcome: 'cancelled' } }); this.emit('permission-cancel', requestId); }
    this.pending.clear();
  }

  _update(u) {
    let { events, meta } = this.map.update(u);
    // History, not news: no working-tree snapshots for it (server.mjs).
    if (this.replaying) for (const e of events) e.replayed = true;
    const retry = events.find(e => e.subtype === 'api_error');
    // Retries that race the cancel would wipe the note.
    if (retry && this.gaveUp) events = events.filter(e => e !== retry);
    else if (retry && this.prompting && hopelessRetry(retry)) {
      // Stopping is all the deck can do: a cancelled turn keeps its prompt, image included.
      const note = /image/i.test(retry.text) ? 'stopped; the image stays in this session, so later prompts here fail the same way. Start a new session to go on'
        : `stopped after ${retry.retry} attempt${retry.retry === 1 ? '' : 's'}`;
      events[events.indexOf(retry)] = this.gaveUp = this.map.gaveUp(note);
      // The manager stops it as the pilot's Stop would: queued prompts are held, not sent into the same failure.
      if (!this.emit('give-up')) this.interrupt();
    }
    if (events.length || meta) this.emit('events', { events, meta });
  }

  /** The process is shared, so a signal means: interrupt (SIGINT) or stop this session. */
  signal(sig) { if (sig === 'SIGINT') this.interrupt(); else this.stop(); }

  /** Close the session (the agent keeps it on disk for a later resume). */
  stop() { return (this.stopping ||= this._stop()); }

  async _stop() {
    if (this.exited) return;
    this._cancelPermissions();
    if (this.prompting) this.conn.notify('session/cancel', { sessionId: this.sessionId });
    if (this.sessionId && this.conn.agent?.agentCapabilities?.sessionCapabilities?.close) {
      await this.conn.request('session/close', { sessionId: this.sessionId }).catch(() => {});
    }
    this._exit(0, null, '');
  }

  _exit(code, signal, stderr) {
    if (this.exited) return;
    this.exited = true;
    this._cancelPermissions();
    this.driver._gone(this);
    this.emit('exit', { code, signal, stderr: stderr || '' });
  }
}
