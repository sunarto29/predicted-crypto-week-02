// Bind-by-receipt helper for predicted-crypto-week-02.
//
// The entry is tied to its predicted.gg agent by one deterministic,
// far-below-touch resting limit order whose signed receipt is committed
// as PREDICTED.json at the repository root:
//
//   nonce = "mf1:" + base32(sha256(
//     "makefun predicted bind v1\n" + slug + "\n"
//     + makefun_account_id + "\n" + agent_id))[:40]
//
// The order itself is a BTC-USD limit buy, qty 0.0001 at $1, gtc. It
// never fills, so it adds no fill and no exposure in any asset class;
// it exists purely so the venue signs a receipt naming this agent.
//
// Required env: MAKEFUN_ACCOUNT_ID, CT_API_KEY, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE. The key is never committed or printed. This
// helper was run once at build time; re-running it would place a
// second bind order, so do not run it again for this entry.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SLUG = 'predicted-crypto-week-02';
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

function required(name) {
  const value = (process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const accountId = required('MAKEFUN_ACCOUNT_ID');
  const key = required('CT_API_KEY');
  const agentId = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE');

  const preimage = `makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce ${nonce}`);

  const res = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.order || !body.receipt) {
    throw new Error(`bind order HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  const payload = { handle, order: body.order, receipt: body.receipt };
  writeFileSync(join(HERE, 'PREDICTED.json'), `${JSON.stringify(payload, null, 2)}\n`);
  console.log(
    `bound @${handle} nonce=${nonce} order=${body.receipt.order_id} status=${body.order.status}`,
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
