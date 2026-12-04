import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { encodeBase58, injectedAdapter, SOLANA_MAINNET, stdAdapter } from "../src/chain/wallets.js";

function sampleVersionedTx(payer) {
  const msg = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  }).compileToV0Message();
  return new VersionedTransaction(msg);
}

function sampleLegacyTx(payer) {
  const tx = new Transaction({ feePayer: payer, recentBlockhash: Keypair.generate().publicKey.toBase58() });
  tx.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  return tx;
}

function makeStdWallet({ name = "Phantom", chains = ["solana:devnet", SOLANA_MAINNET], accounts, onSign, onSignAndSend }) {
  return {
    name,
    chains,
    accounts,
    features: {
      "standard:connect": {
        connect: async () => ({ accounts }),
      },
      "solana:signMessage": {
        signMessage: async ({ message }) => [{ signature: new Uint8Array(64).fill(7), signedMessage: message }],
      },
      "solana:signTransaction": {
        signTransaction: async (req) => {
          if (onSign) onSign(req);
          return [{ signedTransaction: req.transaction }];
        },
      },
      "solana:signAndSendTransaction": {
        signAndSendTransaction: async (req) => {
          if (onSignAndSend) return [onSignAndSend(req)];
          return [{ signature: new Uint8Array(64).fill(9) }];
        },
      },
      "standard:disconnect": { disconnect: async () => {} },
    },
  };
}

test("encodeBase58 encodes 32-byte keys and 64-byte signatures with leading zeros", () => {
  const kp = Keypair.generate();
  assert.equal(encodeBase58(kp.publicKey.toBytes()), kp.publicKey.toBase58());
  assert.equal(encodeBase58(new Uint8Array(0)), "");
  assert.equal(encodeBase58(new Uint8Array(64)), "1".repeat(64));

  const sig = new Uint8Array(64);
  sig[0] = 0;
  sig[1] = 0;
  for (let i = 2; i < 64; i++) sig[i] = (i * 37) & 0xff;
  const b58 = encodeBase58(sig);
  assert.ok(b58.startsWith("11"));
  assert.ok(/^[1-9A-HJ-NP-Za-km-z]+$/.test(b58));
  assert.ok(!b58.includes(","));
});

test("stdAdapter verifies solana:mainnet and encodes 64-byte signatures as base58", async () => {
  const kp = Keypair.generate();
  const sigBytes = new Uint8Array(64);
  for (let i = 0; i < 64; i++) sigBytes[i] = i + 1;
  const expectedSig = encodeBase58(sigBytes);
  const seenChains = [];

  const wallet = makeStdWallet({
    accounts: [
      { address: Keypair.generate().publicKey.toBase58(), chains: ["solana:devnet"] },
      { address: kp.publicKey.toBase58(), publicKey: kp.publicKey.toBytes(), chains: ["solana:devnet", SOLANA_MAINNET] },
    ],
    onSign: (req) => seenChains.push(req.chain),
    onSignAndSend: (req) => {
      seenChains.push(req.chain);
      return { signature: sigBytes };
    },
  });

  const adapter = stdAdapter(wallet);
  await adapter.connect();
  assert.equal(adapter.publicKey.toBase58(), kp.publicKey.toBase58());

  const vtx = sampleVersionedTx(kp.publicKey);
  const signedVtx = await adapter.signTransaction(vtx);
  assert.ok(signedVtx instanceof VersionedTransaction);

  const ltx = sampleLegacyTx(kp.publicKey);
  const signedLtx = await adapter.signTransaction(ltx);
  assert.ok(signedLtx instanceof Transaction);

  const sent = await adapter.signAndSendTransaction(vtx);
  assert.equal(sent.signature, expectedSig);
  assert.deepEqual(seenChains, [SOLANA_MAINNET, SOLANA_MAINNET, SOLANA_MAINNET]);
});

test("stdAdapter rejects non-mainnet accounts, mismatched publicKey bytes, and bad signatures", async () => {
  const kp = Keypair.generate();
  const other = Keypair.generate();

  const devnetOnly = stdAdapter(makeStdWallet({
    chains: ["solana:devnet"],
    accounts: [{ address: kp.publicKey.toBase58(), chains: ["solana:devnet"] }],
  }));
  await assert.rejects(devnetOnly.connect(), /solana:mainnet/);

  const emptyAccountChains = stdAdapter(makeStdWallet({
    chains: [SOLANA_MAINNET],
    accounts: [{ address: kp.publicKey.toBase58(), chains: [] }],
  }));
  await assert.rejects(emptyAccountChains.connect(), /solana:mainnet/);

  const mismatchedBytes = stdAdapter(makeStdWallet({
    accounts: [{ address: kp.publicKey.toBase58(), publicKey: other.publicKey.toBytes(), chains: [SOLANA_MAINNET] }],
  }));
  await assert.rejects(mismatchedBytes.connect(), /do not match/);

  const badSigLen = stdAdapter(makeStdWallet({
    accounts: [{ address: kp.publicKey.toBase58(), chains: [SOLANA_MAINNET] }],
    onSignAndSend: () => ({ signature: new Uint8Array(32).fill(1) }),
  }));
  await badSigLen.connect();
  await assert.rejects(badSigLen.signAndSendTransaction(sampleVersionedTx(kp.publicKey)), /invalid length/);

  const badBase58 = stdAdapter(makeStdWallet({
    accounts: [{ address: kp.publicKey.toBase58(), chains: [SOLANA_MAINNET] }],
    onSignAndSend: () => ({ signature: "0OIl-not-base58" }),
  }));
  await badBase58.connect();
  await assert.rejects(badBase58.signAndSendTransaction(sampleVersionedTx(kp.publicKey)), /invalid base58/);

  // Account tampering after connect is caught before signing.
  badBase58.publicKey = other.publicKey;
  await assert.rejects(badBase58.signMessage(new Uint8Array([1, 2, 3])), /does not match/);
});

test("Wallet Standard takes precedence over injected Phantom and restore() falls back across ids", async () => {
  const kp = Keypair.generate();
  const store = new Map();
  const listeners = new Map();
  const mockStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const mockWindow = {
    phantom: {
      solana: {
        publicKey: kp.publicKey,
        connect: async () => ({ publicKey: kp.publicKey }),
        signAndSendTransaction: async () => ({ signature: new Uint8Array(64).fill(5) }),
      },
    },
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent: () => true,
  };

  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  globalThis.window = mockWindow;
  globalThis.localStorage = mockStorage;
  try {
    const mod = await import("../src/chain/wallets.js?precedence=1");
    // Before Wallet Standard registers, injected Phantom is discovered.
    assert.deepEqual(mod.wallets().map((w) => w.id), ["inj:Phantom"]);

    // Register Wallet Standard Phantom via the standard handshake event.
    let silentCalls = 0;
    const stdPhantom = makeStdWallet({
      name: "Phantom",
      accounts: [{ address: kp.publicKey.toBase58(), chains: [SOLANA_MAINNET] }],
    });
    stdPhantom.features["standard:connect"].connect = async (opts) => {
      if (opts && opts.silent) silentCalls++;
      return { accounts: stdPhantom.accounts };
    };
    for (const fn of listeners.get("wallet-standard:register-wallet") || []) {
      fn({ detail: (api) => api.register(stdPhantom) });
    }

    // Wallet Standard Phantom replaces legacy injected Phantom.
    assert.deepEqual(mod.wallets().map((w) => w.id), ["std:Phantom"]);

    // Returning user with remembered "inj:Phantom" seamlessly restores via "std:Phantom" and updates storage.
    store.set("ic_wallet", "inj:Phantom");
    const restored = await mod.restore();
    assert.ok(restored);
    assert.equal(restored.id, "std:Phantom");
    assert.equal(silentCalls, 1);
    assert.equal(store.get("ic_wallet"), "std:Phantom");

    await mod.disconnect();
    assert.equal(mod.current(), null);

    // Reverse fallback: remembered "std:Phantom" when only injected Phantom exists.
    const mod2 = await import("../src/chain/wallets.js?precedence=2");
    store.set("ic_wallet", "std:Phantom");
    const restoredInj = await mod2.restore();
    assert.ok(restoredInj);
    assert.equal(restoredInj.id, "inj:Phantom");
    assert.equal(store.get("ic_wallet"), "inj:Phantom");
    const sent = await injectedAdapter(mockWindow.phantom.solana, "Phantom").signAndSendTransaction(sampleVersionedTx(kp.publicKey));
    assert.equal(sent.signature, encodeBase58(new Uint8Array(64).fill(5)));
  } finally {
    globalThis.window = prevWin;
    globalThis.localStorage = prevStorage;
  }
});
