// The creator deploy engine for an inscription NFT collection.
//
// The creator signs ONE funding transfer; the reused burner then inscribes the
// manifest and collection.json and lands the one deploy tx (createCollection +
// initialize_registry + platform fee) with no further popups. Images are
// compressed in the browser (squoosh) and uploaded to Arweave by the backend in
// small batches. Leftover sweeps back. Every step is checkpointed so an
// interrupted deploy resumes without re-paying.
import { Keypair, Transaction } from "@solana/web3.js";
import { writer } from "@iqlabs-official/solana-sdk";
import { estimateCost, getAccountRent, topUp, sweep, confirmOrCheck } from "./burner.js";
import { writeFeedRow } from "./feed.js";
import { base58 } from "./wallets.js";
import { bytesToBase64, base64ToBytes, sha256Hex } from "./nft.js";
import { buildMerkleTree, parseWalletList } from "./merkle.js";
import { call, collection as getCollection } from "../services/nft-backend.js";
import { notify } from "../services/gateway.js";
import { compressImage, encodeCollectionItem } from "../ui/image.js";

// Collection account + registry (bitmap) rent + tx fees, swept back after deploy.
const DEPLOY_OVERHEAD = 15_000_000;

// Images go up this many at a time: one request stays a couple of MB and the
// server's Arweave upload for the batch finishes well under any proxy timeout.
const STAGE_BATCH = 40;
const STAGE_MAX_REQUEST_BYTES = 6 * 1024 * 1024;
// Hand control back to the browser between images so the bar paints and the
// page stays responsive (the squoosh encode otherwise pegs the main thread).
const tick = () => new Promise((r) => setTimeout(r, 0));

const PREFIX = "ic_nft_deploy_";
const RKEY = (slug) => PREFIX + slug;
const loadProgress = (slug) => { try { return JSON.parse(localStorage.getItem(RKEY(slug)) || "null"); } catch (e) { return null; } };
const saveProgress = (slug, p) => {
  try { localStorage.setItem(RKEY(slug), JSON.stringify(p)); return true; }
  catch { return false; }
};
const clearProgress = (slug) => { try { localStorage.removeItem(RKEY(slug)); } catch (e) {} };
export function pendingFinalizations(wallet) {
  if (!wallet) return [];
  try {
    return Object.keys(localStorage).filter(key => key.startsWith(PREFIX)).flatMap(key => {
      const slug = key.slice(PREFIX.length);
      const checkpoint = loadProgress(slug);
      return checkpoint?.deploySig && checkpoint.wallet === wallet
        ? [{ slug, name: checkpoint.name || slug, confirmed: checkpoint.confirmed !== false }]
        : [];
    });
  } catch (e) { return []; }
}

// True when the creator configured anything beyond the default single open phase.
export function hasCustomPhases(phases) {
  if (!Array.isArray(phases) || !phases.length) return false;
  if (phases.length > 1) return true;
  const p = phases[0];
  return p.gate !== "open" || Number(p.startAt || 0) > 0 || Number(p.endAt || 0) > 0 || Number(p.maxMints || 0) > 0 || Number(p.perWallet || 0) > 0;
}

export async function inscribeAllowlist(connection, burner, rawText, filename = "allowlist.txt") {
  const { wallets, invalid, text } = parseWalletList(rawText);
  if (invalid.length) throw new Error("invalid wallet address in allowlist: " + invalid[0]);
  if (!wallets.length) throw new Error("allowlist must contain at least one wallet");
  const { rootHex } = await buildMerkleTree(wallets);
  const listSig = await writer.codeIn({ connection, signer: burner }, text, filename, 0, "text/plain");
  return { root: rootHex, listSig, count: wallets.length };
}

// Build, admin-sign, send, and confirm one or more phase configuration txs.
export async function submitAdminPhases({ connection, wallet, burner, collection, phases, ops, replaceDefault = false }) {
  const admin = wallet.publicKey.toBase58();
  const payer = burner ? burner.publicKey.toBase58() : admin;
  const res = await call("/creator/phases-tx", {
    collection,
    admin,
    payer,
    replaceDefault,
    ...(phases ? { phases } : {}),
    ...(ops ? { ops } : {}),
  });
  if (res.status !== 200) throw new Error((res.json && res.json.error) || "could not build phase update (" + res.status + ")");
  const encoded = Array.isArray(res.json.transactions) && res.json.transactions.length
    ? res.json.transactions
    : [res.json.transaction];
  const sigs = [];
  for (const b64 of encoded) {
    const tx = Transaction.from(base64ToBytes(b64));
    const signed = await wallet.signTransaction(tx);
    if (burner) signed.partialSign(burner);
    const sig = await connection.sendRawTransaction(signed.serialize());
    if (!(await confirmOrCheck(connection, sig, signed.recentBlockhash, res.json.lastValidBlockHeight))) {
      throw new Error("phase configuration transaction was not confirmed");
    }
    sigs.push(sig);
  }
  return sigs;
}

// One funding transfer covers: manifest inscription (the first write carries
// the burner's init rent), collection.json, and the deploy tx. Generous on
// purpose; the remainder sweeps back.
async function deployBudget(connection, burner, { manifestJson, collectionJson, deployFeeLamports }) {
  const accountRent = await getAccountRent(connection, burner.publicKey);
  const manifest = estimateCost(new TextEncoder().encode(manifestJson).length, { accountRent }).total;
  const coll = estimateCost(new TextEncoder().encode(collectionJson).length, { accountRent: 0 }).total;
  return manifest + coll + Number(deployFeeLamports || 0) + DEPLOY_OVERHEAD;
}

function originalManifest(raw, count) {
  const { items } = JSON.parse(raw);
  if (!Array.isArray(items) || items.length !== count)
    throw Error("The staged manifest has the wrong item count.");
  const byIndex = new Map(items.map((item) => [item.index, item]));
  if (byIndex.size !== count) throw Error("The staged manifest repeats an item number.");
  return byIndex;
}

function assertOriginalRow(manifest, { index, name, image, metadata }) {
  const item = manifest.get(index);
  if (!item || item.name !== name || item.image_mime !== "image/webp" ||
      item.image_sha256 !== image || item.meta_sha256 !== metadata)
    throw Error("Staged image or metadata differs at item #" + index + ". Review the stage before funding.");
}

async function originalRow(index, name, bytes, template) {
  const image = await sha256Hex(bytes);
  const metadata = await sha256Hex(new TextEncoder().encode(JSON.stringify(template)));
  return { index, name, image, metadata };
}

async function stageCollectionFiles(spec, items, who, stage) {
  const { slug } = spec;
  if (spec.preserveOriginalWebp && items.some(item => !item.originalWebp?.size))
    throw Error("Original WebP files are required for full-resolution staging");
  const begin = await call("/creator/stage/begin", {
    slug, creator: who, name: spec.name, symbol: spec.symbol,
    description: spec.description || "", price: spec.price || 0,
    royaltyBps: spec.royaltyBps || 0, sequential: !!spec.sequential, currency: spec.currency || "SOL",
  });
  if (begin.status === 409) throw new Error('the handle "' + slug + '" is taken; pick another');
  if (begin.status !== 200) throw new Error((begin.json && begin.json.error) || "stage failed (" + begin.status + ")");
  const stagingId = begin.json.stagingId;

  const encoder = new TextEncoder();
  const originals = spec.preserveOriginalWebp ? [] : null;
  const envelopeBytes = encoder.encode(JSON.stringify({ stagingId, items: [] })).length;
  let batch = [], uploaded = 0, batchBytes = envelopeBytes;
  const flush = async () => {
    if (!batch.length) return;
    const r = await call("/creator/stage/batch", { stagingId, items: batch });
    if (r.status !== 200) throw new Error((r.json && r.json.error) || "upload failed (" + r.status + ")");
    uploaded += batch.length;
    batch = [];
    batchBytes = envelopeBytes;
    stage("stage", { done: uploaded, total: items.length });
    await tick();
  };
  for (let i = 0; i < items.length; i++) {
    if (!originals) stage("compress", { done: i, total: items.length });
    const { bytes, mime } = await encodeCollectionItem(items[i], spec);
    const payload = { index: items[i].index ?? i + 1, name: items[i].name, mime, imageBase64: bytesToBase64(bytes), template: items[i].template || {} };
    const payloadBytes = encoder.encode(JSON.stringify(payload)).length;
    if (envelopeBytes + payloadBytes > STAGE_MAX_REQUEST_BYTES) throw Error("Staging item exceeds the request limit");
    if (batchBytes + payloadBytes + 1 > STAGE_MAX_REQUEST_BYTES && batch.length) await flush();
    batchBytes += payloadBytes + (batch.length ? 1 : 0);
    if (originals) originals.push(await originalRow(payload.index, payload.name, bytes, payload.template));
    batch.push(payload);
    await tick();
    if (batch.length >= STAGE_BATCH) await flush();
  }
  await flush();

  const fin = await call("/creator/stage/finish", { stagingId });
  if (fin.status !== 200) throw new Error((fin.json && fin.json.error) || "stage finish failed (" + fin.status + ")");
  if (originals) {
    if (fin.json.itemCount !== originals.length) throw Error("The stage returned the wrong item count.");
    const manifest = originalManifest(fin.json.manifestJson, originals.length);
    for (const row of originals) assertOriginalRow(manifest, row);
  }
  return { stagingId, ...fin.json };
}

// ── deploy ──────────────────────────────────────────────────────────────────
// items: [{ index?, name, imageData, template }] where imageData is decoded
// pixels or a thunk returning them (generative sets composite one at a time so
// thousands of bitmaps never sit in memory). onStage(stage, extra): compress,
// stage, funding, manifest, logo, banner, collection, deploy, finalize, done.
export async function deploy(args) {
  const locks = globalThis.navigator?.locks;
  if (!locks) return deployCollection(args);
  return locks.request(RKEY(args.spec.slug), { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error("This deployment is already open in another tab.");
    return deployCollection(args);
  });
}

async function deployCollection({ connection, wallet, burner, spec, items, onStage }) {
  const who = wallet.publicKey.toBase58();
  const burnerPk = burner.publicKey.toBase58();
  const stage = (s, x) => { try { onStage && onStage(s, x); } catch (e) {} };
  const slug = spec.slug;

  let p = loadProgress(slug);
  if (p && (p.wallet !== who || p.burner !== burnerPk)) {
    if (p.deploySig) throw new Error("Reconnect the original wallet and burner to check this deployment.");
    p = null;
  }
  if (!items?.length && !p?.deploySig) throw new Error("No saved deployment to check for this wallet.");
  p = p || { wallet: who, burner: burnerPk, name: spec.name };

  // 1. Compress + stage in batches (begin -> batch* -> finish); the backend
  //    uploads each batch to Arweave and keeps the shuffle seed server-side.
  if (p.stagingId && Boolean(p.preserveOriginalWebp) !== Boolean(spec.preserveOriginalWebp))
    throw Error("The saved stage uses a different image format. Resume with the original choice.");
  if (p.stagingId && spec.preserveOriginalWebp) {
    const manifest = originalManifest(p.manifestJson, items.length);
    for (const [i, item] of items.entries()) {
      const file = await encodeCollectionItem(item, spec);
      assertOriginalRow(manifest, await originalRow(item.index ?? i + 1, item.name, file.bytes, item.template || {}));
    }
  }
  if (!p.stagingId) {
    const staged = await stageCollectionFiles(spec, items, who, stage);
    Object.assign(p, {
      stagingId: staged.stagingId, manifestJson: staged.manifestJson, collectionJson: staged.collectionJson,
      itemCount: staged.itemCount, deployFeeLamports: staged.deployFeeLamports,
      preserveOriginalWebp: Boolean(spec.preserveOriginalWebp),
    });
    saveProgress(slug, p);
  }

  // 2. Fund once (manifest + collection.json + deploy tx + optional logo/banner + allowlists).
  const customPhases = hasCustomPhases(spec.phases);
  if (!p.deploySig && !p.funded) {
    stage("funding");
    let budget = await deployBudget(connection, burner, p);
    const extraImgs = (spec.logo ? 1 : 0) + (spec.banner ? 1 : 0);
    if (extraImgs) budget += extraImgs * estimateCost(Math.ceil((160 * 1024 * 4) / 3) + 128, { accountRent: 0 }).total;
    if (customPhases) {
      for (const ph of spec.phases) {
        if (ph.gate === "merkle" && ph.walletText) {
          const { text } = parseWalletList(ph.walletText);
          budget += estimateCost(new TextEncoder().encode(text).length, { accountRent: 0 }).total;
        }
      }
      budget += 1_000_000; // admin phase tx fees
    }
    await topUp(connection, wallet, burner.publicKey, budget);
    p.funded = true; saveProgress(slug, p);
  }

  // 2b. Inscribe any Merkle allowlist wallet lists permanently on Solana so the
  //     backend and anyone else can rebuild proofs straight from chain.
  if (!p.deploySig && customPhases) {
    p.phaseLists = p.phaseLists || {};
    for (let i = 0; i < spec.phases.length; i++) {
      const ph = spec.phases[i];
      if (ph.gate === "merkle" && !p.phaseLists[i]) {
        stage("phases_list", { index: i + 1 });
        p.phaseLists[i] = await inscribeAllowlist(connection, burner, ph.walletText || "", `allowlist-phase-${i + 1}.txt`);
        saveProgress(slug, p);
      }
    }
  }

  // 3. Inscribe the manifest.
  if (!p.manifestSig) {
    stage("manifest");
    p.manifestSig = await writer.codeIn({ connection, signer: burner }, p.manifestJson, "manifest.json", 0, "json");
    saveProgress(slug, p);
  }

  // 3b. Optional logo/banner: compress + inscribe as feed-row images (so
  //     gateway/img/{sig} serves them), then rebuild collection.json to point
  //     at those inscriptions.
  const resolve = async (x) => (typeof x === "function" ? await x() : x);
  const inscribeImage = async (imageData, maxEdge) => {
    const { bytes, mime } = await compressImage(imageData, { maxEdge });
    const row = { kind: "image", body: "data:" + mime + ";base64," + bytesToBase64(bytes), who };
    const signature = await writeFeedRow({ connection, burner, row: JSON.stringify(row), owner: wallet.publicKey });
    void notify(signature, { ...row, __signer: burnerPk }, { signer: who });
    return signature;
  };
  if (!p.deploySig && spec.logo && !p.logoSig) { stage("logo"); p.logoSig = await inscribeImage(await resolve(spec.logo), 512); saveProgress(slug, p); }
  if (!p.deploySig && spec.banner && !p.bannerSig) { stage("banner"); p.bannerSig = await inscribeImage(await resolve(spec.banner), 1024); saveProgress(slug, p); }
  if (!p.deploySig && (spec.logo || spec.banner) && !p.collFinal) {
    const r = await call("/creator/collection-json", { stagingId: p.stagingId, logoSig: p.logoSig, bannerSig: p.bannerSig });
    if (r.status !== 200) throw new Error((r.json && r.json.error) || "collection-json failed (" + r.status + ")");
    p.collectionJson = r.json.collectionJson; p.collFinal = true; saveProgress(slug, p);
  }

  // 4. Inscribe collection.json.
  if (!p.metaSig) {
    stage("collection");
    p.metaSig = await writer.codeIn({ connection, signer: burner }, p.collectionJson, "collection.json", 0, "json");
    saveProgress(slug, p);
  }

  // Save the signed identity before the RPC can accept it. Retries only
  // check that signature and finalize. Older receipts were saved after confirmation.
  let collection = p.collection;
  if (!p.deploySig) {
    const col = p.collectionSecret
      ? Keypair.fromSecretKey(Uint8Array.from(p.collectionSecret))
      : Keypair.generate();
    if (!p.collectionSecret) {
      p.collectionSecret = Array.from(col.secretKey);
      saveProgress(slug, p);
    }
    collection = col.publicKey.toBase58();
    stage("deploy");
    const d = await call("/creator/deploy", { stagingId: p.stagingId, creator: who, collection, payer: burnerPk, manifestSig: p.manifestSig, metaSig: p.metaSig });
    if (d.status === 404) { clearProgress(slug); throw new Error("the staged deploy expired; run it again"); }
    if (d.status !== 200) throw new Error((d.json && d.json.error) || "deploy build failed (" + d.status + ")");
    const tx = Transaction.from(base64ToBytes(d.json.transaction));
    tx.partialSign(burner, col);
    const wire = tx.serialize();
    const deploySig = base58(tx.signature);
    p = {
      wallet: who, burner: burnerPk, name: p.name, stagingId: p.stagingId, itemCount: p.itemCount,
      manifestSig: p.manifestSig, metaSig: p.metaSig, collection, registry: d.json.registry,
      deploySig, confirmed: false, lastValidBlockHeight: d.json.lastValidBlockHeight,
      phaseLists: p.phaseLists || null, phasesDone: false,
    };
    if (!saveProgress(slug, p)) {
      throw new Error("Could not save the signed deployment. Free up browser storage and retry.");
    }
    try {
      await connection.sendRawTransaction(wire);
    } catch {
      throw new Error("We could not verify the deployment submission. Check the original transaction.");
    }
    stage("confirm");
    const confirmed = await confirmOrCheck(connection, deploySig, tx.recentBlockhash, d.json.lastValidBlockHeight).catch(() => false);
    if (!confirmed) throw new Error("We could not confirm the deployment. Check the original transaction.");
  } else if (p.confirmed === false) {
    stage("confirm");
    const { value: [status] } = await connection.getSignatureStatuses([p.deploySig], { searchTransactionHistory: true });
    if (!status) {
      // Never seen and its blockhash is past: it can no longer land, so the next
      // run builds a fresh deployment from the same staged upload. Before that
      // point it may still land, and rebuilding would deploy (and charge) twice.
      if (p.lastValidBlockHeight && (await connection.getBlockHeight("confirmed")) > p.lastValidBlockHeight) {
        for (const k of ["deploySig", "confirmed", "lastValidBlockHeight", "collection", "registry"]) delete p[k];
        saveProgress(slug, p);
        throw new Error("The deployment transaction expired before it landed. Nothing was deployed; run it again.");
      }
      throw new Error("The original deployment is not confirmed yet.");
    }
    if (!["confirmed", "finalized"].includes(status.confirmationStatus)) throw new Error("The original deployment is not confirmed yet.");
    if (status.err) throw new Error("The original deployment failed on chain. Review its transaction before starting a new deployment.");
  }
  if (p.confirmed === false) {
    p.confirmed = true;
    saveProgress(slug, p);
  }

  // Older receipts kept the collection keypair instead of its address.
  collection ||= Keypair.fromSecretKey(Uint8Array.from(p.collectionSecret)).publicKey.toBase58();

  // Configure custom on-chain phases (admin-signed by the creator's wallet).
  if (customPhases && !p.phasesDone) {
    stage("phases");
    const lists = p.phaseLists || {};
    const resolved = spec.phases.map((ph, i) => {
      const base = {
        price: Number(ph.price) || 0,
        startAt: Number(ph.startAt) || 0,
        endAt: Number(ph.endAt) || 0,
        maxMints: Number(ph.maxMints) || 0,
        perWallet: Number(ph.perWallet) || 0,
        gate: ph.gate,
      };
      if (ph.gate === "merkle") {
        const info = lists[i] || { root: ph.root, listSig: ph.listSig };
        return { ...base, root: info.root, listSig: info.listSig };
      }
      if (ph.gate === "token") return { ...base, mint: ph.mint, minAmount: String(ph.minAmount || "1") };
      if (ph.gate === "nft") return { ...base, collection: ph.collection };
      return base;
    });
    await submitAdminPhases({ connection, wallet, burner, collection, phases: resolved, replaceDefault: true });
    p.phasesDone = true;
    saveProgress(slug, p);
  }

  stage("finalize");
  const f = await call("/creator/finalize", { stagingId: p.stagingId, deploySig: p.deploySig });
  if (f.status !== 200) {
    // A completed request can lose its response after the server records the
    // collection and removes the staged upload.
    const recorded = f.status === 404 ? await getCollection(encodeURIComponent(slug)).catch(() => null) : null;
    if (recorded?.collection !== collection || recorded.registry !== p.registry ||
        recorded.creator !== who || recorded.metaSig !== p.metaSig || recorded.manifestSig !== p.manifestSig) {
      throw new Error((f.json && f.json.error) || "finalize failed (" + f.status + ")");
    }
  }
  const refundLamports = await sweep(connection, burner, wallet.publicKey).catch(() => null);
  clearProgress(slug);
  const result = { slug, name: p.name || spec.name || slug, collection, registry: p.registry, deploySig: p.deploySig, itemCount: p.itemCount, refundLamports };
  stage("done", result);
  return result;
}
