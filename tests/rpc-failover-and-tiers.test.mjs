import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const rpcUrlCalls = [];
const senderUrlCalls = [];
globalThis.__testRpcHooks = { rpcUrlCalls, senderUrlCalls };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@solana/web3.js" || specifier === "@iqlabs-official/solana-sdk") {
      return { shortCircuit: true, url: `mock:${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:@solana/web3.js") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class Connection {
            constructor(endpoint, cfg) {
              this.rpcEndpoint = endpoint;
              this.cfg = cfg;
            }
          }
          export class Keypair {}
          export class PublicKey {
            constructor(v) { this.v = String(v); }
            toBase58() { return this.v; }
            toBytes() { return new Uint8Array([1]); }
            static findProgramAddressSync(seeds) { return [new PublicKey(seeds.length)]; }
          }
          export const SystemProgram = { programId: "sys", transfer: (a) => a };
          export class Transaction {}
          export class TransactionInstruction {}
          export class VersionedTransaction {}
        `,
      };
    }
    if (url === "mock:@iqlabs-official/solana-sdk") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export function setRpcUrl(u) { globalThis.__testRpcHooks.rpcUrlCalls.push(u); }
          export function setSenderUrl(u) { globalThis.__testRpcHooks.senderUrlCalls.push(u); }
          export const contract = {
            PROGRAM_ID: "iq",
            createInstructionBuilder: () => ({ programId: "prog" }),
            getDbRootPda: () => ({ toBase58: () => "dbRoot" }),
            getTablePda: (_r, seed) => ({ toBase58: () => "table_" + seed }),
            getUserInventoryPda: () => ({ toBase58: () => "inv" }),
            getCodeAccountPda: () => "code",
            getUserPda: () => "state",
          };
          export const constants = { CODE_ACCOUNT_SPACE: 4215, USER_INVENTORY_SPACE: 4213 };
          export const writer = {};
          export const utils = { toSeedBytes: (s) => s };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const store = new Map();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  },
});

const { DEFAULT_RPC, FALLBACK_RPCS, hasOwnRpc, setRpc, rpcFetch, connect } = await import("../src/chain/rpc.js");
const { cellHtml } = await import("../src/views/nft/collection.js");

const originalFetch = globalThis.fetch;
const originalLocation = globalThis.location;

function jsonOk(result = "ok") {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("rpcFetch fails over on CORS TypeError to pocket and stays on healthy fallback", async () => {
  setRpc(null);
  rpcUrlCalls.length = 0;

  assert.equal(DEFAULT_RPC, "https://solana-rpc.publicnode.com");
  assert.deepEqual(FALLBACK_RPCS, [
    "https://solana.api.pocket.network",
    "https://solana-rpc.debridge.finance",
  ]);

  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(url);
    if (url === DEFAULT_RPC) throw new TypeError("Failed to fetch");
    if (url === FALLBACK_RPCS[0]) return jsonOk("bh-1");
    throw new Error("unexpected url: " + url);
  };
  try {
    const res1 = await rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" });
    assert.equal(res1.status, 200);
    assert.deepEqual(seen, [DEFAULT_RPC, FALLBACK_RPCS[0]]);
    assert.equal(hasOwnRpc(), false);
    assert.deepEqual(rpcUrlCalls, [FALLBACK_RPCS[0]]);
    assert.equal(connect().rpcEndpoint, FALLBACK_RPCS[0]);

    // Subsequent call through a stale primary endpoint URL stays on the healthy fallback.
    seen.length = 0;
    const res2 = await rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" });
    assert.equal(res2.status, 200);
    assert.deepEqual(seen, [FALLBACK_RPCS[0]]);
  } finally {
    globalThis.fetch = originalFetch;
    setRpc(null);
  }
});

test("rpcFetch rotates on 403/429/5xx, converges concurrent callers, and cycles pool before retry", async () => {
  setRpc(null);
  rpcUrlCalls.length = 0;

  // 403 -> 429 -> 200 on second fallback.
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(url);
    if (url === DEFAULT_RPC) return new Response("forbidden", { status: 403 });
    if (url === FALLBACK_RPCS[0]) return new Response("rate limited", { status: 429 });
    if (url === FALLBACK_RPCS[1]) return jsonOk("debridge-ok");
    throw new Error("unexpected url: " + url);
  };
  try {
    const res = await rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [DEFAULT_RPC, FALLBACK_RPCS[0], FALLBACK_RPCS[1]]);
    assert.deepEqual(rpcUrlCalls, [FALLBACK_RPCS[0], FALLBACK_RPCS[1]]);
    assert.equal(connect().rpcEndpoint, FALLBACK_RPCS[1]);

    // 400 is not a transport failover status and returns directly.
    seen.length = 0;
    globalThis.fetch = async (url) => {
      seen.push(url);
      return new Response("bad request", { status: 400 });
    };
    const bad = await rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" });
    assert.equal(bad.status, 400);
    assert.deepEqual(seen, [FALLBACK_RPCS[1]]);

    // Concurrent callers failing on primary converge on fallback 0 without double-rotating.
    setRpc(null);
    rpcUrlCalls.length = 0;
    const conc = [];
    globalThis.fetch = async (url) => {
      conc.push(url);
      if (url === DEFAULT_RPC) throw new TypeError("Failed to fetch");
      if (url === FALLBACK_RPCS[0]) return jsonOk("pocket-ok");
      throw new Error("should not skip to: " + url);
    };
    const results = await Promise.all([
      rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" }),
      rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" }),
      rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" }),
    ]);
    assert.equal(results.every((r) => r.status === 200), true);
    assert.deepEqual(rpcUrlCalls, [FALLBACK_RPCS[0]]);
    assert.equal(connect().rpcEndpoint, FALLBACK_RPCS[0]);

    // Only retry the same URL after cycling the entire default pool.
    setRpc(null);
    const cycle = [];
    let attempt = 0;
    globalThis.fetch = async (url) => {
      cycle.push(url);
      attempt++;
      if (attempt === 1) throw new TypeError("Failed to fetch");
      if (attempt === 2) return new Response("bad gateway", { status: 502 });
      if (attempt === 3) return new Response("rate limited", { status: 429 });
      return jsonOk("recovered-round-2");
    };
    const recovered = await rpcFetch(DEFAULT_RPC, { method: "POST", body: "{}" });
    assert.equal(recovered.status, 200);
    assert.deepEqual(cycle, [DEFAULT_RPC, FALLBACK_RPCS[0], FALLBACK_RPCS[1], DEFAULT_RPC]);
  } finally {
    globalThis.fetch = originalFetch;
    setRpc(null);
  }
});

test("rpcFetch respects custom RPC overrides and drops 401/403 back to default pool", async () => {
  const custom = "https://my-custom-rpc.example/?api-key=demo";
  setRpc(custom);
  assert.equal(hasOwnRpc(), true);
  assert.equal(connect().rpcEndpoint, custom);
  assert.equal(localStorage.getItem("ic_rpc_mainnet-beta"), custom);

  const seen = [];
  let reloaded = 0;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { reload: () => { reloaded++; } },
  });

  try {
    // 500 on a custom RPC stays on the custom RPC (does not rotate to public fallbacks).
    globalThis.fetch = async (url) => {
      seen.push(url);
      return new Response("upstream error", { status: 500 });
    };
    const errRes = await rpcFetch(custom, { method: "POST", body: "{}" });
    assert.equal(errRes.status, 500);
    assert.deepEqual(seen, [custom]);
    assert.equal(hasOwnRpc(), true);
    assert.equal(reloaded, 0);

    // 403 on a custom RPC drops it back to default pool and reloads once.
    seen.length = 0;
    globalThis.fetch = async (url) => {
      seen.push(url);
      return new Response("forbidden", { status: 403 });
    };
    const dropRes = await rpcFetch(custom, { method: "POST", body: "{}" });
    assert.equal(dropRes.status, 403);
    assert.deepEqual(seen, [custom]);
    assert.equal(hasOwnRpc(), false);
    assert.equal(localStorage.getItem("ic_rpc_mainnet-beta"), null);
    assert.equal(connect().rpcEndpoint, DEFAULT_RPC);
    assert.equal(reloaded, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLocation === undefined) delete globalThis.location;
    else Object.defineProperty(globalThis, "location", { configurable: true, value: originalLocation });
    setRpc(null);
  }
});

test("collection cellHtml renders Common cleanly instead of undefined and preserves all other tiers", () => {
  const base = {
    index: 1,
    minted: true,
    asset: "Asset111111111111111111111111111111111111111",
    owner: "Owner111111111111111111111111111111111111111",
    inscriptionSig: "Sig11111111111111111111111111111111111111111",
  };

  const commonHtml = cellHtml({ ...base, rarity: { tier: "common" } });
  assert.match(commonHtml, /<span class="icell-tag">Common<\/span>/);
  assert.match(commonHtml, /<span class="icell-st">Common<\/span>/);
  assert.equal(commonHtml.includes("undefined"), false);

  for (const [tier, expected] of [["legendary", "Legendary"], ["epic", "EPIC"], ["rare", "RARE"]]) {
    const html = cellHtml({ ...base, rarity: { tier } });
    assert.match(html, new RegExp(`<span class="icell-tag">${expected}<\\/span>`));
    assert.match(html, new RegExp(`<span class="icell-st">${expected}<\\/span>`));
    assert.equal(html.includes("undefined"), false);
  }

  const tierlessHtml = cellHtml({ ...base, rarity: null });
  assert.equal(tierlessHtml.includes("icell-tag"), false);
  assert.match(tierlessHtml, /<span class="icell-st">minted<\/span>/);
  assert.equal(tierlessHtml.includes("undefined"), false);

  const customTierHtml = cellHtml({ ...base, rarity: { tier: "mythic" } });
  assert.match(customTierHtml, /<span class="icell-tag">mythic<\/span>/);
  assert.match(customTierHtml, /<span class="icell-st">mythic<\/span>/);
  assert.equal(customTierHtml.includes("undefined"), false);

  const unmintedHtml = cellHtml({ index: 5, minted: false }, { logo: "https://example.com/cover.png" });
  assert.match(unmintedHtml, /<span class="icell-st">available<\/span>/);
  assert.equal(unmintedHtml.includes("undefined"), false);
});
