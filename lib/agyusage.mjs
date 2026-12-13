// lib/agyusage.mjs — Google AI Pro quota as Antigravity reports it. `agy usage`
// reads it without a model call and prints one tab-separated line per window:
//
//   Gemini Models	Weekly Limit Remaining	93%	2026-12-19T23:08:07Z
//   Gemini Models	Five Hour Limit Remaining	100%	2026-12-13T20:48:00Z
//   Claude and GPT models	Weekly Limit Remaining	100%
//
// (a window with nothing used has no reset time). Read after an Antigravity
// turn ends and when the pilot asks, never on a timer.
import { execFile } from 'node:child_process';
import os from 'node:os';

const KEY = [[/five.?hour/i, 'five_hour'], [/week/i, 'seven_day']];
const ORDER = ['five_hour', 'seven_day'];

/**
 * The report → { groups: [{ name, windows: [{ key, label, utilization, resetsAt }] }] },
 * or null when no line reads as a window. utilization is the part used (0..1), as in lib/usage.mjs.
 */
export function parseAgyUsage(text) {
  const groups = new Map();
  for (const line of String(text || '').split('\n')) {
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 3) continue;
    const [name, what, left, reset] = cols;
    const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(left);
    if (!name || !m) continue;
    const key = KEY.find(([re]) => re.test(what))?.[1] || what.toLowerCase().replace(/\W+/g, '_');
    const at = Date.parse(reset || '');
    if (!groups.has(name)) groups.set(name, { name, windows: [] });
    groups.get(name).windows.push({ key, label: what.replace(/\s*Limit Remaining$/i, ''), utilization: Math.max(0, Math.min(1, 1 - Number(m[1]) / 100)), resetsAt: Number.isFinite(at) ? at : null });
  }
  if (!groups.size) return null;
  const rank = (k) => ORDER.indexOf(k) + 1 || 99;
  for (const g of groups.values()) g.windows.sort((a, b) => rank(a.key) - rank(b.key));
  return { groups: [...groups.values()] };
}

/** Run `<bin> usage`; resolves to its text. */
export function readAgyUsage(bin, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, ['usage'], { cwd: os.tmpdir(), timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(err.code === 'ENOENT' ? `${bin} not found` : `${bin} usage: ${(stderr || err.message).trim().slice(0, 300)}`));
      resolve(String(stdout));
    });
  });
}
