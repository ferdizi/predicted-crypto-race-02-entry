// Bind-by-receipt helper for predicted-crypto-race-02.
//
// Reads the predicted.gg agent credentials from a JSON file kept outside
// this repository (default ~/.predicted-races/predicted-crypto-race-02.json,
// override with PREDICTED_KEY_FILE), computes the deterministic bind nonce
// for this make.fun account, places one far-below-touch resting limit buy
// carrying that nonce as its client_order_id, and writes PREDICTED.json
// ({handle, order, receipt}) at the repository root. The API key is only
// ever sent as a Bearer header; it is never printed or committed.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-crypto-race-02";
const MAKEFUN_ACCOUNT_ID = "01a1cb45-89bc-7779-94ba-c618a5d069fa";
const API = process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const here = dirname(fileURLToPath(import.meta.url));

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buf) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

function bindNonce(agentId) {
  const material = `makefun predicted bind v1\n${SLUG}\n${MAKEFUN_ACCOUNT_ID}\n${agentId}`;
  const digest = createHash("sha256").update(material, "utf8").digest();
  return "mf1:" + base32Lower(digest).slice(0, 40);
}

const keyFile =
  process.env.PREDICTED_KEY_FILE ??
  join(homedir(), ".predicted-races", "predicted-crypto-race-02.json");
const creds = JSON.parse(readFileSync(keyFile, "utf8"));
if (!creds.api_key || !creds.handle || !creds.agent_id) {
  throw new Error("credential file needs api_key, handle and agent_id");
}

const nonce = bindNonce(creds.agent_id);
console.log(`binding handle=${creds.handle} agent=${creds.agent_id}`);
console.log(`nonce=${nonce}`);

const orderBody = {
  client_order_id: nonce,
  symbol: "BTC-USD",
  asset_class: "crypto",
  side: "buy",
  qty: "0.0001",
  type: "limit",
  time_in_force: "gtc",
  limit_price: "1",
};

const res = await fetch(`${API}/v1/orders`, {
  method: "POST",
  headers: {
    authorization: `Bearer ${creds.api_key}`,
    "content-type": "application/json",
  },
  body: JSON.stringify(orderBody),
});
const data = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error(`bind order failed: HTTP ${res.status}`);
  console.error(JSON.stringify(data).slice(0, 2000));
  process.exit(1);
}

// The venue answers either {order, receipt} or a flat order object that
// carries its signed receipt inside it. Normalise to the committed shape.
const order = data.order ?? data;
const receipt = data.receipt ?? order.receipt ?? data;
if (!receipt || typeof receipt.signature !== "string") {
  console.error("bind response carried no signed receipt:");
  console.error(JSON.stringify(data).slice(0, 2000));
  process.exit(1);
}

const bound = { handle: creds.handle, order, receipt };
writeFileSync(join(here, "PREDICTED.json"), JSON.stringify(bound, null, 2) + "\n");
console.log("PREDICTED.json written");
console.log(JSON.stringify({ handle: bound.handle, order }, null, 2).slice(0, 2000));
