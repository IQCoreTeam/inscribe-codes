// Solana wallet layer: Wallet Standard discovery merged with injected
// providers, exposed as one adapter shape the rest of the site uses
// (publicKey, connect, signMessage, signTransaction, signAndSendTransaction).
import { PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";

export const SOLANA_MAINNET = "solana:mainnet";
const REMEMBER = "ic_wallet";
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i++) BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;

const registered = new Map();
const changeListeners = new Set();
let active = null;
let generation = 0;
let restoring = null;
let burner = null;

const hasSolana = (w) =>
  Boolean(w && w.features && Array.isArray(w.chains) && w.chains.some((c) => c.startsWith("solana:")) && w.features["standard:connect"]);

function notifyChanged() {
  for (const listener of [...changeListeners]) {
    try { listener(); } catch (e) {}
  }
}

export function onWalletsChanged(listener) {
  if (typeof listener !== "function") return () => {};
  changeListeners.add(listener);
  return () => { changeListeners.delete(listener); };
}

// Wallet Standard handshake: wallets announce themselves on register-wallet
// and in response to app-ready. Zero external dependencies.
const api = {
  register: (...list) => {
    let added = false;
    const unregisters = [];
    for (const w of list) {
      if (!hasSolana(w)) continue;
      const key = "std:" + w.name;
      registered.set(key, w);
      added = true;
      unregisters.push(() => {
        if (registered.get(key) === w) {
          registered.delete(key);
          notifyChanged();
        }
      });
    }
    if (added) notifyChanged();
    return () => { for (const fn of unregisters) fn(); };
  },
};

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("wallet-standard:register-wallet", (e) => {
    try { if (typeof e?.detail === "function") e.detail(api); } catch (err) {}
  });
  try {
    if (typeof CustomEvent === "function" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
    }
  } catch (e) {}
}

function asBytes(input) {
  return ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : null;
}

export function encodeBase58(input) {
  const bytes = asBytes(input);
  if (!bytes) throw new TypeError("expected Uint8Array for base58 encoding");
  if (!bytes.length) return "";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let value = 0n;
  for (let i = zeros; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  let out = "";
  while (value > 0n) {
    out = BASE58_ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  return "1".repeat(zeros) + out;
}

function decodeBase58Length(input) {
  let ones = 0;
  while (ones < input.length && input[ones] === "1") ones++;
  let value = 0n;
  for (let i = ones; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const digit = code < 128 ? BASE58_MAP[code] : -1;
    if (digit < 0) return -1;
    value = value * 58n + BigInt(digit);
  }
  let tail = 0;
  while (value > 0n) { tail++; value >>= 8n; }
  return ones + tail;
}

function normalizeSignature(sig, walletName) {
  if (typeof sig === "string") {
    const len = decodeBase58Length(sig);
    if (len < 0) throw new Error(walletName + " returned an invalid base58 transaction signature");
    if (len !== 64) throw new Error(walletName + " returned a signature of invalid length (" + len + " bytes)");
    return sig;
  }
  const bytes = asBytes(sig);
  if (bytes) {
    if (bytes.length !== 64) throw new Error(walletName + " returned a signature of invalid length (" + bytes.length + " bytes)");
    return encodeBase58(bytes);
  }
  throw new Error(walletName + " did not return a valid transaction signature");
}

function declaredChains(account, wallet) {
  if (account && account.chains != null) return Array.isArray(account.chains) ? account.chains : [];
  return Array.isArray(wallet && wallet.chains) ? wallet.chains : [];
}

function verifyAccount(account, expectedKey, wallet) {
  const name = (wallet && wallet.name) || "Wallet";
  if (!account) throw new Error(name + " is not connected");
  if (typeof account.address !== "string" || !account.address) throw new Error(name + " has no connected account address");
  let addressKey;
  try { addressKey = new PublicKey(account.address); }
  catch (e) { throw new Error(name + " returned an invalid account address"); }
  if (expectedKey && !addressKey.equals(expectedKey)) throw new Error(name + " connected account does not match active publicKey");
  if (account.publicKey != null) {
    let rawKey;
    try { rawKey = new PublicKey(account.publicKey); }
    catch (e) { throw new Error(name + " returned an invalid account publicKey"); }
    if (!rawKey.equals(addressKey)) throw new Error(name + " account publicKey bytes do not match account address");
  }
  if (!declaredChains(account, wallet).includes(SOLANA_MAINNET)) {
    throw new Error(name + " is not connected to Solana mainnet (" + SOLANA_MAINNET + "). Switch your wallet network to mainnet and try again.");
  }
  return addressKey;
}

export function stdAdapter(w) {
  const feat = (w && w.features) || {};
  const adapter = {
    id: "std:" + w.name,
    name: w.name,
    icon: w.icon || null,
    publicKey: null,
    account: null,
    async connect(opts) {
      const r = await feat["standard:connect"].connect(opts && opts.silent ? { silent: true } : undefined);
      const list = (r && Array.isArray(r.accounts) && r.accounts.length ? r.accounts : w.accounts) || [];
      const acc = list.find((a) => declaredChains(a, w).includes(SOLANA_MAINNET)) || list[0];
      if (!acc) throw new Error("Select a Solana mainnet account in your wallet.");
      adapter.publicKey = verifyAccount(acc, null, w);
      adapter.account = acc;
      return adapter;
    },
    async signMessage(message) {
      const f = feat["solana:signMessage"];
      if (!f) throw new Error(w.name + " cannot sign messages");
      if (!adapter.publicKey) throw new Error(w.name + " is not connected");
      verifyAccount(adapter.account, adapter.publicKey, w);
      const [out] = await f.signMessage({ account: adapter.account, message });
      return out.signature;
    },
    async signTransaction(tx) {
      const f = feat["solana:signTransaction"];
      if (!f) throw new Error(w.name + " cannot sign transactions");
      if (!adapter.publicKey) throw new Error(w.name + " is not connected");
      verifyAccount(adapter.account, adapter.publicKey, w);
      const versioned = typeof tx.serializeMessage !== "function";
      const bytes = versioned ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      const [out] = await f.signTransaction({ account: adapter.account, transaction: bytes, chain: SOLANA_MAINNET });
      const signed = asBytes(out && out.signedTransaction);
      if (!signed) throw new Error(w.name + " did not return signed transaction bytes");
      return versioned ? VersionedTransaction.deserialize(signed) : Transaction.from(signed);
    },
    async signAndSendTransaction(tx) {
      const f = feat["solana:signAndSendTransaction"];
      if (!f) throw new Error(w.name + " cannot send transactions directly");
      if (!adapter.publicKey) throw new Error(w.name + " is not connected");
      verifyAccount(adapter.account, adapter.publicKey, w);
      const versioned = typeof tx.serializeMessage !== "function";
      const bytes = versioned ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      const [out] = await f.signAndSendTransaction({ account: adapter.account, transaction: bytes, chain: SOLANA_MAINNET });
      return { signature: normalizeSignature(out && out.signature, w.name) };
    },
    disconnect: () => (feat["standard:disconnect"] ? feat["standard:disconnect"].disconnect().catch(() => {}) : Promise.resolve()),
  };
  return adapter;
}

export function injectedAdapter(provider, name) {
  return {
    id: "inj:" + name,
    name,
    icon: null,
    get publicKey() { return provider.publicKey; },
    async connect(opts) {
      await provider.connect(opts && opts.silent ? { onlyIfTrusted: true } : undefined);
      return this;
    },
    signMessage: async (message) => (await provider.signMessage(message)).signature,
    signTransaction: (tx) => provider.signTransaction(tx),
    async signAndSendTransaction(tx) {
      const out = await provider.signAndSendTransaction(tx);
      if (out && typeof out === "object" && "signature" in out) {
        return { ...out, signature: normalizeSignature(out.signature, name) };
      }
      return out;
    },
    disconnect: () => (provider.disconnect ? provider.disconnect().catch(() => {}) : Promise.resolve()),
  };
}

export function wallets() {
  const options = new Map();
  for (const wallet of registered.values()) {
    const key = wallet.name.toLowerCase();
    if (!options.has(key)) options.set(key, stdAdapter(wallet));
  }
  const win = typeof window !== "undefined" ? window : null;
  const phantom = win?.phantom?.solana;
  if (typeof phantom?.connect === "function" && !options.has("phantom")) {
    options.set("phantom", injectedAdapter(phantom, "Phantom"));
  }
  const solflare = win?.solflare;
  if (typeof solflare?.connect === "function" && !options.has("solflare")) {
    options.set("solflare", injectedAdapter(solflare, "Solflare"));
  }
  if (!options.size && typeof win?.solana?.connect === "function") {
    const name = win.solana.isPhantom ? "Phantom" : win.solana.isSolflare ? "Solflare" : "Solana wallet";
    options.set(name.toLowerCase(), injectedAdapter(win.solana, name));
  }
  return [...options.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function connect(id) {
  const list = wallets();
  if (!list.length) throw new Error("No Solana wallet found. Install Solflare, Phantom, or any Wallet Standard wallet.");
  const pick = id ? list.find((wallet) => wallet.id === id) : null;
  if (!pick) throw new Error("Select an available wallet.");
  const request = ++generation;
  const connected = await pick.connect();
  if (request !== generation) throw new Error("The wallet selection changed. Try again.");
  if (!connected.publicKey) throw new Error("The wallet returned no account.");
  active = connected;
  burner = null;
  try { if (typeof localStorage !== "undefined") localStorage.setItem(REMEMBER, active.id); } catch (e) {}
  return active;
}

// Silent reconnect of the previously approved wallet; null when none sticks.
export async function restore() {
  if (current()) return current();
  if (restoring) return restoring;
  let id = null;
  try { if (typeof localStorage !== "undefined") id = localStorage.getItem(REMEMBER); } catch (e) {}
  if (!id) return null;
  const list = wallets();
  let pick = list.find((wallet) => wallet.id === id);
  if (!pick && (id.startsWith("inj:") || id.startsWith("std:"))) {
    const savedName = id.slice(4).toLowerCase();
    pick = list.find((wallet) => wallet.name.toLowerCase() === savedName);
  }
  if (!pick) return null;
  const request = generation;
  restoring = pick.connect({ silent: true }).then((connected) => {
    if (request === generation) {
      active = connected;
      try { if (typeof localStorage !== "undefined" && active && active.id !== id) localStorage.setItem(REMEMBER, active.id); } catch (e) {}
    }
    return current();
  }).catch(() => null).finally(() => { restoring = null; });
  return restoring;
}

export function current() { return active && active.publicKey ? active : null; }

export async function disconnect() {
  const wallet = active;
  generation++;
  active = null;
  burner = null;
  try { if (typeof localStorage !== "undefined") localStorage.removeItem(REMEMBER); } catch (e) {}
  try { await wallet?.disconnect(); } catch { /* app session is already clear */ }
}

export async function ensureBurner() {
  const wallet = current();
  if (!wallet) throw new Error("Connect your wallet first.");
  const owner = wallet.publicKey.toBase58();
  if (burner?.owner === owner) return burner.keypair;
  const { deriveBurner } = await import("./burner.js");
  const keypair = await deriveBurner((message) => wallet.signMessage(message));
  if (current() !== wallet || wallet.publicKey?.toBase58() !== owner) {
    throw new Error("The wallet changed while unlocking its inscription wallet.");
  }
  burner = { owner, keypair };
  return keypair;
}
