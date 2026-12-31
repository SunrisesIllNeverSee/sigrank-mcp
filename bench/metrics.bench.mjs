// Pure computations behind the dashboard, the MCP tools and a signed submission.
import { bench, describe } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { cascade, classify, parsePillars } from "../analytics/cascade.mjs";
import { sessionsHealth } from "../analytics/session-health.mjs";
import { snapshotHash, signPayload } from "../identity/sign.mjs";
import { findMentors, findPeers, findComplementary } from "../tools/_peer-matching.mjs";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const r = rng(7);
const PILLARS = Array.from({ length: 1000 }, () => ({
  input: 1 + Math.floor(r() * 5e6),
  output: Math.floor(r() * 2e7),
  cacheCreate: Math.floor(r() * 5e7),
  cacheRead: Math.floor(r() * 2e9),
}));

const PASTES = [
  '{"input":1251211,"output":11296121,"cacheCreate":128196310,"cacheRead":2555179769}',
  '{"input_tokens":48213,"output_tokens":912344,"cache_creation_tokens":2203112,"cache_read_tokens":88123004}',
  "1,251,211 11,296,121 128,196,310 2,555,179,769",
  "Input 48213 Output 912344 Cache create 2203112 Cache read 88123004",
];

const SESSIONS = Array.from({ length: 50 }, (_, s) => {
  let ctx = 10_000;
  return {
    session: s,
    turns: Array.from({ length: 40 }, (_, i) => {
      ctx += Math.floor(r() * 6_000);
      return { index: i, ts: 1_700_000_000_000 + i * 60_000, input: Math.floor(r() * 200), output: Math.floor(r() * 3_000), cacheRead: ctx, cacheCreate: Math.floor(r() * 4_000), messages: 1 + Math.floor(r() * 5) };
    }),
  };
});

const PLATFORMS = ["claude", "codex", "gemini"];
const BOARD = Array.from({ length: 500 }, (_, i) => {
  const p = PILLARS[i];
  const c = cascade(p);
  const total = p.input + p.output + p.cacheCreate + p.cacheRead;
  return {
    codename: `operator-${i}`,
    platform: PLATFORMS[i % PLATFORMS.length],
    class_tier: classify(total),
    rank: i + 1,
    yield_: c.yield_ ?? c.yield,
    leverage: p.cacheRead / p.input,
    velocity: p.output / p.input,
    snr: p.output / (p.input + p.output),
    input_tokens: p.input,
    output_tokens: p.output,
    cache_read_tokens: p.cacheRead,
    cache_creation_tokens: p.cacheCreate,
  };
});
const ME = BOARD[250];

const { privateKey } = generateKeyPairSync("ed25519");
const KEY = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
const PAYLOAD = {
  platform: "claude",
  window: "30d",
  generated_at: "2026-12-01T12:00:00.000Z",
  windows: ["7d", "30d", "90d", "all"].map((w, i) => ({ window: w, ...PILLARS[i], messages: 1000 * (i + 1), turns: 200 * (i + 1), sessions: 20 * (i + 1) })),
  client: { name: "sigrank", version: "2.0.3" },
};

describe("metrics", () => {
  bench("cascade: 1000 pillar sets", () => {
    let acc = 0;
    for (const p of PILLARS) acc += cascade(p).mode.confidence;
    if (!acc) throw new Error("unexpected");
  });

  bench("parsePillars: JSON and positional pastes", () => {
    for (let i = 0; i < 50; i++) for (const t of PASTES) parsePillars(t);
  });

  bench("sessionsHealth: 50 sessions x 40 turns", () => {
    sessionsHealth(SESSIONS);
  });

  bench("peer matching: mentors, peers and complementary on a 500-operator board", () => {
    findMentors(ME, BOARD, { n: 10 });
    findPeers(ME, BOARD, { n: 10 });
    findComplementary(ME, BOARD, { n: 10 });
  });

  bench("sign: snapshot hash and ed25519 signature", () => {
    snapshotHash(PAYLOAD);
    signPayload(PAYLOAD, KEY);
  });
});
