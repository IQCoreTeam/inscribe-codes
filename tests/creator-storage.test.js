import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stageCreatorCollection } from "../src/chain/creator-storage.js";

function fixture() {
  const received = [], uploads = new Map(), saved = new Map(), actions = [];
  const state = { balance: 0, supportsStorage: true, interrupted: false, lostReceipt: false };
  const image = Uint8Array.from({ length: 32 }, (_, i) => i);
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const rawId = (bytes) => createHash("sha256").update(bytes).digest();
  const options = {
    cluster: "mainnet-beta",
    spec: { slug: "fixture", creator: "public-key", name: "Originals" },
    items: [{ name: "Image 1", template: { description: "exact" }, image }],
    storage: {
      getItem: (key) => saved.get(key),
      setItem: (key, value) => saved.set(key, value),
      removeItem: (key) => saved.delete(key),
    },
    readImage: async (item) => ({ bytes: item.image, mime: "image/webp" }),
    approveStorage: async (quote) => { actions.push(["approve", quote.shortfall]); },
    fundBurner: async (amount) => { actions.push(["wallet", amount]); },
    onStage: () => {},
    openUploader: async () => ({
      getPrice: async () => 100,
      getLoadedBalance: async () => state.balance,
      fund: async (amount) => { state.balance += amount; actions.push(["fund", amount]); },
      createTransaction: (bytes) => ({
        id: "5TQuVyyFKXpQFHq79cUMkN7nFV12Tns44z22LCDhP2jN",
        rawId: rawId(bytes),
        sign: async () => {},
        async upload() {
          actions.push(["upload", this.id]);
          state.balance -= 100;
          uploads.set(this.rawId.toString("base64url"), hash(bytes));
          if (state.lostReceipt) throw new Error("receipt timed out");
          return { id: this.id };
        },
      }),
    }),
    async call(path, body) {
      if (path.endsWith("/begin")) {
        received.length = 0;
        return { status: 200, json: { stagingId: "fixture-id", storage: state.supportsStorage ? "creator" : undefined } };
      }
      if (path.endsWith("/references")) {
        if (state.interrupted) return { status: 503, json: { error: "gateway unavailable" } };
        for (const row of body.items) {
          assert.equal(uploads.get(row.arweaveId), row.imageSha256);
          assert.equal(row.index, received.length + 1);
          received.push(row);
        }
        return { status: 200, json: { received: received.length } };
      }
      assert.match(path, /\/finish$/);
      return { status: 200, json: { itemCount: received.length } };
    },
  };
  return { options, state, received, actions };
}

test("old Studio backend fails closed before quoting or spending", async () => {
  const { options, state, actions } = fixture();
  state.supportsStorage = false;
  await assert.rejects(stageCreatorCollection(options), /does not support creator-funded storage/);
  assert.deepEqual(actions, []);
});

test("storage cancellation prevents the wallet transfer and upload", async () => {
  const { options, actions } = fixture();
  options.approveStorage = async () => { throw new Error("cancelled"); };
  await assert.rejects(stageCreatorCollection(options), /cancelled/);
  assert.deepEqual(actions, []);
});

test("the creator approves before funding and the backend sees exact hashes", async () => {
  const { options, actions, received } = fixture();
  const finish = await stageCreatorCollection(options);
  assert.equal(finish.itemCount, 1);
  assert.deepEqual(actions.map(row => row[0]), ["approve", "wallet", "fund", "upload"]);
  assert.equal(received[0].bytes, 32);
  assert.equal(received[0].arweaveId, createHash("sha256").update(options.items[0].image).digest("base64url"));
  assert.deepEqual(received[0].template, { description: "exact" });
});

test("resume reuses uploads after a Studio gateway interruption", async () => {
  const { options, actions, state } = fixture();
  state.interrupted = true;
  await assert.rejects(stageCreatorCollection(options), /gateway unavailable/);
  state.interrupted = false;
  assert.equal((await stageCreatorCollection(options)).itemCount, 1);
  assert.equal(actions.filter(row => row[0] === "fund").length, 1);
  assert.equal(actions.filter(row => row[0] === "upload").length, 1);
});

test("the loss of an Irys acknowledgment is recoverable via the signed ID", async () => {
  const { options, actions, state } = fixture();
  state.lostReceipt = true;
  assert.equal((await stageCreatorCollection(options)).itemCount, 1);
  assert.equal(actions.filter(row => row[0] === "upload").length, 1);
});
