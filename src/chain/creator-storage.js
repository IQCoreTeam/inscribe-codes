const BATCH_SIZE = 12;
const BATCH_BYTES = 60 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const BURNER_RESERVE = 920_000; // Solana rent floor plus fees for the Irys deposit.
const QUOTE_BUCKET_BYTES = 32 * 1024;
const encoder = new TextEncoder();

const digest = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
  (byte) => byte.toString(16).padStart(2, "0")).join("");
const arweaveId = (id) => typeof id === "string" && /^(?:[A-Za-z0-9_-]{43}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(id);

function lamports(value) {
  const amount = Number(value.toString());
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error("Irys returned an invalid SOL amount.");
  return amount;
}

export async function openStorageUploader(connection, burner, cluster) {
  const expectedGenesis = cluster === "devnet" ? "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" : "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  if (await connection.getGenesisHash() !== expectedGenesis) throw new Error("The selected Solana RPC is on the wrong network.");
  const [{ WebUploader }, { WebSolana }, { default: nacl }, { default: bs58 }, { SystemInstruction }] = await Promise.all([
    import("@irys/web-upload"), import("@irys/web-upload-solana"), import("tweetnacl"),
    import("bs58"), import("@solana/web3.js"),
  ]);
  const key = "ic_irys_deposit:" + cluster + ":" + burner.publicKey.toBase58();
  let authorizedLamports = 0;
  const provider = {
    publicKey: burner.publicKey,
    signMessage: async (message) => nacl.sign.detached(message, burner.secretKey),
    async sendTransaction(tx) {
      if (tx.instructions.length !== 1 || localStorage.getItem(key)) throw new Error("Unexpected or pending Irys deposit.");
      const transfer = SystemInstruction.decodeTransfer(tx.instructions[0]);
      if (Number(transfer.lamports) !== authorizedLamports || !transfer.fromPubkey.equals(burner.publicKey)) {
        throw new Error("Irys deposit differs from the approved amount.");
      }
      tx.partialSign(burner);
      const signature = bs58.encode(tx.signature);
      localStorage.setItem(key, JSON.stringify({ signature, lastValidBlockHeight: tx.lastValidBlockHeight }));
      return connection.sendRawTransaction(tx.serialize());
    },
  };
  const builder = WebUploader(WebSolana).withProvider(provider).withRpc(connection.rpcEndpoint)
    .withTokenOptions({ disablePriorityFees: true });
  const irys = cluster === "devnet" ? await builder.devnet() : await builder.mainnet();
  const pending = JSON.parse(localStorage.getItem(key) || "null");
  if (pending) {
    const { signature, lastValidBlockHeight } = pending;
    const [statuses, blockHeight] = await Promise.all([
      connection.getSignatureStatuses([signature], { searchTransactionHistory: true }), connection.getBlockHeight("finalized"),
    ]);
    const status = statuses.value[0];
    if (status?.confirmationStatus === "finalized" && !status.err) {
      await irys.funder.submitFundTransaction(signature);
    } else if (!status?.err && (status || !Number.isSafeInteger(lastValidBlockHeight) || blockHeight <= lastValidBlockHeight)) {
      throw new Error("The previous Irys deposit is still pending. Retry after confirmation.");
    }
    localStorage.removeItem(key);
  }
  return {
    getPrice: irys.getPrice.bind(irys),
    getLoadedBalance: irys.getLoadedBalance.bind(irys),
    createTransaction: irys.createTransaction.bind(irys),
    async fund(amount) {
      authorizedLamports = amount;
      try {
        const result = await irys.fund(amount);
        localStorage.removeItem(key);
        return result;
      } finally {
        authorizedLamports = 0;
      }
    },
  };
}

export async function stageCreatorCollection({ call, spec, items, readImage, openUploader, approveStorage, fundBurner, onStage, storage, cluster }) {
  const start = await call("/creator/stage/begin", { ...spec, storage: "creator", itemCount: items.length });
  if (start.status !== 200) throw new Error(start.json?.error || "Could not start creator-funded staging.");
  if (start.json?.storage !== "creator" || !start.json.stagingId) {
    throw new Error("This Studio backend does not support creator-funded storage.");
  }
  const { stagingId } = start.json;
  const cacheKey = "ic_storage:" + cluster + ":" + spec.creator + ":" + spec.slug + ":";
  storage.setItem(cacheKey + "check", "1");
  storage.removeItem(cacheKey + "check");
  const prepared = [];
  const priceBuckets = new Map();
  for (const [i, item] of items.entries()) {
    const index = i + 1;
    const { bytes, mime } = await readImage(item);
    if (!["image/png", "image/jpeg", "image/webp"].includes(mime) ||
        bytes.byteLength < 12 || bytes.byteLength > MAX_IMAGE_BYTES) {
      throw new Error("Image #" + index + " must be a PNG, JPEG, or WebP between 12 bytes and 8 MiB.");
    }
    const imageSha256 = await digest(bytes);
    const prefix = cacheKey + index + ":";
    const id = storage.getItem(prefix + imageSha256);
    const ref = {
      index, name: item.name || spec.name + " #" + index, mime, bytes: bytes.byteLength,
      imageSha256, template: item.template || {}, arweaveId: arweaveId(id) ? id : null,
    };
    if (encoder.encode(ref.name).length > 80) throw new Error("Image #" + index + " name exceeds 80 bytes.");
    if (encoder.encode(JSON.stringify(ref)).length > BATCH_BYTES - 128) {
      throw new Error("Metadata for image #" + index + " exceeds the staging request limit.");
    }
    if (!ref.arweaveId) {
      const upperBytes = Math.ceil(ref.bytes / QUOTE_BUCKET_BYTES) * QUOTE_BUCKET_BYTES;
      priceBuckets.set(upperBytes, (priceBuckets.get(upperBytes) || 0) + 1);
    }
    prepared.push(ref);
    onStage("storage-quote", { done: index, total: items.length });
  }

  let uploader, remaining = 0;
  if (priceBuckets.size) {
    uploader = await openUploader();
    // Quote an upper size for each group so a single large file does not
    // inflate the storage deposit for every other image in the collection.
    // A price change can stop the run. Only the creator can authorize another deposit.
    for (const [bytes, count] of priceBuckets) remaining += lamports(await uploader.getPrice(bytes)) * count;
    if (!Number.isSafeInteger(remaining)) throw new Error("Storage budget is out of range.");
    const available = lamports(await uploader.getLoadedBalance());
    const shortfall = Math.max(0, remaining - available);
    await approveStorage({ budget: remaining, shortfall });
    onStage("storage-funding", { shortfall });
    if (shortfall) {
      await fundBurner(shortfall + BURNER_RESERVE);
      await uploader.fund(shortfall);
    }
  }

  let verified = 0, batchBytes = 64, batch = [];
  async function flush() {
    if (!batch.length) return;
    const response = await call("/creator/stage/references", { stagingId, items: batch });
    if (response.status !== 200 || response.json?.received !== verified + batch.length) {
      throw new Error(response.json?.error || "Could not verify the storage batch. Resume to use the saved references.");
    }
    verified = response.json.received;
    batch = [];
    batchBytes = 64;
    onStage("stage", { done: verified, total: items.length });
  }
  for (const ref of prepared) {
    if (!ref.arweaveId) {
      const { bytes, mime } = await readImage(items[ref.index - 1]);
      if (mime !== ref.mime || await digest(bytes) !== ref.imageSha256) throw new Error("Image #" + ref.index + " changed during staging.");
      const currentPrice = lamports(await uploader.getPrice(ref.bytes));
      if (currentPrice > remaining) throw new Error("The remaining storage cost exceeds this approval. Review again to continue.");
      const signed = uploader.createTransaction(bytes, {
        anchor: ref.imageSha256.slice(0, 32),
        tags: [{ name: "Content-Type", value: mime }],
      });
      await signed.sign();
      // The web SDK reports base58. Keep the manifest's base64url form of the same digest.
      const rawId = signed.rawId;
      if (rawId?.length !== 32) throw new Error("Irys did not produce a valid storage ID.");
      const id = btoa(String.fromCharCode(...rawId)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      try {
        const receipt = await signed.upload();
        if (receipt.id !== signed.id && receipt.id !== id) throw new Error("Irys returned a different storage ID.");
      } catch (error) {
        // An upload may land even when the receipt times out. Studio can
        // confirm the signed ID against the gateway with no second payment.
        await flush();
        const checked = await call("/creator/stage/references", { stagingId, items: [{ ...ref, arweaveId: id }] });
        if (checked.status !== 200 || checked.json?.received !== verified + 1) throw error;
        verified++;
        storage.setItem(cacheKey + ref.index + ":" + ref.imageSha256, id);
        remaining -= currentPrice;
        onStage("stage", { done: verified, total: items.length });
        continue;
      }
      ref.arweaveId = id;
      storage.setItem(cacheKey + ref.index + ":" + ref.imageSha256, id);
      remaining -= currentPrice;
    }
    const bytes = encoder.encode(JSON.stringify(ref)).length + 1;
    if (batch.length === BATCH_SIZE || batchBytes + bytes > BATCH_BYTES) await flush();
    batch.push(ref);
    batchBytes += bytes;
  }
  await flush();
  const finish = await call("/creator/stage/finish", { stagingId });
  if (finish.status !== 200 || finish.json?.itemCount !== items.length) {
    throw new Error(finish.json?.error || "Could not finish verifying the collection.");
  }
  return { ...finish.json, stagingId };
}
