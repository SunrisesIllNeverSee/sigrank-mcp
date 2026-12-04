#!/usr/bin/env node
// Tokenpull Integrity, phase 1: checks 1 (record integrity), 2 (source agreement), 4 (cache pumping), 6 (double counting).
// Read-only. Reads Claude Code transcripts and Tokenpull's stored OTel rows; writes one JSON report per window.
// Reports carry counts, scores and flags with a file ordinal and a 1-based line number. Never prompt text, paths, session ids or user ids.
// A flag means "worth a look", not "cheating". See ../DESIGN.md.
//
//   node integrity.mjs run   [--roots a:b] [--data DIR] [--out DIR] [--now ISO] [--max-flags N]
//   node integrity.mjs where <ordinal> [--roots a:b]      prints the local path for a file ordinal (on this machine only; never written to a report)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const TOOL = 'tokenpull-integrity';
export const VERSION = '0.1.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DAY = 864e5, HOUR = 36e5, GRACE_MS = 10 * 60e3;
export const WINDOWS = { '7d': 7, '30d': 30, '90d': 90, all: 0 };

// ---- thresholds (phase 1 defaults; every one is reported in the output so a run can be reproduced) ----
export const T = {
  backwardsMs: 60e3,          // check 1: a record more than this earlier than the latest record before it in the same file
  maxContext: 1_000_000,      // check 1: input + cache_read + cache_creation above this is impossible for any current model
  maxOutput: 128_000,         // check 1: output above this is impossible
  driftAbs: 100, driftRel: 0.01, // check 2: a matched request whose token fields differ by more than both of these
  robustZ: 3.5,
  madFloor: 0.05,             // check 4: minimum spread (log10 units) for the robust z               // check 4: robust z (median/MAD of log values) for sessions and days far outside the operator's own range
  minSessionReqs: 20,         // check 4: sessions with fewer requests are not scored
  resendRun: 5,               // check 4: this many consecutive requests in one session with identical context and output <= resendMaxOut
  resendMaxOut: 50,
};

// ---- same population rules as Tokenpull (sigrank-otel src/transcripts.mjs) ----
const EXCLUDE_TOOLING = /(^|[/-])(claude-mem|mem0|claude-self-reflect|basic-memory|memento|cipher-mem|memory-keeper)\b|observer-(sessions|archive)/i;
const isSubagentPath = (rel) => /(^|[/\\])subagents[/\\]/.test(rel);
const REQ_ID = /^req_[A-Za-z0-9]{10,}$/, MSG_ID = /^msg_[A-Za-z0-9_]{10,}$/;
const MODEL = /^claude-(opus|sonnet|haiku|fable)-[0-9a-z.-]+(\[1m\])?$/;
const sourceOf = (q = '') => (!q || q === 'main' || q === 'sdk' || q.startsWith('repl_main')) ? 'you'
  : (q.startsWith('agent:') || q.includes('subagent')) ? 'subagents' : q.includes('compact') ? 'compaction' : 'harness';

const home = (p) => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));
function defaultData() {
  try { const c = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.config/sigrank-otel/config.json'), 'utf8')); if (c.dataDir) return home(c.dataDir); } catch {}
  return path.join(os.homedir(), '.local/share/sigrank-otel');
}
export function listTranscripts(roots) {
  const out = [];
  const walk = (d, root) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(p, root); else if (e.name.endsWith('.jsonl')) out.push([p, p.slice(root.length + 1)]);
    }
  };
  for (const r of roots) walk(r, r);
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return out.filter(([, rel]) => !EXCLUDE_TOOLING.test(rel));
}

// JSONL lines split on "\n" only, like Tokenpull. (node:readline also breaks on U+2028/U+2029, which are legal inside JSON strings.)
export async function* jsonlLines(file) {
  let carry = '';
  for await (const chunk of fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 })) {
    const parts = (carry + chunk).split('\n'); carry = parts.pop();
    yield* parts;
  }
  if (carry) yield carry;
}
const num = (v) => (typeof v === 'number' ? v : v == null ? 0 : Number(v));
const isCount = (v) => v == null || (Number.isInteger(v) && v >= 0);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---------------- pass A: transcripts ----------------
export async function readTranscripts(files, { onFile } = {}) {
  const reqs = new Map();      // requestId -> { ms, model, in, out, cr, cc, done, f, l, sid, mid, sub, n }
  const recs = [];             // check 1 record-level flags: [check, code, f, l, ms]
  const msgToReq = new Map(); let zeroCopies = 0;
  const stats = { files: files.length, lines: 0, records: 0, malformed: 0, subagentFiles: 0, sessions: new Set() };
  for (let f = 0; f < files.length; f++) {
    const [file, rel] = files[f]; const sub = isSubagentPath(rel); if (sub) stats.subagentFiles++;
    const uuids = new Map(); let maxMs = 0, l = 0; const pendingParents = []; const recStart = recs.length;
    for await (const line of jsonlLines(file)) {
      l++; if (!line) continue; stats.lines++;
      let r; try { r = JSON.parse(line); } catch { stats.malformed++; recs.push(['record', 'malformed_json', f, l, 0]); continue; }
      if (!r || typeof r !== 'object') continue;
      stats.records++;
      const ms = Date.parse(r.timestamp || '') || 0;
      if (r.sessionId) stats.sessions.add(r.sessionId);
      // Attachments carry the time of the thing attached, not of the record, so they are not held to file order.
      if (ms) { if (maxMs && ms < maxMs - T.backwardsMs && r.type !== 'attachment') recs.push(['record', 'time_backwards', f, l, maxMs]); if (ms > maxMs) maxMs = ms; }
      if (r.uuid) {
        const h = sha(line).slice(0, 16), o = uuids.get(r.uuid);
        if (o && o !== h) recs.push(['record', 'uuid_conflict', f, l, ms]);
        if (!o) uuids.set(r.uuid, h);
      }
      if (r.parentUuid) pendingParents.push([r.parentUuid, l, ms]);
      if (r.type !== 'assistant' || !r.message?.usage) continue;
      const m = r.message, u = m.usage, id = r.requestId;
      if (m.model === '<synthetic>') continue;
      if (!id || !m.id) { recs.push(['record', 'usage_without_ids', f, l, ms]); continue; }
      if (!REQ_ID.test(id)) recs.push(['record', 'bad_request_id', f, l, ms]);
      if (!MSG_ID.test(m.id)) recs.push(['record', 'bad_message_id', f, l, ms]);
      if (!m.model || !MODEL.test(m.model)) recs.push(['record', 'unknown_model', f, l, ms]);
      if (![u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens].every(isCount)) recs.push(['record', 'bad_token_value', f, l, ms]);
      const q = { ms, model: m.model, in: num(u.input_tokens), out: num(u.output_tokens), cr: num(u.cache_read_input_tokens), cc: num(u.cache_creation_input_tokens),
        done: m.stop_reason != null, f, l, sid: r.sessionId || '', mid: m.id, sub, n: 1, nf: 1, lastF: f };
      const ctx = q.in + q.cr + q.cc;
      if (ctx > T.maxContext) recs.push(['record', 'context_over_limit', f, l, ms]);
      if (q.out > T.maxOutput) recs.push(['record', 'output_over_limit', f, l, ms]);
      if (q.out > 0 && ctx === 0) recs.push(['record', 'output_without_input', f, l, ms]);
      const om = msgToReq.get(m.id); if (om && om !== id) recs.push(['record', 'message_id_reused', f, l, ms]); else if (!om) msgToReq.set(m.id, id);
      const o = reqs.get(id), zero = ctx === 0 && q.out === 0;
      if (!o) { q.zero = zero; reqs.set(id, q); continue; }
      o.n++; if (o.lastF !== f) { o.nf++; o.lastF = f; }
      if (o.mid !== q.mid) recs.push(['record', 'request_id_reused', f, l, ms]);
      // Copies of one request (one record per content block, resumed/forked/rewound sessions): finished copies must agree on usage.
      // Copies written with all-zero usage (seen in forked and rewound files) are counted, not compared, and never replace real numbers.
      if (zero) { zeroCopies++; continue; }
      if (o.zero) { Object.assign(o, { in: q.in, out: q.out, cr: q.cr, cc: q.cc, done: q.done, zero: false }); continue; }
      if (o.done && q.done && (o.in !== q.in || o.out !== q.out || o.cr !== q.cr || o.cc !== q.cc)) recs.push(['record', 'usage_conflict', f, l, ms]);
      if (q.done && (!o.done || q.out > o.out)) { Object.assign(o, { in: q.in, out: q.out, cr: q.cr, cc: q.cc, done: true }); }
      if (q.ms && (!o.ms || q.ms < o.ms)) o.ms = q.ms;
    }
    // A parent that never appears in the file. Compaction and session starts use parentUuid null, so they are not counted here.
    for (const [p, pl, pms] of pendingParents) if (!uuids.has(p)) recs.push(['record', 'broken_parent_chain', f, pl, pms]);
    for (let i = recStart; i < recs.length; i++) if (!recs[i][4]) recs[i][4] = maxMs;
    onFile?.(f);
  }
  return { reqs, recs, stats: { ...stats, sessions: stats.sessions.size, zeroUsageCopies: zeroCopies } };
}

// ---------------- pass B: stored OTel rows ----------------
export function otelFiles(dataDir) {
  let names = []; try { names = fs.readdirSync(dataDir); } catch {}
  const months = names.filter((n) => /^otel-\d{4}-\d{2}\.jsonl$/.test(n)).sort();
  return ['backfill.jsonl', ...months, 'otel.jsonl'].map((n) => path.join(dataDir, n)).filter((p) => fs.existsSync(p));
}
export async function readOtel(paths) {
  const rows = new Map();   // request_id -> { ms, in, out, cr, cc, live, src, sid, copies: [live?...] }
  let firstLive = Infinity; const liveMinutes = new Set(); const st = { files: paths.length, apiRows: 0, liveRows: 0, backfillRows: 0 };
  for (const p of paths) {
    for await (const line of jsonlLines(p)) {
      if (!line) continue;
      const isApi = line.includes('"claude_code.api_request"');
      if (!isApi && !line.includes('"kind":"logs"')) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      const a = r?.attrs; if (!a) continue;
      let ms = 0; try { ms = Number(BigInt(r.time || r.end || 0) / 1000000n); } catch {} if (!ms) ms = Date.parse(a['event.timestamp'] || '') || 0;
      const live = !a.backfill;
      if (live && ms) { if (ms < firstLive) firstLive = ms; liveMinutes.add(Math.floor(ms / 60e3)); }
      if (!isApi || !a.request_id) continue;
      st.apiRows++; live ? st.liveRows++ : st.backfillRows++;
      const q = { ms, in: num(a.input_tokens), out: num(a.output_tokens), cr: num(a.cache_read_tokens), cc: num(a.cache_creation_tokens), live, src: sourceOf(a.query_source), sid: a['session.id'] || '' };
      const o = rows.get(a.request_id);
      if (!o) rows.set(a.request_id, { ...q, copies: 1, liveCopies: live ? 1 : 0 });
      else { o.copies++; if (live) { o.liveCopies++; if (!o.live) Object.assign(o, q); } }
    }
  }
  return { rows, firstLive: isFinite(firstLive) ? firstLive : null, liveMinutes, stats: st };
}

// ---------------- robust outliers ----------------
const median = (a) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export function robustZ(values) {
  const med = median(values), mad = median(values.map((v) => Math.abs(v - med)));
  const m = Math.max(mad, T.madFloor);   // identical sessions give MAD 0; the floor keeps the test alive
  return { med, mad, z: (v) => (0.6745 * (v - med)) / m };
}
export const yieldOf = (t) => (t.in > 0 ? (t.cr * t.out) / (t.in * t.in) : null);

// ---------------- checks for one window ----------------
export function evaluate({ tx, otel, windowName, now, maxFlags = 200 }) {
  const days = WINDOWS[windowName], since = days ? now - days * DAY : 0;
  const inWin = (ms) => ms && ms >= since && ms <= now;
  const winReqs = [...tx.reqs].filter(([, q]) => inWin(q.ms));
  const nReq = winReqs.length;
  const cap = (arr) => arr.slice(0, maxFlags).map(([code, f, l, extra]) => ({ code, file: f, line: l, ...(extra || {}) }));
  const per1k = (n, d) => (d ? +(1000 * n / d).toFixed(3) : null);

  // ---- check 1: record integrity ----
  // File-level codes (one flag per file, with the record count and first line); request-level codes are one flag per record.
  const FILE_LEVEL = new Set(['malformed_json', 'time_backwards', 'broken_parent_chain']);
  const c1raw = tx.recs.filter(([, , , , ms]) => inWin(ms)), c1records = {}, grouped = new Map(), c1 = [];
  for (const [, code, f, l] of c1raw) {
    c1records[code] = (c1records[code] || 0) + 1;
    if (!FILE_LEVEL.has(code)) { c1.push([code, f, l]); continue; }
    const k = code + ':' + f, g = grouped.get(k); if (g) g[3].records++; else { const e = [code, f, l, { records: 1 }]; grouped.set(k, e); c1.push(e); }
  }
  const c1codes = {}; for (const [c] of c1) c1codes[c] = (c1codes[c] || 0) + 1;

  // ---- check 2: source agreement (only where live telemetry was running) ----
  const c2 = [], c2codes = {}; const add2 = (code, f, l, extra) => { c2codes[code] = (c2codes[code] || 0) + 1; c2.push([code, f, l, extra]); };
  const info2 = {}; const note2 = (k, n = 1) => { info2[k] = (info2[k] || 0) + n; };
  let live = { compared: 0, matched: 0, exact: 0, downtimeMinutes: new Set(), txOnlyDowntime: 0 };
  const sessM = new Map(); const sessAcc = (q, ok) => { const s = sessM.get(q.sid) || sessM.set(q.sid, { m: 0, u: 0, f: q.f, l: q.l }).get(q.sid); ok ? s.m++ : s.u++; };
  const liveNear = (ms) => { const m = Math.floor(ms / 60e3); for (let d = -5; d <= 5; d++) if (otel.liveMinutes.has(m + d)) return true; return false; };
  const sums = { tx: { in: 0, out: 0, cr: 0, cc: 0 }, otel: { in: 0, out: 0, cr: 0, cc: 0 } };
  if (otel && otel.firstLive) {
    const from = Math.max(since, otel.firstLive), to = now - GRACE_MS;
    for (const [id, q] of winReqs) {
      if (q.ms < from || q.ms > to) continue;
      live.compared++;
      const o = otel.rows.get(id);
      if (!o || !o.liveCopies) {
        // No live row within 5 minutes either side: the receiver was down (reconcile fills these from transcripts). Context, not a flag.
        // Request level: no live row within 5 minutes either side reads as receiver downtime (context). Session level counts it anyway:
        // otherwise a session fabricated at a quiet time would pass as downtime.
        sessAcc(q, false);
        if (!liveNear(q.ms)) { live.txOnlyDowntime++; live.downtimeMinutes.add(Math.floor(q.ms / 60e3)); continue; }
        note2(o ? 'request_transcript_only_backfilled' : 'request_transcript_only'); continue;
      }
      live.matched++; sessAcc(q, true);
      if (q.done) for (const k of ['in', 'out', 'cr', 'cc']) { sums.tx[k] += q[k]; sums.otel[k] += o[k]; }
      const diffs = ['in', 'out', 'cr', 'cc'].filter((k) => { const d = Math.abs(q[k] - o[k]); return d > T.driftAbs && d > T.driftRel * Math.max(q[k], o[k]); });
      if (!diffs.length) { if (q.in === o.in && q.out === o.out && q.cr === o.cr && q.cc === o.cc) live.exact++; }
      // A transcript that never got the finished copy of a request keeps the streaming-start usage (output undercounted): a known transcript limit, not a flag.
      else if (!q.done) note2('unfinished_in_transcript');
      else add2('token_mismatch', q.f, q.l, { fields: diffs });
    }
    // Session level: a fabricated or replayed session has no live telemetry at all; a receiver that drops a batch leaves a few requests unmatched.
    for (const s of sessM.values()) {
      if (s.m === 0 && s.u >= 3) add2('session_without_otel', s.f, s.l, { requests: s.u });
      else if (s.u >= 5 && s.u / (s.m + s.u) > 0.25) add2('session_mostly_transcript_only', s.f, s.l, { matched: s.m, unmatched: s.u });
    }
    live.sessions = sessM.size;
    // Live OTel requests the transcripts never show (harness calls never reach transcripts, so they are left out).
    // Compaction calls are not written to transcripts either; sessions with no transcript at all (headless sdk runs) are context, not flags.
    const txSessions = new Set(); for (const q of tx.reqs.values()) if (q.sid) txSessions.add(q.sid);
    for (const [id, o] of otel.rows) {
      if (!o.liveCopies || o.src === 'harness' || o.src === 'compaction' || o.ms < from || o.ms > to || tx.reqs.has(id)) continue;
      if (!txSessions.has(o.sid)) { note2('otel_session_without_transcript'); continue; }
      note2('request_otel_only');
    }
  }
  const c2div = {}; for (const k of ['in', 'out', 'cr', 'cc']) c2div[k] = sums.otel[k] ? +((sums.tx[k] - sums.otel[k]) / sums.otel[k]).toFixed(5) : null;

  // ---- check 4: cache pumping ----
  const c4 = [], c4codes = {}; const add4 = (code, f, l, extra) => { c4codes[code] = (c4codes[code] || 0) + 1; c4.push([code, f, l, extra]); };
  const bySess = new Map(), byDay = new Map();
  for (const [, q] of winReqs) {
    if (!q.done) continue;
    (bySess.get(q.sid) || bySess.set(q.sid, []).get(q.sid)).push(q);
    const d = new Date(q.ms).toISOString().slice(0, 10), t = byDay.get(d) || byDay.set(d, { in: 0, out: 0, cr: 0, n: 0 }).get(d);
    t.in += q.in; t.out += q.out; t.cr += q.cr; t.n++;
  }
  // (a) the same context re-sent: a run of consecutive requests in a session with identical input/cache fields and almost no output
  for (const list of bySess.values()) {
    list.sort((a, b) => a.ms - b.ms);
    let run = 1;
    for (let i = 1; i <= list.length; i++) {
      const a = list[i - 1], b = list[i];
      const same = b && b.in === a.in && b.cr === a.cr && b.cc === a.cc && b.out <= T.resendMaxOut && a.out <= T.resendMaxOut && b.cr > 0;
      if (same) run++; else { if (run >= T.resendRun) { const s = list[i - run]; add4('context_resent', s.f, s.l, { run }); } run = 1; }
    }
  }
  // (b) sessions whose cache_read per output token is far outside the operator's own sessions
  const sess = [...bySess.values()].filter((l) => l.length >= T.minSessionReqs).map((l) => {
    const t = l.reduce((s, q) => ({ cr: s.cr + q.cr, out: s.out + q.out }), { cr: 0, out: 0 });
    return { first: l[0], n: l.length, r: Math.log10((t.cr + 1) / (t.out + 1)) };
  });
  const sz = robustZ(sess.map((s) => s.r));
  for (const s of sess) { const z = sz.z(s.r); if (z > T.robustZ) add4('session_cache_ratio_outlier', s.first.f, s.first.l, { z: +z.toFixed(2), requests: s.n }); }
  // (c) days whose pooled Yield is far outside the operator's own days (logged input; transcripts, all sources)
  const dayY = [...byDay].map(([d, t]) => [d, yieldOf(t), t.n]).filter(([, y, n]) => y && n >= T.minSessionReqs);
  const dz = robustZ(dayY.map(([, y]) => Math.log10(y)));
  const dayOutliers = dayY.map(([d, y, n]) => ({ day: d, z: +dz.z(Math.log10(y)).toFixed(2), requests: n })).filter((x) => x.z > T.robustZ);
  if (dayOutliers.length) c4codes.day_yield_outlier = dayOutliers.length;

  // ---- check 6: double counting ----
  const c6codes = {}; let storedDup = 0, liveAndBackfill = 0, multiSession = 0;
  if (otel) for (const [id, o] of otel.rows) {
    if (!inWin(o.ms)) continue;
    if (o.liveCopies > 1) storedDup++;
    else if (o.liveCopies === 1 && o.copies > 1) liveAndBackfill++;
  }
  // The same request in transcripts of more than one session (forks and resumes copy records); Tokenpull keeps one per request id.
  const sidsOf = new Map();
  for (const [id, q] of winReqs) if (q.nf > 1) sidsOf.set(id, q.nf);
  multiSession = sidsOf.size;
  if (storedDup) c6codes.stored_more_than_once_live = storedDup;
  if (liveAndBackfill) c6codes.stored_live_and_backfill = liveAndBackfill;
  // A fingerprint of the window's request set: lets a server (or a later run) see the same requests submitted from another device or in an overlapping window.
  const ids = winReqs.map(([id]) => id).sort();
  const fingerprint = sha(ids.join('\n'));

  const score = (flags, denom) => (denom ? +Math.max(0, 1 - flags / denom).toFixed(4) : null);
  const n1 = c1.length, n2 = c2.length, n4 = c4.length + dayOutliers.length, n6 = storedDup;
  return {
    tool: TOOL, version: VERSION, hash: TOOL_HASH, window: windowName, from: since ? new Date(since).toISOString() : null, to: new Date(now).toISOString(),
    population: { requests: nReq, finished: winReqs.filter(([, q]) => q.done).length, sessions: new Set(winReqs.map(([, q]) => q.sid)).size },
    checks: {
      record_integrity: { flags: n1, per1kRequests: per1k(n1, nReq), score: score(n1, nReq), codes: c1codes, records: c1records, sample: cap(c1) },
      source_agreement: otel?.firstLive ? {
        flags: n2, unit: 'session', sessionsCompared: live.sessions, score: score(n2, live.sessions), codes: c2codes,
        requestAgreement: live.compared ? +(live.matched / live.compared).toFixed(4) : null,
        liveFrom: new Date(otel.firstLive).toISOString(), compared: live.compared, matched: live.matched, exactMatch: live.exact,
        receiverDowntime: { minutes: live.downtimeMinutes.size, requests: live.txOnlyDowntime }, context: info2, totalDivergenceMatched: c2div, sample: cap(c2),
      } : { status: 'not_run', reason: 'no live OTel rows found' },
      cache_pumping: {
        flags: n4, per1kRequests: per1k(n4, nReq), codes: c4codes, sessionsScored: sess.length, daysScored: dayY.length,
        operatorRange: { sessionLog10CacheReadPerOutput: { median: +sz.med.toFixed(3), mad: +sz.mad.toFixed(3) }, dayLog10Yield: { median: +dz.med.toFixed(3), mad: +dz.mad.toFixed(3) } },
        dayOutliers, sample: cap(c4),
      },
      double_counting: { flags: n6, codes: c6codes, requestsCopiedAcrossTranscripts: multiSession, fingerprint: { requests: ids.length, sha256: fingerprint } },
    },
    thresholds: T,
  };
}

let TOOL_HASH = null;
const flagsLine = (r) => Object.entries(r.checks).map(([k, c]) => `${k} ${c.flags ?? c.status}`).join(' · ');

async function main(argv) {
  TOOL_HASH = sha(fs.readFileSync(fileURLToPath(import.meta.url))).slice(0, 16);
  const [cmd, ...rest] = argv; const opt = {};
  for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) opt[rest[i].slice(2)] = rest[i + 1]?.startsWith('--') || rest[i + 1] == null ? true : rest[++i]; else (opt._ ||= []).push(rest[i]);
  const roots = (opt.roots ? String(opt.roots).split(':') : ['~/.claude/projects']).map(home);
  if (cmd === 'where') {
    const f = listTranscripts(roots)[Number(opt._?.[0])]; if (!f) { console.error('no such ordinal'); return 2; }
    console.log(f[0]); return 0;
  }
  if (cmd !== 'run') { console.error('usage: node integrity.mjs run [--roots a:b] [--data DIR] [--out DIR] [--now ISO] [--max-flags N] | where <ordinal>'); return 2; }
  const now = opt.now ? Date.parse(opt.now) : Date.now();
  const dataDir = opt.data ? home(String(opt.data)) : defaultData();
  const outDir = opt.out ? home(String(opt.out)) : path.join(HERE, 'reports');
  const files = listTranscripts(roots);
  const t0 = Date.now();
  process.stderr.write(`transcripts: ${files.length} files\n`);
  const tx = await readTranscripts(files, { onFile: (f) => { if (f % 250 === 0) process.stderr.write(`  ${f}/${files.length} ${((Date.now() - t0) / 1e3).toFixed(0)}s\n`); } });
  const op = otelFiles(dataDir);
  process.stderr.write(`otel: ${op.length} files\n`);
  const otel = op.length ? await readOtel(op) : null;
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date(now).toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const fileListHash = sha(files.map(([p]) => p).join('\n')).slice(0, 16);
  for (const w of Object.keys(WINDOWS)) {
    const rep = evaluate({ tx, otel, windowName: w, now, maxFlags: Number(opt['max-flags'] || 200) });
    rep.input = { transcripts: { ...tx.stats }, fileOrdinals: `sorted transcript list, hash ${fileListHash}; resolve with: node integrity.mjs where <ordinal>`, otel: otel?.stats || null };
    const out = path.join(outDir, `${stamp}_${w}.json`);
    fs.writeFileSync(out, JSON.stringify(rep, null, 2) + '\n');
    console.log(`${w.padEnd(4)} requests ${String(rep.population.requests).padStart(7)} · ${flagsLine(rep)} → ${path.relative(process.cwd(), out)}`);
  }
  process.stderr.write(`done in ${((Date.now() - t0) / 1e3).toFixed(0)}s\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { console.error(e.stack || e.message); process.exitCode = 2; });
