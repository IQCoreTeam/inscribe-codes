// The mint engine for inscription NFTs (collection flow + 1/1 singles).
//
// The user signs ONE funding transfer; the reused burner then does everything
// with no further popups: pays the deposit, inscribes the item image (C),
// inscribes the canonical metadata (M), and lands the backend-co-signed
// register. Leftover sweeps back. Every step is checkpointed to localStorage so
// an interrupted mint resumes without re-paying.
//
// Contract with the backend (verified against its mint-e2e):
//   C = feed row {kind:"image", body:"data:<mime>;base64,<bytes>", who:<wallet>}
//       written with the user's inventory PDA referenced, exactly like a post.
//   M = writer.codeIn of the backend's /json body, inscribed verbatim.
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { writer } from "@iqlabs-official/solana-sdk";
import { estimateCost, getAccountRent, topUp, sweep, confirmOrCheck, TOKEN_ACCOUNT_RENT } from "./burner.js";
import { ataOf, createAtaIx, transferIx, tokenBalance, mintDecimals } from "./token.js";
import { writeFeedRow } from "./feed.js";
import { call, collection as getCollection, curOf } from "../services/nft-backend.js";
import { notify, imgUrl, posterUrl, mediaUrl, lockedCardUrl } from "../services/gateway.js";

// One popup funds the whole mint, so the budget is generous and the remainder
// sweeps back: price + the program's platform fee (the SOL deposit counts
// toward the price) + register-time rents + both inscriptions at their caps. A
// stock-priced mint pays the price and fee in the token (tokenDue) and budgets
// SOL for the two payee token accounts it may have to open instead.
const PLATFORM_FEE_BPS = 500; // must track the program constant
const ASSET_OVERHEAD = 12_000_000; // Core asset + record rent + register fee, swept back
const IMAGE_CAP_BYTES = 256 * 1024;
const META_CAP_BYTES = 4096;

const feeOf = (price) => Math.floor((price * PLATFORM_FEE_BPS) / 10000); // the program's integer division
const tokenDue = (col) => Number(col.priceLamports || 0) + feeOf(Number(col.priceLamports || 0));

export function mintBudget(col, accountRent) {
  const price = Number(col.priceLamports || 0);
  const deposit = Number(col.depositLamports || 0);
  const imageRowBytes = Math.ceil((IMAGE_CAP_BYTES * 4) / 3) + 128; // base64 + row wrapper
  const img = estimateCost(imageRowBytes, accountRent === undefined ? {} : { accountRent }).total;
  const meta = estimateCost(META_CAP_BYTES, { accountRent: 0 }).total; // accounts exist after C
  const paymentSol = curOf(col)
    ? deposit + (price > 0 ? 2 * TOKEN_ACCOUNT_RENT : 0)
    : Math.max(price, deposit) + feeOf(price);
  return paymentSol + ASSET_OVERHEAD + img + meta;
}

// ── Resume checkpoints ──────────────────────────────────────────────────────
const RKEY = (slug) => "ic_nft_mint_" + slug;
const loadProgress = (slug) => { try { return JSON.parse(localStorage.getItem(RKEY(slug)) || "null"); } catch (e) { return null; } };
const saveProgress = (slug, p) => { try { localStorage.setItem(RKEY(slug), JSON.stringify(p)); } catch (e) {} };
const clearProgress = (slug) => { try { localStorage.removeItem(RKEY(slug)); } catch (e) {} };
export const pendingMint = (slug) => loadProgress(slug);

// ── Shared helpers (also used by the deploy engine: one source) ─────────────
export function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}
export const base64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A transaction the burner alone signs and pays for.
async function burnerSend(connection, burner, instructions, what) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const tx = new Transaction({ recentBlockhash: blockhash, feePayer: burner.publicKey }).add(...instructions);
  tx.sign(burner);
  const sig = await connection.sendRawTransaction(tx.serialize());
  if (!(await confirmOrCheck(connection, sig, blockhash, lastValidBlockHeight))) throw new Error(what + " was not confirmed");
  return sig;
}

// The program pays the creator's and the platform's token accounts and requires
// both to exist. Open whichever is missing (normally neither after the first
// mint in that token).
async function openPayeeAccounts(connection, burner, col, mint) {
  const owners = [new PublicKey(col.treasury), new PublicKey(col.platformTreasury)];
  const found = await connection.getMultipleAccountsInfo(owners.map((o) => ataOf(o, mint)));
  const missing = owners.filter((o, i) => !found[i]);
  if (missing.length) await burnerSend(connection, burner, missing.map((o) => createAtaIx(burner.publicKey, o, mint)), "opening the payee token accounts");
}

async function fetchItemBytes(gatewayBase, arweaveId, sha256) {
  const res = await fetch((gatewayBase || "https://gateway.irys.xyz").replace(/\/$/, "") + "/" + arweaveId);
  if (!res.ok) throw new Error("could not fetch the item image (arweave " + res.status + ")");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if ((await sha256Hex(bytes)) !== sha256) throw new Error("the fetched image does not match the on-chain manifest hash");
  return bytes;
}

// POST /mint, interpreting the backend's states: a co-signed tx, an already
// confirmed reservation, a transient "retry", or a terminal rejection.
async function mintCall(slug, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await call("/c/" + slug + "/mint", body);
    if (r.status === 200) {
      if (r.json.status === "confirmed") return { confirmed: true, index: r.json.index };
      return { transaction: r.json.transaction, lastValidBlockHeight: r.json.lastValidBlockHeight, index: r.json.index };
    }
    if (r.status === 503) { // chain unreadable, not a verdict: keep the reservation alive and retry
      await call("/c/" + slug + "/reserve/touch", { reservationId: body.reservationId }).catch(() => {});
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
      continue;
    }
    if (r.status === 400) { clearProgress(slug); throw new Error("verification failed: " + ((r.json && r.json.reason) || "mismatch")); }
    if (r.status === 409 || r.status === 404) { clearProgress(slug); throw new Error((r.json && r.json.error) || "reservation is no longer valid; start a new mint"); }
    throw new Error((r.json && r.json.error) || "mint failed (" + r.status + ")");
  }
  throw new Error("verification is temporarily unavailable; try again in a moment");
}

async function sendRegister(connection, co, burner, asset) {
  const tx = Transaction.from(base64ToBytes(co.transaction));
  tx.partialSign(burner, asset);
  const sig = await connection.sendRawTransaction(tx.serialize());
  if (!(await confirmOrCheck(connection, sig, tx.recentBlockhash, co.lastValidBlockHeight))) throw new Error("register tx was not confirmed");
  return sig;
}

// Tell the backend the register tx landed so the grid lights the cell and the
// wallet's open-reservation count drops now, not at the next reconcile.
// 202 = the bit is not visible yet, ask again. Best-effort.
async function reportLanded(slug, reservationId) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await call("/c/" + slug + "/mint/landed", { reservationId }).catch(() => null);
    if (!r || r.status !== 202) return;
    await new Promise((res) => setTimeout(res, 1500));
  }
}

// Pre-check the live on-chain phase before funding or sending a non-refundable
// deposit, so closed phases, stale tabs, or mid-flight price increases fail
// before any SOL leaves the burner. Falls back to GET /c/:slug on backends that
// predate /phase.
async function refreshLivePhase(slug, col) {
  const r = await call("/c/" + slug + "/phase");
  if (r.status === 200 && r.json) {
    if (!r.json.open) throw new Error(r.json.reason || "no open mint phase right now");
    return {
      ...col,
      priceLamports: r.json.priceLamports ?? col.priceLamports,
      depositLamports: r.json.depositLamports ?? col.depositLamports,
      treasury: r.json.treasury || col.treasury,
    };
  }
  if (r.status === 404) {
    const fresh = await getCollection(slug);
    const now = Math.floor(Date.now() / 1000);
    if (fresh.startAt && now < fresh.startAt) throw new Error("mint has not started");
    if (fresh.endAt && now > fresh.endAt) throw new Error("mint has ended");
    if (fresh.maxSupply && fresh.minted >= fresh.maxSupply) throw new Error("sold out");
    return fresh;
  }
  throw new Error((r.json && r.json.error) || "could not verify live mint phase (" + r.status + ")");
}

// ── mint ────────────────────────────────────────────────────────────────────
// onStage(stage, extra): funding, deposit, reserve, image, metadata, register,
// confirming, done. onProgress drives the chunk bar for C.
export async function mint({ connection, wallet, burner, slug, collection, onStage, onProgress }) {
  const who = wallet.publicKey.toBase58();
  const burnerPk = burner.publicKey.toBase58();
  const stage = (s, x) => { try { onStage && onStage(s, x); } catch (e) {} };
  let col = collection || (await getCollection(slug));
  const cur = curOf(col);
  const mint = cur && new PublicKey(cur.mint);
  const decimals = cur && (await mintDecimals(connection, mint));

  // A saved mint is only resumable for the same wallet+burner (the reservation
  // and the co-sign are bound to them). Otherwise start clean.
  let p = loadProgress(slug);
  if (p && (p.wallet !== who || p.burner !== burnerPk)) p = null;
  p = p || { wallet: who, burner: burnerPk };
  const touch = () => (p.reservationId ? call("/c/" + slug + "/reserve/touch", { reservationId: p.reservationId }).catch(() => {}) : Promise.resolve());

  // 1. Fund once for the whole mint.
  if (!p.funded) {
    if (!p.reservationId && !p.depositSig) col = await refreshLivePhase(slug, col);
    stage("funding");
    const accountRent = await getAccountRent(connection, burner.publicKey);
    const dueTok = cur ? tokenDue(col) : 0;
    await topUp(connection, wallet, burner.publicKey, mintBudget(col, accountRent), cur && dueTok > 0 ? { ...cur, decimals, amount: dueTok } : null);
    p.funded = true; saveProgress(slug, p);
  }

  // 2. Deposit (burner -> creator treasury), then reserve an index.
  if (!p.reservationId) {
    if (!p.depositSig) {
      const live = await refreshLivePhase(slug, col);
      if (Number(live.priceLamports || 0) > Number(col.priceLamports || 0)) {
        delete p.funded; saveProgress(slug, p);
        throw new Error("mint price changed; press Resume to fund the new price");
      }
      col = live;
      if (Number(col.depositLamports) > 0) {
        stage("deposit");
        p.depositSig = await burnerSend(connection, burner, [SystemProgram.transfer({ fromPubkey: burner.publicKey, toPubkey: new PublicKey(col.treasury), lamports: Number(col.depositLamports) })], "deposit transfer");
        saveProgress(slug, p);
      }
    }
    stage("reserve");
    const r = await call("/c/" + slug + "/reserve", { wallet: who, burner: burnerPk, depositSig: p.depositSig || undefined });
    if (r.status !== 200) {
      if (r.status === 400 || r.status === 403 || r.status === 409) clearProgress(slug);
      throw new Error((r.json && r.json.error) || (r.status === 409 ? "that deposit was already used; start a new mint" : "reserve failed (" + r.status + ")"));
    }
    Object.assign(p, {
      reservationId: r.json.reservationId, index: r.json.index, arweaveId: r.json.arweaveId,
      imageSha256: r.json.imageSha256, imageMime: r.json.imageMime, name: r.json.name,
    });
    saveProgress(slug, p);
  }

  // 3. Image inscription C: fetch the bytes, check the manifest hash, write the
  //    exact feed row the verifier reproduces.
  if (!p.C) {
    stage("image", { index: p.index, name: p.name });
    await touch();
    const bytes = await fetchItemBytes(col.arweaveGateway, p.arweaveId, p.imageSha256);
    const row = { kind: "image", body: "data:" + p.imageMime + ";base64," + bytesToBase64(bytes), who };
    p.C = await writeFeedRow({ connection, burner, row: JSON.stringify(row), owner: wallet.publicKey, onProgress });
    saveProgress(slug, p);
    void notify(p.C, { ...row, __signer: burnerPk }, { signer: who });
  }

  // 4. Metadata inscription M: the canonical JSON from the backend, verbatim.
  if (!p.M) {
    stage("metadata");
    await touch();
    const jr = await call("/c/" + slug + "/json/" + p.index + "?c=" + p.C);
    if (jr.status !== 200) throw new Error((jr.json && jr.json.error) || "metadata json failed (" + jr.status + ")");
    p.M = await writer.codeIn({ connection, signer: burner }, jr.text, "nft-" + p.C + ".json", 0, "json");
    saveProgress(slug, p);
  }

  // 5. Register: the asset keypair is throwaway and client-held; persist it so
  //    a resume reuses the one the backend co-signed against.
  let asset;
  if (p.asset) asset = Keypair.fromSecretKey(Uint8Array.from(p.asset));
  else { asset = Keypair.generate(); p.asset = Array.from(asset.secretKey); saveProgress(slug, p); }
  stage("register");
  await touch();
  if (cur && tokenDue(col) > 0) await openPayeeAccounts(connection, burner, col, mint);
  let co = await mintCall(slug, { reservationId: p.reservationId, inscriptionSig: p.C, metaSig: p.M, asset: asset.publicKey.toBase58() });

  let mintSig = null;
  if (!co.confirmed) {
    stage("confirming");
    for (let attempt = 0; attempt < 3; attempt++) {
      try { mintSig = await sendRegister(connection, co, burner, asset); break; }
      catch (e) {
        if (attempt >= 2) throw e;
        // Blockhash likely aged out; ask for a fresh co-signed tx (replay path,
        // same reservation + asset) and resend. An expired tx cannot have landed.
        await touch();
        const fresh = await mintCall(slug, { reservationId: p.reservationId });
        if (fresh.confirmed) { mintSig = "(already landed)"; break; }
        co = fresh;
      }
    }
  }

  // 6. Report the landing, sweep, clear the checkpoint, report.
  if (p.reservationId) await reportLanded(slug, p.reservationId);
  if (cur) { // any of the token the register did not take goes back with the SOL
    const left = await tokenBalance(connection, burner.publicKey, mint).catch(() => 0);
    if (left) await burnerSend(connection, burner, [transferIx(burner.publicKey, wallet.publicKey, mint, left, decimals)], "token refund").catch(() => {});
  }
  await sweep(connection, burner, wallet.publicKey).catch(() => {});
  clearProgress(slug);
  const result = { slug, index: p.index, name: p.name, C: p.C, M: p.M, asset: asset.publicKey.toBase58(), mintSig };
  stage("done", result);
  return result;
}

// ── mintSingle ──────────────────────────────────────────────────────────────
// Turn an inscription the user already made (C, a feed row with who == wallet)
// into a 1/1 NFT in the global single collection. No reserve, no price, no
// Arweave: the content already exists on chain. Checkpointed under "single:"
// (collection slugs cannot contain ':', so no collision with mint keys).
// video: for a SolTube row, the signature of the inscription holding its mp4.
export async function mintSingle({ connection, wallet, burner, C, name, kind, video, onStage }) {
  const who = wallet.publicKey.toBase58();
  const burnerPk = burner.publicKey.toBase58();
  const stage = (s, x) => { try { onStage && onStage(s, x); } catch (e) {} };
  const key = "single:" + C;

  let p = loadProgress(key);
  if (p && (p.wallet !== who || p.burner !== burnerPk)) p = null;
  p = p || { wallet: who, burner: burnerPk };

  // 1. Fund once: just the metadata inscription + the register-time rents.
  if (!p.funded) {
    stage("funding");
    const accountRent = await getAccountRent(connection, burner.publicKey);
    const meta = estimateCost(META_CAP_BYTES, { accountRent }).total;
    await topUp(connection, wallet, burner.publicKey, meta + ASSET_OVERHEAD);
    p.funded = true; saveProgress(key, p);
  }

  // 2. Build + inscribe the metadata M (must name C in attributes.inscription).
  if (!p.M) {
    stage("metadata");
    const meta = {
      name,
      image: imgUrl(C),
      external_url: "https://solscan.io/tx/" + C,
      attributes: [
        { trait_type: "inscription", value: C },
        { trait_type: "kind", value: kind || "image" },
        { trait_type: "chain", value: "solana" },
      ],
    };
    // A video NFT: the gateway serves the row's poster at the image address
    // and the mp4 at the media address, named in the fields marketplaces play.
    // An encrypted inscription: the card of its ciphertext is the picture, and
    // the link goes to the viewer that asks for the password.
    if (kind === "locked") {
      meta.image = lockedCardUrl(C);
      meta.external_url = "https://iqlabs.dev/?menu=codein&post=" + C;
      meta.description = "Quantum inscribed: an encrypted Solana inscription, locked with hanLock. Only its password opens it.";
      meta.attributes.push({ trait_type: "encryption", value: "hanLock" });
    }
    if (video) {
      meta.image = posterUrl(C);
      meta.animation_url = mediaUrl(video);
      meta.external_url = "https://iqlabs.dev/?menu=soltube&v=" + C;
      meta.attributes.push({ trait_type: "video", value: video });
      meta.properties = { category: "video", files: [{ uri: meta.image, type: "image/webp" }, { uri: meta.animation_url, type: "video/mp4" }] };
    }
    p.M = await writer.codeIn({ connection, signer: burner }, JSON.stringify(meta), "single-" + C + ".json", 0, "json");
    saveProgress(key, p);
  }

  // 3. Asset keypair (persisted so a resume reuses the co-signed one).
  let asset;
  if (p.asset) asset = Keypair.fromSecretKey(Uint8Array.from(p.asset));
  else { asset = Keypair.generate(); p.asset = Array.from(asset.secretKey); saveProgress(key, p); }

  // 4. Register (the backend verifies who == wallet + M names C, then co-signs).
  stage("register");
  const r = await call("/single/mint", { wallet: who, burner: burnerPk, inscriptionSig: C, metaSig: p.M, asset: asset.publicKey.toBase58(), name });
  if (r.status === 503) throw new Error("verification is temporarily unavailable; try again in a moment");
  if (r.status !== 200) { if (r.status === 400) clearProgress(key); throw new Error((r.json && (r.json.reason || r.json.error)) || "single mint failed (" + r.status + ")"); }

  stage("confirming");
  const mintSig = await sendRegister(connection, r.json, burner, asset);
  await sweep(connection, burner, wallet.publicKey).catch(() => {});
  clearProgress(key);
  const result = { C, M: p.M, asset: asset.publicKey.toBase58(), mintSig, name };
  stage("done", result);
  return result;
}
