import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Stub browser import-map SDK specifiers so gateway.js and evm.js can be tested
// directly under Node without external dependencies.
const solSdkStub =
  "export const contract = { createInstructionBuilder: () => ({ programId: 'prog' }), getDbRootPda: () => ({ toBase58: () => 'dbRoot' }), getTablePda: (_r, seed) => ({ toBase58: () => 'table_' + seed }), getUserInventoryPda: () => ({ toBase58: () => 'inv' }) };\n" +
  "export const writer = {};\n" +
  "export const utils = { toSeedBytes: (s) => s };\n";
const evmSdkStub =
  "export function setNetwork() {}\n" +
  "export const writer = {};\n";
const ethersStub =
  "export class BrowserProvider {}\n" +
  "export class JsonRpcProvider {}\n" +
  "export class Wallet {}\n" +
  "export const formatEther = () => '0';\n" +
  "export const parseEther = () => 0n;\n" +
  "export const keccak256 = () => '0x0';\n" +
  "export const toUtf8Bytes = (s) => new TextEncoder().encode(s);\n";
const burnerStub =
  "export function estimateCost() { return { total: 0 }; }\n" +
  "export async function getAccountRent() { return 0; }\n" +
  "export async function topUp() {}\n" +
  "export async function sweep() {}\n";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@iqlabs-official/solana-sdk") return { url: "stub:solana-sdk", shortCircuit: true };
    if (specifier === "@iqlabs-official/ethereum-sdk") return { url: "stub:ethereum-sdk", shortCircuit: true };
    if (specifier === "ethers") return { url: "stub:ethers", shortCircuit: true };
    if (specifier === "./burner.js" && context.parentURL.endsWith("/src/chain/feed.js")) {
      return { url: "stub:burner", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:solana-sdk") return { format: "module", source: solSdkStub, shortCircuit: true };
    if (url === "stub:ethereum-sdk") return { format: "module", source: evmSdkStub, shortCircuit: true };
    if (url === "stub:ethers") return { format: "module", source: ethersStub, shortCircuit: true };
    if (url === "stub:burner") return { format: "module", source: burnerStub, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const originalFetch = globalThis.fetch;
globalThis.window ??= { addEventListener() {}, dispatchEvent() {} };

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("readTokens keeps earlier pages on later failures, caps pages, and guards cursor loops", async () => {
  const { readTokens } = await import("../src/services/gateway.js");

  // Page 1 succeeds, page 2 fails -> keep page 1 rows.
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return jsonResponse({
        rows: [{ mint: "MintA", symbol: "A", at: 200 }],
        nextCursor: "cur-1",
      });
    }
    return new Response("bad gateway", { status: 502 });
  };
  try {
    const rows = await readTokens();
    assert.equal(calls, 2);
    assert.deepEqual(rows.map((r) => r.mint), ["MintA"]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Repeated nextCursor stops immediately.
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({
      rows: [{ mint: "Mint" + calls, symbol: "M" + calls, at: 100 }],
      nextCursor: "stuck-cursor",
    });
  };
  try {
    const rows = await readTokens(10);
    assert.equal(calls, 2);
    assert.deepEqual(rows.map((r) => r.mint), ["Mint1", "Mint2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Respects maxPages cap.
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({
      rows: [{ mint: "Cap" + calls, symbol: "C" + calls, at: 100 }],
      nextCursor: "cur-" + calls,
    });
  };
  try {
    const rows = await readTokens(3);
    assert.equal(calls, 3);
    assert.equal(rows.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Page 1 failure still rejects when no rows were loaded.
  globalThis.fetch = async () => new Response("error", { status: 503 });
  try {
    await assert.rejects(() => readTokens(), /gateway 503/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("readEvmTokens keeps earlier pages on later failures and guards cursor loops", async () => {
  const { readEvmTokens } = await import("../src/chain/evm.js");

  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return jsonResponse({
        rows: [{ mint: "0xAAA", symbol: "A", at: 200, __txHash: "0x1" }],
        nextCursor: "evm-cur-1",
      });
    }
    return new Response("upstream timeout", { status: 504 });
  };
  try {
    const rows = await readEvmTokens("robinhood");
    assert.equal(calls, 2);
    assert.deepEqual(rows.map((r) => r.mint), ["0xAAA"]);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Repeated cursor guard.
  calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({
      rows: [{ mint: "0x" + calls, symbol: "E" + calls, at: 100 }],
      nextCursor: "same-cursor",
    });
  };
  try {
    const rows = await readEvmTokens("bsc", 10);
    assert.equal(calls, 2);
    assert.equal(rows.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
