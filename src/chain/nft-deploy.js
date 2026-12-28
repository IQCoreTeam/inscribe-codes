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
import { UPLOAD_SPEED } from "./rpc.js";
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

// A collection is deployed with one open phase at its price. Anything else the
// creator set up (more phases, a gate, a window, a cap, a name) takes a second,
// creator-signed transaction.
export const hasCustomPhases = (phases) => phases.length > 1 ||
  phases.some((p) => p.gate !== "open" || p.startAt || p.endAt || p.maxMints || p.perWallet || p.name !== "Public");

const listBytes = (walletText) => new TextEncoder().encode(parseWalletList(walletText).text).length;

// A wallet list goes on chain as an inscription; the phase stores its Merkle
// root and the inscription's signature, so anyone can rebuild the proofs.
async function inscribeAllowlist(connection, burner, walletText) {
  const { wallets, text } = parseWalletList(walletText);
  const { rootHex } = await buildMerkleTree(wallets);
  return { root: rootHex, listSig: await writer.codeIn({ connection, signer: burner }, text, "allowlist.txt", 0, "text/plain", undefined, UPLOAD_SPEED) };
}

// A phase (views/nft/phases.js) as /creator/phases-tx takes it. `list` is the
// freshly inscribed wallet list of a drafted list phase.
const phaseConfig = (p, list) => ({
  name: p.name, price: p.priceLamports, startAt: p.startAt, endAt: p.endAt, maxMints: p.maxMints, perWallet: p.perWallet, gate: p.gate,
  ...(p.gate === "merkle" ? list || { root: p.gateInfo.root, listSig: p.gateInfo.listSig }
    : p.gate === "token" ? { mint: p.gateInfo.mint, minAmount: p.gateInfo.minAmount }
    : p.gate === "nft" ? { collection: p.gateInfo.collection } : {}),
});

// Build, creator-sign, send and confirm a phase change. The burner pays the
// fee when there is one. Returns the last signature: its memo carries the
// phase names, which the backend records from the landed transaction.
async function sendPhaseChange({ connection, wallet, burner, collection, body }) {
  const admin = wallet.publicKey.toBase58();
  const res = await call("/creator/phases-tx", { collection, admin, payer: burner ? burner.publicKey.toBase58() : admin, ...body });
  if (res.status !== 200) throw new Error((res.json && res.json.error) || "could not build the phase change (" + res.status + ")");
  let sig;
  for (const b64 of res.json.transactions) {
    const signed = await wallet.signTransaction(Transaction.from(base64ToBytes(b64)));
    if (burner) signed.partialSign(burner);
    sig = await connection.sendRawTransaction(signed.serialize());
    if (!(await confirmOrCheck(connection, sig, signed.recentBlockhash, res.json.lastValidBlockHeight))) {
      throw new Error("the phase change was not confirmed");
    }
  }
  return sig;
}

const recordPhaseNames = async (slug, signature) => {
  const r = await call("/c/" + slug + "/phases-landed", { signature });
  if (r.status !== 200) throw new Error((r.json && r.json.error) || "phase names were not recorded (" + r.status + ")");
};

// A creator action with no transaction and no fee: the creator signs a
// short-lived message the backend checks against the registry's on-chain admin.
// The lines must match the backend's message builders byte for byte.
async function signedAdmin(wallet, title, registry, extra = []) {
  const health = await call("/health");
  if (health.status !== 200) throw new Error("could not reach the mint service (" + health.status + ")");
  const expires = Math.floor(Date.now() / 1000) + 240;
  const signature = await wallet.signMessage(new TextEncoder().encode([
    title, "Network: " + health.json.cluster, "Registry: " + registry, ...extra, "Expires (Unix seconds): " + expires,
  ].join("\n")));
  return { admin: wallet.publicKey.toBase58(), expires, signature: bytesToBase64(signature) };
}

// A collection launched in sequential order can hand out what is left in the
// shuffle committed at launch. One way.
export async function shuffleRemaining({ wallet, col }) {
  const body = await signedAdmin(wallet, "Inscribe NFT: switch remaining mint reservations to shuffled order", col.registry);
  const r = await call("/c/" + col.slug + "/shuffle", body);
  if (r.status !== 200) throw new Error((r.json && r.json.error) || "the order was not changed (" + r.status + ")");
}

// The per-collection ban list. Reading needs the creator's signature too: the
// list is never public, a listed wallet only ever sees a generic error. The
// write signature covers the exact list through its hash.
export async function fetchBanList({ wallet, col }) {
  const body = await signedAdmin(wallet, "Inscribe NFT: view the collection ban list", col.registry);
  const r = await call("/c/" + col.slug + "/banlist/view", body);
  if (r.status !== 200) throw new Error((r.json && r.json.error) || "could not load the list (" + r.status + ")");
  return r.json.wallets;
}

export async function saveBanList({ wallet, col, wallets }) {
  const hash = await sha256Hex(new TextEncoder().encode(wallets.join("\n")));
  const body = await signedAdmin(wallet, "Inscribe NFT: replace the collection ban list", col.registry, ["Wallets (sha256): " + hash]);
  const r = await call("/c/" + col.slug + "/banlist", { ...body, wallets });
  if (r.status !== 200) throw new Error((r.json && r.json.error) || "the list was not saved (" + r.status + ")");
  return r.json.wallets;
}

// Manage phases: one change to a live collection. A new wallet list is paid for
// and inscribed by the burner first (one funding approval), then the creator
// signs the change itself.
//   change: { mode: new|edit|replace|delete, phase, prev }; full: the collection
//   already has the most phases it can hold.
export async function changePhase({ connection, wallet, ensureBurner, col, change: { mode, phase, prev }, full, onStep }) {
  let burner, list;
  if (phase && phase.walletText) {
    burner = await ensureBurner();
    onStep("Approve the list upload in your wallet…");
    await topUp(connection, wallet, burner.publicKey,
      estimateCost(listBytes(phase.walletText), { accountRent: await getAccountRent(connection, burner.publicKey) }).total + 1_000_000);
    onStep("Uploading the wallet list…");
    list = await inscribeAllowlist(connection, burner, phase.walletText);
  }
  const add = { op: "add", config: phase && phaseConfig(phase, list) }, remove = { op: "remove", id: prev && prev.id };
  // A replaced list is a new phase; the old one goes in the same transaction.
  const ops = mode === "delete" ? [remove] : mode === "edit" ? [{ op: "update", id: prev.id, config: add.config }]
    : mode === "replace" ? (full ? [remove, add] : [add, remove]) : [add];
  onStep("Approve the phase change in your wallet…");
  const sig = await sendPhaseChange({ connection, wallet, burner, collection: col.collection, body: { ops } });
  onStep("Saving…");
  if (mode !== "delete") await recordPhaseNames(col.slug, sig);
  if (burner) await sweep(connection, burner, wallet.publicKey).catch(() => {});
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
    banned: spec.banned || [],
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
      phases: spec.phases,
    });
    saveProgress(slug, p);
  }

  // 2. Fund once (manifest + collection.json + deploy tx + optional logo/banner + wallet lists).
  const customPhases = hasCustomPhases(p.phases || []);
  if (!p.deploySig && !p.funded) {
    stage("funding");
    let budget = await deployBudget(connection, burner, p);
    const extraImgs = (spec.logo ? 1 : 0) + (spec.banner ? 1 : 0);
    if (extraImgs) budget += extraImgs * estimateCost(Math.ceil((160 * 1024 * 4) / 3) + 128, { accountRent: 0 }).total;
    if (customPhases) {
      for (const ph of p.phases) if (ph.walletText) budget += estimateCost(listBytes(ph.walletText), { accountRent: 0 }).total;
      budget += 1_000_000; // phase transaction fees
    }
    await topUp(connection, wallet, burner.publicKey, budget);
    p.funded = true; saveProgress(slug, p);
  }

  // 2b. Inscribe the wallet lists of list phases.
  if (customPhases) {
    p.phaseLists = p.phaseLists || {};
    for (let i = 0; i < p.phases.length; i++) {
      if (p.phases[i].walletText && !p.phaseLists[i]) {
        stage("phases_list", { name: p.phases[i].name });
        p.phaseLists[i] = await inscribeAllowlist(connection, burner, p.phases[i].walletText);
        saveProgress(slug, p);
      }
    }
  }

  // 3. Inscribe the manifest.
  if (!p.manifestSig) {
    stage("manifest");
    p.manifestSig = await writer.codeIn({ connection, signer: burner }, p.manifestJson, "manifest.json", 0, "json", undefined, UPLOAD_SPEED);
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
      phases: p.phases, phaseLists: p.phaseLists, phasesSig: p.phasesSig,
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

  // The creator's phases replace the open one the deploy created. This is the
  // creator's own signature: the registry answers to their wallet, not the burner.
  if (customPhases && !p.phasesSig) {
    stage("phases");
    p.phasesSig = await sendPhaseChange({
      connection, wallet, burner, collection,
      body: { phases: p.phases.map((ph, i) => phaseConfig(ph, p.phaseLists[i])), replaceDefault: true },
    });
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
  // The collection exists for the backend only now, so the names go in after.
  if (p.phasesSig) await recordPhaseNames(slug, p.phasesSig);
  const refundLamports = await sweep(connection, burner, wallet.publicKey).catch(() => null);
  clearProgress(slug);
  const result = { slug, name: p.name || spec.name || slug, collection, registry: p.registry, deploySig: p.deploySig, itemCount: p.itemCount, refundLamports };
  stage("done", result);
  return result;
}
