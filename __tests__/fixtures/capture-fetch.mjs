// Preloaded into CLI child processes: no request leaves the machine. Every fetch is
// appended to $SIGRANK_TEST_CAPTURE and answered locally.
import { appendFileSync } from "node:fs";

globalThis.fetch = async (url, init = {}) => {
  const method = String(init.method || "GET").toUpperCase();
  appendFileSync(process.env.SIGRANK_TEST_CAPTURE, `${method} ${url}\n`);
  const enroll = String(url).endsWith("/api/v1/devices/enroll");
  const body = enroll
    ? { status: "enrolled", codename: "TEST-OP", operator_id: "op-test" }
    : { status: "received", verification_tier: "verified", persisted: true, entries: [] };
  return new Response(JSON.stringify(body), {
    status: enroll ? 201 : 200,
    headers: { "content-type": "application/json" },
  });
};
