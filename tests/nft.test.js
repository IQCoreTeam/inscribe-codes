import { beforeEach, expect, mock, test } from "bun:test";

// Minimal in-memory localStorage for Node/Bun tests.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => { store.clear(); },
};

// Minimal mocks for browser-importmap Solana dependencies so src/chain/nft.js
// can be tested directly without npm dependencies.
class FakePublicKey {
  constructor(v) { this.v = typeof v === "string" ? v : v.toBase58(); }
  toBase58() { return this.v; }
  equals(other) { return this.v === other.toBase58(); }
}
class FakeTransaction {
  constructor(opts = {}) { Object.assign(this, opts); this.ixs = []; }
  add(...ixs) { this.ixs.push(...ixs); return this; }
  sign() {}
  serialize() { return new Uint8Array([1, 2, 3]); }
}
mock.module("@solana/web3.js", () => ({
  PublicKey: FakePublicKey,
  Keypair: { generate: () => ({ publicKey: new FakePublicKey("asset-pk"), secretKey: new Uint8Array(64) }) },
  SystemProgram: { transfer: (p) => ({ kind: "transfer", ...p }) },
  Transaction: FakeTransaction,
}));
mock.module("@iqlabs-official/solana-sdk", () => ({
  writer: { codeIn: async () => "meta-sig" },
  contract: {
    PROGRAM_ID: new FakePublicKey("code-in"),
    getCodeAccountPda: () => new FakePublicKey("code-pda"),
    getUserInventoryPda: () => new FakePublicKey("inv-pda"),
    getUserPda: () => new FakePublicKey("user-pda"),
  },
  constants: { CODE_ACCOUNT_SPACE: 100, USER_INVENTORY_SPACE: 100 },
}));
mock.module("../src/chain/token.js", () => ({
  ataOf: () => new FakePublicKey("ata"),
  createAtaIx: () => ({ kind: "createAta" }),
  transferIx: () => ({ kind: "tokTransfer" }),
  tokenBalance: async () => 0,
  mintDecimals: async () => 6,
}));
mock.module("../src/chain/feed.js", () => ({
  writeFeedRow: async () => "img-sig",
  feedTablePda: () => new FakePublicKey("feed-table"),
}));
mock.module("../src/services/gateway.js", () => ({
  notify: async () => {},
  imgUrl: (c) => "https://gw/img/" + c,
  posterUrl: (c) => "https://gw/poster/" + c,
  mediaUrl: (c) => "https://gw/media/" + c,
  lockedCardUrl: (c) => "https://gw/locked/" + c,
}));

let topUpCalls = 0;
mock.module("../src/chain/burner.js", () => ({
  TOKEN_ACCOUNT_RENT: 3_000_000,
  estimateCost: (bytes, opts = {}) => ({ total: bytes + (opts.accountRent ?? 1000) }),
  getAccountRent: async () => 0,
  topUp: async () => { topUpCalls++; },
  sweep: async () => 0,
  confirmOrCheck: async () => true,
}));

const { mintBudget, mint, pendingMint } = await import("../src/chain/nft.js");

beforeEach(() => {
  store.clear();
  topUpCalls = 0;
});

test("mintBudget does not double-count the mandatory SOL deposit on paid SOL collections", () => {
  const freeSol = mintBudget({ priceLamports: 0, depositLamports: 0 }, 0);
  const paidSol = mintBudget({ priceLamports: 50_000_000, depositLamports: 14_000_000 }, 0);
  const smallPaidSol = mintBudget({ priceLamports: 10_000_000, depositLamports: 10_000_000 }, 0);

  // Paid SOL delta over free SOL must be price + 5% fee, never deposit + price + 5% fee.
  expect(paidSol - freeSol).toBe(50_000_000 + 2_500_000);
  expect(smallPaidSol - freeSol).toBe(10_000_000 + 500_000);

  // Paid SPL budgets 2 * TOKEN_ACCOUNT_RENT; free SPL budgets 0 extra rent.
  const nvda = { symbol: "NVDA", mint: "nvda-mint", decimals: 6 };
  const paidSpl = mintBudget({ priceLamports: 1_000_000, depositLamports: 0, currency: nvda }, 0);
  const freeSpl = mintBudget({ priceLamports: 0, depositLamports: 0, currency: nvda }, 0);
  expect(paidSpl - freeSol).toBe(6_000_000);
  expect(freeSpl - freeSol).toBe(0);
});

test("mint pre-checks live phase and aborts before funding or sending a non-refundable deposit", async () => {
  let sentTxs = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: "bh", lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => { sentTxs++; return "dep-sig"; },
  };
  const wallet = { publicKey: new FakePublicKey("wallet-1") };
  const burner = { publicKey: new FakePublicKey("burner-1") };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/c/closed-col/phase")) {
      return new Response(JSON.stringify({ open: false, reason: "no open mint phase right now" }), { status: 200 });
    }
    throw new Error("unexpected fetch " + url);
  };

  try {
    await expect(
      mint({
        connection,
        wallet,
        burner,
        slug: "closed-col",
        collection: { slug: "closed-col", priceLamports: 50_000_000, depositLamports: 14_000_000, treasury: "treasury-1" },
      })
    ).rejects.toThrow(/no open mint phase/);
    expect(topUpCalls).toBe(0);
    expect(sentTxs).toBe(0);
    expect(pendingMint("closed-col")).toBeNull();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("mint aborts before deposit if phase price rises after funding", async () => {
  let sentTxs = 0;
  let phaseHits = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: "bh", lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => { sentTxs++; return "dep-sig"; },
  };
  const wallet = { publicKey: new FakePublicKey("wallet-1") };
  const burner = { publicKey: new FakePublicKey("burner-1") };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/c/price-bump/phase")) {
      phaseHits++;
      const price = phaseHits === 1 ? 50_000_000 : 100_000_000;
      return new Response(JSON.stringify({ open: true, priceLamports: price, depositLamports: 14_000_000, treasury: "treasury-1" }), { status: 200 });
    }
    throw new Error("unexpected fetch " + url);
  };

  try {
    await expect(
      mint({
        connection,
        wallet,
        burner,
        slug: "price-bump",
        collection: { slug: "price-bump", priceLamports: 50_000_000, depositLamports: 14_000_000, treasury: "treasury-1" },
      })
    ).rejects.toThrow(/mint price changed/);
    expect(topUpCalls).toBe(1);
    expect(sentTxs).toBe(0);
    expect(pendingMint("price-bump")?.funded).toBeUndefined();
    expect(pendingMint("price-bump")?.depositSig).toBeUndefined();
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("reserve 400 and 403 clear stale depositSig in localStorage while transient 404 keeps it", async () => {
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: "bh", lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => "dep-sig-1",
  };
  const wallet = { publicKey: new FakePublicKey("wallet-1") };
  const burner = { publicKey: new FakePublicKey("burner-1") };
  const col = { slug: "stale-dep", priceLamports: 50_000_000, depositLamports: 14_000_000, treasury: "treasury-1" };

  const origFetch = globalThis.fetch;
  try {
    for (const status of [400, 403, 409]) {
      store.clear();
      localStorage.setItem("ic_nft_mint_stale-dep", JSON.stringify({
        wallet: "wallet-1",
        burner: "burner-1",
        funded: true,
        depositSig: "old-bad-sig",
      }));
      globalThis.fetch = async (url) => {
        if (String(url).endsWith("/c/stale-dep/reserve")) {
          return new Response(JSON.stringify({ error: "rejected " + status }), { status });
        }
        throw new Error("unexpected fetch " + url);
      };
      await expect(mint({ connection, wallet, burner, slug: "stale-dep", collection: col })).rejects.toThrow("rejected " + status);
      expect(pendingMint("stale-dep")).toBeNull();
    }

    // Transient 404 (RPC lag) must preserve depositSig so Resume does not double-pay.
    store.clear();
    localStorage.setItem("ic_nft_mint_stale-dep", JSON.stringify({
      wallet: "wallet-1",
      burner: "burner-1",
      funded: true,
      depositSig: "fresh-dep-sig",
    }));
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/c/stale-dep/reserve")) {
        return new Response(JSON.stringify({ error: "deposit transaction not found" }), { status: 404 });
      }
      throw new Error("unexpected fetch " + url);
    };
    await expect(mint({ connection, wallet, burner, slug: "stale-dep", collection: col })).rejects.toThrow(/not found/);
    expect(pendingMint("stale-dep")?.depositSig).toBe("fresh-dep-sig");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("phase pre-check falls back to GET /c/:slug when backend predates /phase", async () => {
  let sentTxs = 0;
  const connection = {
    getLatestBlockhash: async () => ({ blockhash: "bh", lastValidBlockHeight: 100 }),
    sendRawTransaction: async () => { sentTxs++; return "dep-sig"; },
  };
  const wallet = { publicKey: new FakePublicKey("wallet-1") };
  const burner = { publicKey: new FakePublicKey("burner-1") };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/c/old-backend/phase")) {
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
    if (String(url).endsWith("/c/old-backend")) {
      return new Response(JSON.stringify({ slug: "old-backend", maxSupply: 10, minted: 10, priceLamports: 50_000_000, depositLamports: 14_000_000, treasury: "t1" }), { status: 200 });
    }
    throw new Error("unexpected fetch " + url);
  };

  try {
    await expect(
      mint({
        connection,
        wallet,
        burner,
        slug: "old-backend",
        collection: { slug: "old-backend", maxSupply: 10, minted: 9, priceLamports: 50_000_000, depositLamports: 14_000_000, treasury: "t1" },
      })
    ).rejects.toThrow(/sold out/);
    expect(topUpCalls).toBe(0);
    expect(sentTxs).toBe(0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
