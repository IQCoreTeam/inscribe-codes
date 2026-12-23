// Browser + Node pure-JS Merkle tree matching programs/iq-inscription-nft/src/lib.rs:
//   leaf = sha256(0x00 || wallet_bytes)
//   node = sha256(0x01 || min(a, b) || max(a, b))
// Odd level nodes duplicate the last element, matching backend/src/phases.ts
// and tests/registry.test.ts with zero external dependencies.

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < B58.length; i++) B58_MAP[B58.charCodeAt(i)] = i;

export function decodeBase58(input) {
  if (typeof input !== "string" || !input.length) throw new Error("empty base58");
  let zeros = 0;
  while (zeros < input.length && input[zeros] === "1") zeros++;
  const bytes = [];
  for (let i = zeros; i < input.length; i++) {
    const c = input.charCodeAt(i);
    const val = c < 128 ? B58_MAP[c] : -1;
    if (val < 0) throw new Error("invalid base58 character");
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  const out = new Uint8Array(zeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[zeros + i] = bytes[bytes.length - 1 - i];
  return out;
}

export function isSolanaPubkey(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  try {
    return decodeBase58(value).length === 32;
  } catch {
    return false;
  }
}

export function parseWalletList(raw) {
  const trimmed = String(raw || "").trim();
  let tokens = [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.wallets) ? parsed.wallets : null;
      if (arr) tokens = arr.map((x) => String(x ?? "").trim()).filter(Boolean);
    } catch {}
  }
  if (!tokens.length && trimmed) {
    tokens = trimmed
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, "").trim())
      .filter(Boolean)
      .flatMap((line) => line.split(/[\s,;]+/))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const seen = new Set();
  const wallets = [];
  const invalid = [];
  for (const t of tokens) {
    if (isSolanaPubkey(t)) {
      if (!seen.has(t)) {
        seen.add(t);
        wallets.push(t);
      }
    } else {
      invalid.push(t);
    }
  }
  return { wallets, invalid, text: wallets.join("\n") };
}

function concat(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

async function sha256(...parts) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", concat(...parts));
  return new Uint8Array(digest);
}

export function toHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function buildMerkleTree(wallets) {
  if (!Array.isArray(wallets) || !wallets.length) {
    throw new Error("allowlist must contain at least one valid wallet");
  }
  const deduped = [];
  const indexByWallet = new Map();
  for (const w of wallets) {
    if (!isSolanaPubkey(w)) throw new Error("invalid wallet address: " + w);
    if (!indexByWallet.has(w)) {
      indexByWallet.set(w, deduped.length);
      deduped.push(w);
    }
  }
  const zero = new Uint8Array([0]);
  const one = new Uint8Array([1]);
  let level = await Promise.all(deduped.map((w) => sha256(zero, decodeBase58(w))));
  const levels = [level];
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      const [a, b] = compareBytes(left, right) <= 0 ? [left, right] : [right, left];
      next.push(await sha256(one, a, b));
    }
    levels.push((level = next));
  }
  const root = level[0];
  return {
    wallets: deduped,
    root,
    rootHex: toHex(root),
    proof(wallet) {
      let idx = indexByWallet.get(wallet);
      if (idx === undefined) return null;
      return levels.slice(0, -1).map((l) => {
        const sib = l[idx ^ 1] ?? l[idx];
        idx >>= 1;
        return Array.from(sib);
      });
    },
  };
}

export async function verifyMerkleProof(wallet, proof, expectedRootHex) {
  const zero = new Uint8Array([0]);
  const one = new Uint8Array([1]);
  let node = await sha256(zero, decodeBase58(wallet));
  for (const sibArr of proof) {
    const sib = new Uint8Array(sibArr);
    const [a, b] = compareBytes(node, sib) <= 0 ? [node, sib] : [sib, node];
    node = await sha256(one, a, b);
  }
  return toHex(node) === String(expectedRootHex || "").toLowerCase();
}
