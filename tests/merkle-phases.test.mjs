import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  buildMerkleTree,
  decodeBase58,
  isSolanaPubkey,
  parseWalletList,
  toHex,
  verifyMerkleProof,
} from "../src/chain/merkle.js";

// Reference implementation matching programs/iq-inscription-nft/src/lib.rs merkle_root
// and iq-inscription-nft/tests/registry.test.ts merkle().
function refSha(...parts) {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function refMerkleRootHex(wallets) {
  let level = wallets.map((w) => refSha(Buffer.from([0]), Buffer.from(decodeBase58(w))));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const [a, b] = [level[i], level[i + 1] ?? level[i]].sort(Buffer.compare);
      next.push(refSha(Buffer.from([1]), a, b));
    }
    level = next;
  }
  return level[0].toString("hex");
}

const SAMPLE_WALLETS = [
  "11111111111111111111111111111111",
  "Axo6KLwdT9ecCMMT3DMQTh67xxoiGdpusJwZdVoGJGLW",
  "8QWrZjNNFzngKWCLCrFkAy7ydnagrBSVYdJFyEvw9agh",
  "EWNSTD8tikwqHMcRNuuNbZrnYJUiJdKq9UXLXSEU4wZ1",
  "CYuSbDiqMPfp3KeWqGJqxh1mUJyCefMQ3umDHhkuZ5o8",
];

test("parseWalletList handles text, comments, JSON array, JSON object, duplicates, and invalids", () => {
  const raw = `# Allowlist\n${SAMPLE_WALLETS[1]}, ${SAMPLE_WALLETS[2]}\n${SAMPLE_WALLETS[1]}\nbad-key-123\n${SAMPLE_WALLETS[3]}`;
  const res = parseWalletList(raw);
  assert.deepEqual(res.wallets, [SAMPLE_WALLETS[1], SAMPLE_WALLETS[2], SAMPLE_WALLETS[3]]);
  assert.deepEqual(res.invalid, ["bad-key-123"]);
  assert.equal(res.text, `${SAMPLE_WALLETS[1]}\n${SAMPLE_WALLETS[2]}\n${SAMPLE_WALLETS[3]}`);

  const jsonRes = parseWalletList(JSON.stringify({ wallets: [SAMPLE_WALLETS[4], SAMPLE_WALLETS[1]] }));
  assert.deepEqual(jsonRes.wallets, [SAMPLE_WALLETS[4], SAMPLE_WALLETS[1]]);
  assert.deepEqual(jsonRes.invalid, []);
});

test("isSolanaPubkey accepts valid 32-byte pubkeys and rejects 64-byte signatures and garbage", () => {
  for (const w of SAMPLE_WALLETS) assert.equal(isSolanaPubkey(w), true);
  assert.equal(isSolanaPubkey("1".repeat(88)), false);
  assert.equal(isSolanaPubkey("0x1234"), false);
  assert.equal(isSolanaPubkey(""), false);
});

test("browser WebCrypto buildMerkleTree matches Rust lib.rs reference root byte-for-byte", async () => {
  for (const n of [1, 2, 3, 4, 5]) {
    const slice = SAMPLE_WALLETS.slice(0, n);
    const tree = await buildMerkleTree(slice);
    assert.equal(tree.root.length, 32);
    assert.equal(tree.rootHex, toHex(tree.root));
    assert.equal(tree.rootHex, refMerkleRootHex(slice));
    for (const w of slice) {
      const proof = tree.proof(w);
      assert.ok(Array.isArray(proof));
      assert.equal(await verifyMerkleProof(w, proof, tree.rootHex), true);
    }
    const outsider = "5eCDJGbuS1k5ELso8h6fnMVEJpjmrCHoX1sS92Txa9Rh";
    assert.equal(tree.proof(outsider), null);
    assert.equal(await verifyMerkleProof(outsider, tree.proof(slice[0]), tree.rootHex), false);
  }
});
