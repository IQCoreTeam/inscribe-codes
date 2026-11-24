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
import { Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction } from "@solana/web3.js";
import { writer } from "@iqlabs-official/solana-sdk";
import { estimateCost, getAccountRent, topUp, sweep, confirmOrCheck, TOKEN_ACCOUNT_RENT } from "./burner.js";
import { ataOf, createAtaIx, transferIx, tokenBalance, mintDecimals } from "./token.js";
import { writeFeedRow } from "./feed.js";
import { call, collection as getCollection, curOf } from "../services/nft-backend.js";
import { notify, imgUrl, posterUrl, mediaUrl, lockedCardUrl } from "../services/gateway.js";

// One popup funds the whole mint, so the budget is generous and the remainder
// sweeps back: deposit + price + the program's platform fee + register-time
// rents + both inscriptions at their caps. A stock-priced mint pays the price
// and fee in the token (tokenDue) and budgets SOL for the two payee token
// accounts it may have to open instead.
const PLATFORM_FEE_BPS = 500; // must track the program constant
const ASSET_OVERHEAD = 12_000_000; // Core asset + record rent + register fee, swept back
const PASS_RENT = 1_500_000; // Pass PDA rent + claim_pass tx fee, swept back if unused
const IMAGE_CAP_BYTES = 256 * 1024;
const META_CAP_BYTES = 4096;

export const feeOf = (price) => Math.floor((price * PLATFORM_FEE_BPS) / 10000); // the program's integer division
export const tokenDue = (col) => Number(col.priceLamports || 0) + feeOf(Number(col.priceLamports || 0));

export function mintBudget(col, accountRent, opts = {}) {
  const price = Number(col.priceLamports || 0);
  const imageRowBytes = Math.ceil((IMAGE_CAP_BYTES * 4) / 3) + 128; // base64 + row wrapper
  const img = estimateCost(imageRowBytes, accountRent === undefined ? {} : { accountRent }).total;
  const meta = estimateCost(META_CAP_BYTES, { accountRent: 0 }).total; // accounts exist after C
  const passExtra = opts.needsPass && !opts.hasPass ? PASS_RENT : 0;
  // The SOL deposit is part of the price (paid first, netted at mint), not on top of it.
  return (curOf(col) ? 2 * TOKEN_ACCOUNT_RENT : price + feeOf(price)) + ASSET_OVERHEAD + passExtra + img + meta;
}

// ── Resume checkpoints ──────────────────────────────────────────────────────
const RKEY = (slug) => "ic_nft_mint_" + slug;
const loadProgress = (slug) => { try { return JSON.parse(localStorage.getItem(RKEY(slug)) || "null"); } catch (e) { return null; } };
const saveProgress = (slug, p) => { try { localStorage.setItem(RKEY(slug), JSON.stringify(p)); } catch (e) {} };
const clearProgress = (slug) => { try { localStorage.removeItem(RKEY(slug)); } catch (e) {} };
export const pendingMint = (slug) => loadProgress(slug);

// ── Shared helpers (also used by the deploy engine: one source) ─────────────
export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  return btoa(bin);
}
export const base64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
export async function sha256Hex(bytes) {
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

// The co-signed mint arrives as a v0 transaction (through the backend's lookup
// table) or a legacy one; VersionedTransaction reads both and keeps the
// registrar's signature while the burner and the asset key add theirs.
async function sendRegister(connection, co, burner, asset) {
  const tx = VersionedTransaction.deserialize(base64ToBytes(co.transaction));
  tx.sign([burner, asset]);
  const sig = await connection.sendRawTransaction(tx.serialize());
  if (!(await confirmOrCheck(connection, sig, tx.message.recentBlockhash, co.lastValidBlockHeight))) throw new Error("register tx was not confirmed");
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

// ── mint ────────────────────────────────────────────────────────────────────
// onStage(stage, extra): funding, deposit, reserve, image, metadata, register,
// confirming, done. onProgress drives the chunk bar for C.
export async function mint({ connection, wallet, burner, slug, collection, phaseId, onStage, onProgress }) {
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

  // A fresh mint asks the chain's phase what it costs and whether this wallet
  // qualifies before any SOL moves: the page's copy of the price can be stale,
  // and a closed, full, or ineligible phase would refuse the reservation.
  if (!p.funded) {
    const qs = new URLSearchParams({ wallet: who });
    if (phaseId !== undefined && phaseId !== null) qs.set("phaseId", String(phaseId));
    const live = await call("/c/" + slug + "/phase?" + qs.toString());
    if (live.status !== 200) throw new Error((live.json && live.json.error) || "could not check the mint phase (" + live.status + ")");
    if (!live.json.open) throw new Error(live.json.reason || "mint phase is not open for this wallet");
    col = { ...col, priceLamports: live.json.priceLamports, depositLamports: live.json.depositLamports, treasury: live.json.treasury };
    p.phaseId = live.json.phaseId ?? phaseId ?? 0;
    p.needsPass = !!live.json.needsPass;
    p.hasPass = !!live.json.hasPass;
    p.passClaimed = !!live.json.hasPass;
  }

  // 1. Fund once for the whole mint.
  if (!p.funded) {
    stage("funding");
    const accountRent = await getAccountRent(connection, burner.publicKey);
    await topUp(
      connection,
      wallet,
      burner.publicKey,
      mintBudget(col, accountRent, { needsPass: p.needsPass, hasPass: p.hasPass }),
      cur && { ...cur, decimals, amount: tokenDue(col) }
    );
    p.funded = true; saveProgress(slug, p);
  }

  // 1b. Claim on-chain mint pass when the phase carries a Merkle list or a
  //     per-wallet cap. The burner pays rent & signs with zero extra popup.
  if (p.needsPass && !p.passClaimed) {
    stage("pass");
    const cp = await call("/c/" + slug + "/claim-pass", { wallet: who, payer: burnerPk, phaseId: p.phaseId ?? 0 });
    if (cp.status !== 200) throw new Error((cp.json && cp.json.error) || "could not claim mint pass (" + cp.status + ")");
    if (!cp.json.alreadyClaimed) {
      const tx = Transaction.from(base64ToBytes(cp.json.transaction));
      tx.partialSign(burner);
      const sig = await connection.sendRawTransaction(tx.serialize());
      if (!(await confirmOrCheck(connection, sig, tx.recentBlockhash, cp.json.lastValidBlockHeight))) {
        throw new Error("mint pass transaction was not confirmed");
      }
    }
    p.passClaimed = true; saveProgress(slug, p);
  }

  // 2. Deposit (burner -> creator treasury), then reserve an index.
  if (!p.reservationId) {
    if (Number(col.depositLamports) > 0 && !p.depositSig) {
      stage("deposit");
      p.depositSig = await burnerSend(connection, burner, [SystemProgram.transfer({ fromPubkey: burner.publicKey, toPubkey: new PublicKey(col.treasury), lamports: Number(col.depositLamports) })], "deposit transfer");
      saveProgress(slug, p);
    }
    stage("reserve");
    const r = await call("/c/" + slug + "/reserve", {
      wallet: who,
      burner: burnerPk,
      depositSig: p.depositSig || undefined,
      phaseId: p.phaseId !== undefined && p.phaseId !== null ? p.phaseId : undefined,
    });
    if (r.status !== 200) {
      if (r.status === 409) { clearProgress(slug); throw new Error("that deposit was already used; start a new mint"); }
      throw new Error((r.json && r.json.error) || "reserve failed (" + r.status + ")");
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
  if (cur) await openPayeeAccounts(connection, burner, col, mint);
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
  const refundLamports = await sweep(connection, burner, wallet.publicKey).catch(() => null);
  clearProgress(slug);
  const result = { slug, refundLamports, index: p.index, name: p.name, C: p.C, M: p.M, asset: asset.publicKey.toBase58(), mintSig };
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
