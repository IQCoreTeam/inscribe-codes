import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Shared test harness state read by stubbed browser-CDN modules.
const harness = {
  // Mirrors @iqlabs-official/ethereum-sdk@0.4.5: fee cache keyed ONLY by
  // contract address (shared by robinhood and bsc), NOT cleared by setNetwork().
  sdkNetwork: "sepolia",
  sdkRpc: null,
  sdkFeeCache: new Map(),
  clearFeeCacheCalls: 0,
  sdkBasicFeeCalls: 0,
  sdkLinkedFeeCalls: 0,
  codeInCalls: [],
  chainOnChainFees: {
    sepolia: { basic: 100000000000000n, linked: 200000000000000n },
    robinhood: { basic: 120000000000000n, linked: 360000000000000n },
    bsc: { basic: 500000000000000n, linked: 1500000000000000n },
  },
  rpcCallHandler: null,
  rpcCalls: [],
  signer: null,
  injectedProvider: null,
};
globalThis.__bnbFlapHarness = harness;
globalThis.window ??= { addEventListener() {}, dispatchEvent() {} };

const solSdkStub = `
  export const contract = {
    createInstructionBuilder: () => ({ programId: "prog" }),
    getDbRootPda: () => ({ toBase58: () => "dbRoot" }),
    getTablePda: (_r, seed) => ({ toBase58: () => "table_" + seed }),
    getUserInventoryPda: () => ({ toBase58: () => "inv" }),
  };
  export const constants = { CODE_ACCOUNT_SPACE: 4215, USER_INVENTORY_SPACE: 4213 };
  export const writer = {};
  export const utils = { toSeedBytes: (s) => s };
  export function setRpcUrl() {}
`;

const web3Stub = `
  export class Keypair {}
  export class PublicKey { constructor(v) { this.v = String(v); } toBase58() { return this.v; } }
  export class Connection { constructor(url) { this.url = url; } }
  export const SystemProgram = { programId: "sys", transfer: (a) => a };
  export class Transaction {}
  export class TransactionInstruction {}
`;

const evmSdkStub = `
  const h = globalThis.__bnbFlapHarness;
  const NETWORKS = {
    sepolia: { chainId: 11155111, contractAddress: "0x246A08D9fdD9b3990A88eD1f2DF1A87239839F07" },
    robinhood: { chainId: 4663, contractAddress: "0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223" },
    bsc: { chainId: 56, contractAddress: "0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223" },
  };
  export const contract = { NETWORKS, getContractAddress: () => NETWORKS[h.sdkNetwork].contractAddress };
  export function setNetwork(network, rpc) {
    if (!NETWORKS[network]) throw new Error("Unknown network mode: " + network);
    h.sdkNetwork = network;
    h.sdkRpc = rpc;
  }
  export function getNetwork() { return h.sdkNetwork; }
  function resolveFee(isLinked) {
    const addr = NETWORKS[h.sdkNetwork].contractAddress;
    if (!h.sdkFeeCache.has(addr)) {
      h.sdkFeeCache.set(addr, { ...h.chainOnChainFees[h.sdkNetwork] });
    }
    const cached = h.sdkFeeCache.get(addr);
    return isLinked ? cached.linked : cached.basic;
  }
  export const utils = {
    clearFeeCache() { h.clearFeeCacheCalls++; h.sdkFeeCache.clear(); },
    async getBasicFee() { h.sdkBasicFeeCalls++; return resolveFee(false); },
    async getLinkedListFee() { h.sdkLinkedFeeCalls++; return resolveFee(true); },
  };
  export const writer = {
    async codeIn(_signer, payload) {
      const bytes = new TextEncoder().encode(String(payload)).length;
      const feeWei = resolveFee(bytes > 700);
      h.codeInCalls.push({ network: h.sdkNetwork, bytes, feeWei });
      return "0x" + "a".repeat(64);
    },
    async writeRow(_signer, _root, _table, payload) {
      const bytes = new TextEncoder().encode(String(payload)).length;
      resolveFee(bytes > 700);
      return "0x" + "b".repeat(64);
    },
  };
`;

const ethersStub = `
  const h = globalThis.__bnbFlapHarness;
  const SELECTORS = {
    "basicFee()": "0xb6aeecf1",
    "linkedListFee()": "0x52d170fb",
  };
  export const ZeroAddress = "0x0000000000000000000000000000000000000000";
  export const ZeroHash = "0x" + "0".repeat(64);
  export function toUtf8Bytes(s) { return new TextEncoder().encode(String(s)); }
  export function keccak256(v) {
    if (v instanceof Uint8Array) {
      if (v.length === 85) return "0x" + "1".repeat(60) + "8888";
      const txt = new TextDecoder().decode(v);
      if (SELECTORS[txt]) return SELECTORS[txt] + "0".repeat(56);
    }
    return "0x" + "2".repeat(64);
  }
  export function getBytes(hex) {
    const clean = String(hex).replace(/^0x/, "");
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  export function hexlify(bytes) {
    return "0x" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  export function getAddress(a) { return String(a); }
  export function getCreate2Address() { return "0x0000000000000000000000000000000000008888"; }
  export function parseEther(str) {
    const raw = String(str).trim();
    const [whole, frac = ""] = raw.split(".");
    if (!/^\\d*$/.test(whole) || !/^\\d*$/.test(frac) || frac.length > 18) throw new Error("invalid ether value: " + str);
    return BigInt((whole || "0") + frac.padEnd(18, "0"));
  }
  export function formatEther(wei) {
    const v = BigInt(wei);
    const whole = v / 10n ** 18n;
    const frac = (v % 10n ** 18n).toString().padStart(18, "0").replace(/0+$/, "");
    return frac ? whole + "." + frac : String(whole);
  }
  export class AbiCoder {
    static defaultAbiCoder() {
      return {
        decode(_types, data) {
          const hex = String(data).replace(/^0x/, "");
          const len = parseInt(hex.slice(64, 128), 16);
          const bytes = getBytes("0x" + hex.slice(128, 128 + len * 2));
          return [new TextDecoder().decode(bytes)];
        },
      };
    }
  }
  export class Interface {
    constructor() {}
    encodeFunctionData(fn, args) { return "0xdeadbeef:" + fn + ":" + JSON.stringify(args, (_k, v) => (typeof v === "bigint" ? v.toString() : v)); }
    parseError(data) {
      if (data === "0x82b42900") return { name: "FeatureDisabled", args: [] };
      return null;
    }
    parseLog() { return null; }
  }
  export class BrowserProvider {
    async getSigner() { return h.signer; }
  }
  export class JsonRpcProvider {
    constructor(url, chainId) { this.url = url; this.chainId = chainId; }
    async call(req) {
      h.rpcCalls.push({ url: this.url, chainId: this.chainId, to: req.to, data: req.data });
      if (!h.rpcCallHandler) throw new Error("no rpc handler");
      return h.rpcCallHandler({ url: this.url, chainId: this.chainId, to: req.to, data: req.data });
    }
  }
  export class Wallet {}
`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@iqlabs-official/solana-sdk") return { url: "stub:solana-sdk", shortCircuit: true };
    if (specifier === "@solana/web3.js") return { url: "stub:web3", shortCircuit: true };
    if (specifier === "@iqlabs-official/ethereum-sdk") return { url: "stub:ethereum-sdk", shortCircuit: true };
    if (specifier === "ethers") return { url: "stub:ethers", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:solana-sdk") return { format: "module", source: solSdkStub, shortCircuit: true };
    if (url === "stub:web3") return { format: "module", source: web3Stub, shortCircuit: true };
    if (url === "stub:ethereum-sdk") return { format: "module", source: evmSdkStub, shortCircuit: true };
    if (url === "stub:ethers") return { format: "module", source: ethersStub, shortCircuit: true };
    return nextLoad(url, context);
  },
});

const evm = await import("../src/chain/evm.js");
const flap = await import("../src/chain/launch/flap.js");
const board = await import("../src/views/token/board.js");

const encodeUint256 = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");
const flushMicrotasks = () => new Promise((r) => setTimeout(r, 10));

function mockWalletFor(network, { address = "0x1111111111111111111111111111111111111111", balance = 10n ** 18n, call = async () => "0x", sendTransaction } = {}) {
  const chainId = evm.EVM_CHAINS[network].chainId;
  const eth = {
    isMetaMask: true,
    async request({ method }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [address];
      if (method === "eth_chainId") return chainId;
      if (method === "wallet_switchEthereumChain") return null;
      throw new Error("unexpected method: " + method);
    },
  };
  globalThis.window.ethereum = eth;
  harness.signer = {
    address,
    async getAddress() { return address; },
    provider: {
      async getBalance() { return balance; },
      call,
    },
    sendTransaction: sendTransaction || (async () => { throw new Error("sendTransaction should not be called"); }),
  };
}

test("fix #1a: switching EVM networks clears SDK fee cache so Robinhood and BSC never poison each other", async () => {
  harness.clearFeeCacheCalls = 0;
  harness.codeInCalls = [];
  harness.sdkFeeCache.clear();

  // Connect + write on Robinhood: populates shared 0x88af59... cache with 0.00012 ETH.
  mockWalletFor("robinhood");
  await evm.connectEvm({ network: "robinhood" });
  const clearsAfterHood = harness.clearFeeCacheCalls;
  assert.equal(clearsAfterHood, 1);

  await evm.inscribeEvmMeta({ network: "robinhood", json: '{"small":true}', who: harness.signer.address });
  assert.equal(harness.codeInCalls.at(-1).feeWei, 120000000000000n);
  // Staying on the same network does not needlessly wipe the cache.
  assert.equal(harness.clearFeeCacheCalls, clearsAfterHood);

  // Switch Robinhood -> BSC: must clear fee cache and resolve BSC 0.0015 BNB (>700 B), not Robinhood 0.00036.
  mockWalletFor("bsc");
  await evm.connectEvm({ network: "bsc" });
  assert.equal(harness.clearFeeCacheCalls, clearsAfterHood + 1);

  await evm.inscribeEvmMeta({ network: "bsc", json: "x".repeat(900), who: harness.signer.address });
  assert.equal(harness.codeInCalls.at(-1).feeWei, 1500000000000000n);

  // Switch BSC -> Robinhood: must clear fee cache and resolve Robinhood 0.00012 ETH, not BSC 0.0005.
  mockWalletFor("robinhood");
  await evm.connectEvm({ network: "robinhood" });
  assert.equal(harness.clearFeeCacheCalls, clearsAfterHood + 2);

  await evm.inscribeEvmMeta({ network: "robinhood", json: '{"small":true}', who: harness.signer.address });
  assert.equal(harness.codeInCalls.at(-1).feeWei, 120000000000000n);
});

test("fix #1b: fees(network) queries chain RPC directly without sepolia leak and retries after failure", async () => {
  harness.rpcCalls = [];
  harness.sdkBasicFeeCalls = 0;
  harness.sdkLinkedFeeCalls = 0;
  harness.sdkNetwork = "sepolia";

  // Transient failure first: must keep fallback fees and allow retry.
  let bscAttempts = 0;
  harness.rpcCallHandler = async ({ chainId, data }) => {
    if (chainId === 56) {
      bscAttempts++;
      if (bscAttempts <= 2) throw new Error("rpc timeout");
      return data === "0xb6aeecf1" ? encodeUint256(600000000000000n) : encodeUint256(1800000000000000n);
    }
    if (chainId === 4663) {
      return data === "0xb6aeecf1" ? encodeUint256(120000000000000n) : encodeUint256(360000000000000n);
    }
    throw new Error("unexpected chainId: " + chainId);
  };

  // First call on BSC fails -> fallback remains 0.0005 / 0.0015 BNB.
  assert.equal(evm.evmWriteFee("bsc", 100), 500000000000000n);
  await flushMicrotasks();
  assert.equal(evm.EVM_CHAINS.bsc.fees.basic, 0.0005);

  // Second call retries -> succeeds and updates BSC fees to 0.0006 / 0.0018 BNB.
  evm.estimateEvmCost("bsc", 900);
  await flushMicrotasks();
  assert.equal(evm.EVM_CHAINS.bsc.fees.basic, 0.0006);
  assert.equal(evm.EVM_CHAINS.bsc.fees.linked, 0.0018);
  assert.equal(evm.evmWriteFee("bsc", 900), 1800000000000000n);

  // Third call after success uses cached chain fees (no extra RPC calls).
  const callsAfterSuccess = harness.rpcCalls.length;
  evm.estimateEvmCost("bsc", 100);
  await flushMicrotasks();
  assert.equal(harness.rpcCalls.length, callsAfterSuccess);

  // Never called sdk.utils.getBasicFee / getLinkedListFee and never queried Sepolia contract.
  assert.equal(harness.sdkBasicFeeCalls, 0);
  assert.equal(harness.sdkLinkedFeeCalls, 0);
  assert.ok(harness.rpcCalls.every((c) => c.to === "0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223"));

  // Restore default BSC fee values so later tests see standard 0.0005 / 0.0015 BNB.
  evm.EVM_CHAINS.bsc.fees = { basic: 0.0005, linked: 0.0015 };
});

test("fix #2: bnbInfo unwraps gateway /data envelope and falls back cleanly on invalid payloads", async () => {
  const originalFetch = globalThis.fetch;
  const meta = {
    name: "FlapCoin",
    symbol: "FLAP",
    description: "Inscribed on BSC.",
    website: "https://example.com",
    twitter: "https://x.com/flapcoin",
    external_url: "https://gateway.iqlabs.dev/render/0xsrc?network=bsc",
    attributes: [
      { trait_type: "inscription tx", value: "0xsrc" },
      { trait_type: "storage", value: "fully on-chain (bsc code-in)" },
    ],
  };

  try {
    // 1. Gateway /data envelope { data: "<json string>", metadata, txHash, ... }
    globalThis.fetch = async (url) => {
      assert.equal(url, "https://gateway.iqlabs.dev/data/0xmeta?network=bsc");
      return new Response(JSON.stringify({
        data: JSON.stringify(meta),
        metadata: { filename: "metadata.json" },
        txHash: "0xmeta",
        signer: "0x1111",
        blockTime: 1700000000,
        blockNumber: 123,
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const unwrapped = await board.bnbInfo({ mint: "0xmint", src: "0xsrc", meta: "0xmeta" });
    assert.equal(unwrapped.description, "Inscribed on BSC.");
    assert.equal(unwrapped.website, "https://example.com");
    assert.equal(unwrapped.twitter, "https://x.com/flapcoin");
    assert.equal(unwrapped.external, "https://gateway.iqlabs.dev/render/0xsrc?network=bsc");
    assert.deepEqual(unwrapped.attributes, [
      ["inscription tx", "0xsrc"],
      ["storage", "fully on-chain (bsc code-in)"],
      ["metadata inscription", "0xmeta", "https://gateway.iqlabs.dev/data/0xmeta?network=bsc"],
    ]);

    // 2. Direct unwrapped JSON metadata still works.
    globalThis.fetch = async () => new Response(JSON.stringify(meta), { status: 200 });
    const direct = await board.bnbInfo({ mint: "0xmint", src: "0xsrc", meta: "0xmeta" });
    assert.equal(direct.description, "Inscribed on BSC.");

    // 3. Corrupted string inside data falls back cleanly.
    globalThis.fetch = async () => new Response(JSON.stringify({ data: "{not json" }), { status: 200 });
    const badJson = await board.bnbInfo({ mint: "0xmint", src: "0xsrc", meta: "0xmeta" });
    assert.deepEqual(badJson, { description: "", attributes: [["inscription tx", "0xsrc"]] });

    // 4. Non-object JSON inside data falls back cleanly.
    globalThis.fetch = async () => new Response(JSON.stringify({ data: "123" }), { status: 200 });
    const nonObj = await board.bnbInfo({ mint: "0xmint", src: "0xsrc", meta: "0xmeta" });
    assert.deepEqual(nonObj, { description: "", attributes: [["inscription tx", "0xsrc"]] });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fix #3a: parseBnb and launchOnFlap checkOnly simulate without sending a tx", async () => {
  assert.equal(flap.parseBnb("0"), 0n);
  assert.equal(flap.parseBnb(""), 0n);
  assert.equal(flap.parseBnb(null), 0n);
  assert.equal(flap.parseBnb("0.01"), 10000000000000000n);
  assert.throws(() => flap.parseBnb("abc"), /must be a number/);
  assert.throws(() => flap.parseBnb("-0.1"), /must be a number/);
  assert.throws(() => flap.parseBnb("."), /must be a number/);
  assert.throws(() => flap.parseBnb("0." + "1".repeat(19)), /more than 18 decimal/);

  let sent = 0;
  let calls = 0;
  const okSigner = {
    async getAddress() { return "0x1111111111111111111111111111111111111111"; },
    provider: { async call() { calls++; return "0x"; } },
    async sendTransaction() { sent++; throw new Error("must not send"); },
  };

  // Invalid buy rejects before eth_call.
  await assert.rejects(
    flap.launchOnFlap({ signer: okSigner, name: "Coin", symbol: "COIN", meta: "ipfs://x", buy: "bad", checkOnly: true }),
    /must be a number/,
  );
  assert.equal(calls, 0);
  assert.equal(sent, 0);

  // checkOnly runs eth_call and returns null without sending.
  const out = await flap.launchOnFlap({ signer: okSigner, name: "Coin", symbol: "COIN", meta: "ipfs://x", buy: "0.01", checkOnly: true });
  assert.equal(out, null);
  assert.equal(calls, 1);
  assert.equal(sent, 0);

  // Reverted eth_call throws with decoded wouldFail and never sends.
  const revertSigner = {
    ...okSigner,
    provider: { async call() { throw { data: "0x82b42900" }; } },
  };
  await assert.rejects(
    flap.launchOnFlap({ signer: revertSigner, name: "Coin", symbol: "COIN", meta: "ipfs://x", buy: "0", checkOnly: true }),
    (err) => err.wouldFail === "FeatureDisabled",
  );
  assert.equal(sent, 0);
});

test("fix #3b: checkBnbLaunch validates buy, BNB balance vs buy + metadata fee, and eth_call before any write", async () => {
  harness.codeInCalls = [];
  const bigMeta = JSON.stringify({ name: "Test", symbol: "TST", description: "a".repeat(900) });
  const smallMeta = JSON.stringify({ name: "Test", symbol: "TST" });
  let ethCalls = 0;
  let sends = 0;

  // 1. Invalid buy fails before balance check, eth_call, or any metadata write.
  let balChecks = 0;
  mockWalletFor("bsc", {
    balance: 10n ** 18n,
    call: async () => { ethCalls++; return "0x"; },
    sendTransaction: async () => { sends++; },
  });
  harness.signer.provider.getBalance = async () => { balChecks++; return 10n ** 18n; };
  await evm.connectEvm({ network: "bsc" });

  await assert.rejects(
    board.checkBnbLaunch({ name: "Test", symbol: "TST", buy: "nope", metaJson: bigMeta }),
    /must be a number/,
  );
  assert.equal(balChecks, 0);
  assert.equal(ethCalls, 0);
  assert.equal(harness.codeInCalls.length, 0);

  // 2. Balance covers buy (0.01 BNB) alone but NOT buy + linkedList metadata fee (0.0115 BNB): fails with wouldFail before eth_call.
  mockWalletFor("bsc", {
    balance: 10000000000000000n, // 0.01 BNB
    call: async () => { ethCalls++; return "0x"; },
    sendTransaction: async () => { sends++; },
  });
  await evm.connectEvm({ network: "bsc" });
  await assert.rejects(
    board.checkBnbLaunch({ name: "Test", symbol: "TST", buy: "0.01", metaJson: bigMeta }),
    (err) => typeof err.wouldFail === "string" && /not enough BNB/i.test(err.wouldFail),
  );
  assert.equal(ethCalls, 0);
  assert.equal(sends, 0);
  assert.equal(harness.codeInCalls.length, 0);

  // 3. Same 0.01 BNB balance with hasMeta=true and buy=0.005 passes balance check and runs eth_call.
  await board.checkBnbLaunch({ name: "Test", symbol: "TST", buy: "0.005", metaJson: bigMeta, hasMeta: true });
  assert.equal(ethCalls, 1);
  assert.equal(sends, 0);
  assert.equal(harness.codeInCalls.length, 0);

  // 4. Inline metadata (<=700 B) uses 0.0005 BNB fee: 0.0004 BNB fails, 0.001 BNB passes.
  mockWalletFor("bsc", { balance: 400000000000000n, call: async () => { ethCalls++; return "0x"; } });
  await evm.connectEvm({ network: "bsc" });
  await assert.rejects(
    board.checkBnbLaunch({ name: "Test", symbol: "TST", buy: "0", metaJson: smallMeta }),
    (err) => typeof err.wouldFail === "string" && /not enough BNB/i.test(err.wouldFail),
  );

  mockWalletFor("bsc", { balance: 1000000000000000n, call: async () => { ethCalls++; return "0x"; } });
  await evm.connectEvm({ network: "bsc" });
  await board.checkBnbLaunch({ name: "Test", symbol: "TST", buy: "0", metaJson: smallMeta });
  assert.equal(ethCalls, 2);

  // 5. Sufficient balance but Portal eth_call reverts: throws wouldFail without sending or inscribing metadata.
  mockWalletFor("bsc", {
    balance: 10n ** 18n,
    call: async () => { throw { data: "0x82b42900" }; },
    sendTransaction: async () => { sends++; },
  });
  await evm.connectEvm({ network: "bsc" });
  await assert.rejects(
    board.checkBnbLaunch({ name: "Test", symbol: "TST", buy: "0.01", metaJson: bigMeta }),
    (err) => err.wouldFail === "FeatureDisabled",
  );
  assert.equal(sends, 0);
  assert.equal(harness.codeInCalls.length, 0);
});
