import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, mock } from "node:test";

// Stub browser import-map SDK specifiers when running directly under Node
// without external dependencies (matches burner-rent.test.mjs & tokens-resilience.test.mjs).
const bnStub = `
export default class BN {
  constructor(v = 0) { this.n = BigInt(String(v)); }
  toString() { return this.n.toString(); }
  isZero() { return this.n === 0n; }
  lten(x) { return this.n <= BigInt(x); }
  bitLength() { return this.n === 0n ? 0 : this.n.toString(2).length; }
}
`;

const web3Stub = `
let nextKey = 1;
export class PublicKey {
  constructor(v) { this.v = String(v); }
  toBase58() { return this.v; }
  toBytes() { return new Uint8Array([1]); }
  equals(o) { return Boolean(o && o.toBase58() === this.v); }
  static findProgramAddressSync(seeds) { return [new PublicKey("pda_" + seeds.length)]; }
}
export class Keypair {
  constructor(pk) { this.publicKey = pk; }
  static generate() { return new Keypair(new PublicKey("Key" + String(nextKey++).padStart(40, "1"))); }
  static fromSeed(s) { return new Keypair(new PublicKey("Seed" + s.length)); }
}
export const ComputeBudgetProgram = { setComputeUnitLimit: (args) => ({ kind: "cu", ...args }) };
export const SystemProgram = { programId: new PublicKey("11111111111111111111111111111111"), transfer: (args) => ({ kind: "transfer", ...args }) };
export class Connection { constructor(url, opts) { this.url = url; this.opts = opts; } }
export class TransactionInstruction { constructor(args) { Object.assign(this, args); } }
export class Transaction {
  add(...ixs) { this.ixs = (this.ixs || []).concat(ixs); return this; }
  sign() {}
  serialize() { return new Uint8Array([1]); }
}
export class TransactionMessage {
  constructor(args) { Object.assign(this, args); }
  compileToV0Message(tables) { return { ...this, tables }; }
}
export class VersionedTransaction {
  constructor(msg) { this.message = msg; }
  sign() {}
  serialize() { return new Uint8Array(200); }
}
`;

const pumpSdkStub = `
import BN from "bn.js";
export class OnlinePumpSdk {
  constructor(connection) { this.connection = connection; }
  async fetchGlobal() { throw new Error("fetchGlobal must be mocked"); }
  async fetchFeeConfig() { return null; }
  async fetchQuoteControl() { return null; }
  async fetchSupportedQuoteMints() { return []; }
}
export const PUMP_SDK = {
  async createV2Instruction(params) { return { kind: "createV2", params }; },
  async buyExactQuoteInV3Instructions(args) { return [{ kind: "buyV3", args }]; },
};
export function newBondingCurve(global, quoteMint, _quoteControl, creatorFeeBps, isHolderReward = false) {
  return {
    virtualTokenReserves: global.initialVirtualTokenReserves,
    virtualQuoteReserves: global.initialVirtualSolReserves,
    realTokenReserves: global.initialRealTokenReserves,
    realQuoteReserves: new BN(0),
    tokenTotalSupply: global.tokenTotalSupply,
    complete: false,
    creator: null,
    isMayhemMode: Boolean(global.mayhemModeEnabled),
    quoteMint,
    creatorFeeBps: creatorFeeBps || new BN(0),
    isHolderReward,
  };
}
export function getBuyV3TokenAmountFromQuoteAmount({ amount }) {
  return amount.isZero() ? new BN(0) : new BN("1000000");
}
`;

const iqSdkStub = `
export const contract = {};
export const constants = {};
export function setRpcUrl() {}
`;

const STUBS = {
  "bn.js": "stub:bn.js",
  "@solana/web3.js": "stub:@solana/web3.js",
  "@pump-fun/pump-sdk": "stub:@pump-fun/pump-sdk",
  "@iqlabs-official/solana-sdk": "stub:@iqlabs-official/solana-sdk",
};
const SOURCES = {
  "stub:bn.js": bnStub,
  "stub:@solana/web3.js": web3Stub,
  "stub:@pump-fun/pump-sdk": pumpSdkStub,
  "stub:@iqlabs-official/solana-sdk": iqSdkStub,
};

registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "@iqlabs-official/solana-sdk") {
      return { url: STUBS[spec], shortCircuit: true };
    }
    if (STUBS[spec]) {
      try { return next(spec, ctx); } catch { return { url: STUBS[spec], shortCircuit: true }; }
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (SOURCES[url]) return { format: "module", source: SOURCES[url], shortCircuit: true };
    return next(url, ctx);
  },
});

const { Keypair } = await import("@solana/web3.js");
const { OnlinePumpSdk, PUMP_SDK } = await import("@pump-fun/pump-sdk");
const { default: BN } = await import("bn.js");
const { launchOnPump, parseQuoteAmount } = await import("../src/chain/launch/pumpfun.js");
const { units } = await import("../src/views/nft/swap.js");
const { tickerChip } = await import("../src/ui/cur.js");

test("parseQuoteAmount rejects multi-dot, lone-dot, negative, scientific, excess-decimal, and >u64 inputs", () => {
  assert.equal(parseQuoteAmount("", 9).toString(), "0");
  assert.equal(parseQuoteAmount("0", 9).toString(), "0");
  assert.equal(parseQuoteAmount("0.5", 9).toString(), "500000000");
  assert.equal(parseQuoteAmount(".25", 8).toString(), "25000000");
  assert.equal(parseQuoteAmount("5.", 8).toString(), "500000000");
  assert.equal(parseQuoteAmount("0.12345678", 8).toString(), "12345678");
  assert.equal(parseQuoteAmount("18446744073.709551615", 9).toString(), "18446744073709551615");

  for (const bad of ["1.2.3", "1.2.abc", ".", "-1", "1e-2", "NaN", "0.5a"]) {
    assert.throws(() => parseQuoteAmount(bad, 8), /must be a number/);
  }
  assert.throws(() => parseQuoteAmount("0.123456789", 8), /more decimal places/);
  assert.throws(() => parseQuoteAmount("18446744073.709551616", 9), /too large/);
});

test("launchOnPump rejects malformed buys before simulation and pins bondingCurve.isMayhemMode=false", async () => {
  const user = Keypair.generate().publicKey;
  let simCalls = 0;
  let capturedCurve = null;

  const mockGlobal = {
    isHolderRewardEnabled: true,
    mayhemModeEnabled: true,
    initialVirtualTokenReserves: new BN("1073000000000000"),
    initialVirtualSolReserves: new BN("30000000000"),
    initialRealTokenReserves: new BN("793100000000000"),
    tokenTotalSupply: new BN("1000000000000000"),
    feeBasisPoints: new BN(95),
    creatorFeeBasisPoints: new BN(5),
    creatorFeeConfigurable: false,
    whitelistedQuoteMints: [],
    poolMigrationFee: new BN("15000000"),
  };

  mock.method(OnlinePumpSdk.prototype, "fetchGlobal", async () => mockGlobal);
  mock.method(OnlinePumpSdk.prototype, "fetchFeeConfig", async () => null);
  mock.method(PUMP_SDK, "buyExactQuoteInV3Instructions", async (args) => {
    capturedCurve = args.bondingCurve;
    return [];
  });

  const connection = {
    getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 100 }),
    getAddressLookupTable: async () => ({ value: null }),
    simulateTransaction: async () => {
      simCalls++;
      return { value: { err: null, logs: [] } };
    },
  };
  const wallet = {
    publicKey: user,
    signAndSendTransaction: async () => { throw new Error("wallet must not open on checkOnly or invalid buy"); },
  };

  try {
    await assert.rejects(
      launchOnPump({ connection, wallet, name: "Orbit", symbol: "ORBT", uri: "https://example.test/m", buy: "1.2.3", checkOnly: true }),
      /must be a number/,
    );
    await assert.rejects(
      launchOnPump({ connection, wallet, name: "Orbit", symbol: "ORBT", uri: "https://example.test/m", buy: ".", checkOnly: true }),
      /must be a number/,
    );
    assert.equal(simCalls, 0);

    await launchOnPump({ connection, wallet, name: "Orbit", symbol: "ORBT", uri: "https://example.test/m", buy: "0.01", checkOnly: true });
    assert.equal(simCalls, 1);
    assert.ok(capturedCurve);
    assert.equal(capturedCurve.isMayhemMode, false);
    assert.equal(capturedCurve.creator.toBase58(), user.toBase58());
  } finally {
    mock.restoreAll();
  }
});

test("swap units preserves full 8-decimal precision without rounding shortfalls down", () => {
  assert.equal(units(12345640, 8), "0.1234564");
  assert.equal(units(40, 8), "0.0000004");
  assert.equal(units(40n, 8), "0.0000004");
  assert.equal(units(100000000, 8), "1");
  assert.equal(units(0, 8), "0");
  assert.equal(units(-500, 8), "0");
  assert.equal(units(1250000, 6), "1.25");
});

test("tickerChip handles both relative and absolute icon URLs cleanly", () => {
  const rel = tickerChip({ symbol: "NVDAx", issuer: "Backpack Securities", icon: "/icons/nvda.png" });
  assert.ok(rel.includes("url('https://nft.iqlabs.dev/icons/nvda.png')"));

  const abs = tickerChip({ symbol: "NVDAx", issuer: "Backpack Securities", icon: "https://cdn.example/nvda.png" });
  assert.ok(abs.includes("url('https://cdn.example/nvda.png')"));
  assert.ok(!abs.includes("nft.iqlabs.devhttps://"));
});
