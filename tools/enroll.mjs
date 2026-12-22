/**
 * tools/enroll.mjs — enroll tool.
 */

import { ensureIdentity, recordEnrollment } from "../identity/keystore.mjs";
import { isConnectCode } from "../identity/connect.mjs";
import { ENROLL_OUTPUT, ANNOTATIONS } from "./_schemas.mjs";
import { TERMS_VERSION, PRIVACY_VERSION } from "../lib/constants.mjs";
import { assertToolArgs } from "../lib/tool-args.mjs";
import { dryRunRequested } from "../lib/send-guard.mjs";

export const TOOL_DEF = {
  name: "enroll",
  description:
    'Bind THIS device to your SigRank operator so your signed token runs cascade to the live board. Paste the key from signalaf.com → Settings → "New key" (or "Generate connect code"). On first run it generates + stores a local ed25519 keypair (~/.sigrank-mcp/identity.json); only the PUBLIC key is ever sent. By enrolling you agree to the SignalAF Terms of Service (signalaf.com/terms) and Privacy Policy (signalaf.com/privacy). Need a new key? Click "New key" at signalaf.com → Settings, then paste it here.',
  annotations: {
    title: "Enroll device identity",
    ...ANNOTATIONS.destructiveHint,
    ...ANNOTATIONS.idempotentHint,
    ...ANNOTATIONS.openWorldHint,
  },
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      code: {
        type: "string",
        description:
          "the key / connect code (SIGR-XXXXX-XXXXX-XXXXX) from Settings → New key (or Generate connect code)",
      },
      device_label: {
        type: "string",
        description:
          "optional label for this device (default: sigrank <version> · <platform>; hostnames are never sent unless you pass a label yourself)",
      },
    },
    required: ["code"],
  },
  outputSchema: ENROLL_OUTPUT,
};

export async function handleEnroll(args, ctx) {
  // Redeem a web connect code → bind this device. Generates/loads the local keypair;
  // sends ONLY the public key. operator binding happens server-side from the code row.
  assertToolArgs(TOOL_DEF, args);
  if (dryRunRequested()) return { status: "dry_run", detail: "Nothing sent: enrollment has no dry run." };
  const code = String(args?.code || "").trim();
  if (!code)
    throw new Error(
      "enroll requires a `code` — paste your connect code from signalaf.com → Settings → Connect a device.",
    );
  // Checked before an identity is created or anything is sent. The code is not echoed back.
  if (!isConnectCode(code))
    throw new Error(
      "That is not a connect code (SIGR-XXXXX-XXXXX-XXXXX). Nothing was sent or changed; copy it from signalaf.com → Settings.",
    );
  const id = ctx.opts.identity || ensureIdentity();
  // Re-enroll guard: a model-invoked MCP call must never silently re-bind a device that
  // already has an operator. The human CLI/TUI path sets opts.allowReenroll after its own
  // explicit consent prompt.
  if (id.codename && !ctx.opts.allowReenroll) {
    return {
      status: "already_enrolled",
      codename: id.codename,
      operator_id: id.operator_id ?? null,
      device_id: id.device_id,
      detail:
        "This device is already enrolled. To re-enroll, run `npx sigrank enroll` in a terminal yourself; the MCP tool will not re-bind an enrolled device.",
    };
  }
  const deviceLabel = String(
    args?.device_label ||
      process.env.SIGRANK_DEVICE_LABEL ||
      `sigrank ${id.agent_version} · ${process.platform}`,
  ).slice(0, 120);
  const res = await ctx.doFetch(`${ctx.apiBase}/api/v1/devices/enroll`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      code,
      device_id: id.device_id,
      public_key: id.public_key,
      device_label: deviceLabel,
      agent_version: id.agent_version,
      consent_acknowledged: true,
      terms_version: TERMS_VERSION,
      privacy_version: PRIVACY_VERSION,
    }),
  });
  let ack;
  try {
    ack = await res.json();
  } catch {
    ack = {};
  }
  if (res.status === 201 && ack.status === "enrolled") {
    // Persist the binding locally (skipped when a test injects opts.identity → no keystore write).
    if (!ctx.opts.identity)
      recordEnrollment({
        codename: ack.codename,
        operator_id: ack.operator_id,
      });
    return {
      status: "enrolled",
      codename: ack.codename ?? null,
      operator_id: ack.operator_id ?? null,
      device_id: id.device_id,
      trust_status: ack.trust_status ?? "trusted",
    };
  }
  // Recovery: if the server says device_already_enrolled but includes the
  // codename/operator_id, the device IS bound server-side — record it locally
  // and return enrolled instead of erroring. This handles the case where the
  // local binding was lost (partial write, version transition) but the device
  // is still enrolled server-side.
  if (
    ack.reason === "device_already_enrolled" &&
    ack.codename &&
    ack.operator_id
  ) {
    if (!ctx.opts.identity)
      recordEnrollment({
        codename: ack.codename,
        operator_id: ack.operator_id,
      });
    return {
      status: "enrolled",
      codename: ack.codename,
      operator_id: ack.operator_id,
      device_id: id.device_id,
      trust_status: ack.trust_status ?? "trusted",
      recovered: true,
    };
  }
  return {
    status: "error",
    httpStatus: res.status,
    reason: ack.reason || ack.status || `http_${res.status}`,
    detail: ack.detail ?? null,
  };
}
