// Preloaded into CLI child processes: no request leaves the machine. Every fetch is
// appended to $SIGRANK_TEST_CAPTURE and answered locally.
import { appendFileSync } from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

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

// Note every ccusage launch. Online it downloads and caches a price list under
// ~/.cache/ccusage, which a dry run must not do; this shows the flag even offline.
const execFile = childProcess.execFile;
function recording(file, args, ...rest) {
  const line = [file, ...(Array.isArray(args) ? args : [])].join(" ");
  if (/ccusage/.test(line)) appendFileSync(`${process.env.SIGRANK_TEST_CAPTURE}.exec`, `${line}\n`);
  return execFile.call(this, file, args, ...rest);
}
recording[promisify.custom] = (file, args, options) =>
  new Promise((resolve, reject) => {
    recording(file, args, options, (error, stdout, stderr) =>
      error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
    );
  });
childProcess.execFile = recording;
syncBuiltinESMExports();
