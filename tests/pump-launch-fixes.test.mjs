import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test, mock } from "node:test";
import { Keypair } from "@solana/web3.js";
import { OnlinePumpSdk, PUMP_SDK } from "@pump-fun/pump-sdk";
import BN from "bn.js";

// burner.js imports @iqlabs-official/solana-sdk (browser importmap CDN) for
// getAccountRent; pumpfun.js only uses confirmOrCheck.
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "@iqlabs-official/solana-sdk") {
      return { url: "data:text/javascript,export const contract={};export const constants={};export function setRpcUrl(){}", shortCircuit: true };
    }
    return next(spec, ctx);
  },
});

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
