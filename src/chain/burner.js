// The deterministic burner wallet and its funding economics. One fixed-message
// wallet signature derives the same keypair every time (and the SAME keypair
// iqlabs.dev derives: the message below is a cross-site protocol constant, so
// the one-time account-init rent is paid once per user, ever). The user's
// wallet signs only funding transfers; the burner signs everything else.
//
// The signature is key material. Never log or transmit it.
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { contract, constants } from "@iqlabs-official/solana-sdk";
import { createAtaIx, transferIx, tokenBalance } from "./token.js";

const DERIVE_MESSAGE =
  "IQ6900 code-in burner v1. Sign to unlock your inscription wallet. This costs nothing and never leaves your browser.";

export async function deriveBurner(signMessage) {
  const signature = await signMessage(new TextEncoder().encode(DERIVE_MESSAGE));
  const seed = new Uint8Array(await crypto.subtle.digest("SHA-256", signature));
  return Keypair.fromSeed(seed);
}

const TX_FEE = 5000; // lamports per signature
const CHUNK_BYTES = 3600; // v1 chunk payload budget (SDK CHUNK_SIZE_V1)
const ACCOUNT_OVERHEAD = 128; // Solana account header bytes
const SESSION_SPACE = 94; // session PDA rent budget bytes; overshoot sweeps back
const USER_STATE_SPACE = 8 + 32 + 4 + 1000 + 4 + 90 + 8;
// SIMD-0437 fallback (5,080 lamports/byte) before live RPC rent is observed.
const FALLBACK_LAMPORTS_PER_BYTE = 5080;
const INIT_RENT_BYTES =
  constants.CODE_ACCOUNT_SPACE + constants.USER_INVENTORY_SPACE + USER_STATE_SPACE + 3 * ACCOUNT_OVERHEAD;
// Rent budget for one Token-2022 account of a stock mint (its extensions make
// the account a little larger than the 165-byte base).
export const TOKEN_ACCOUNT_RENT = 3000000;
// Headroom for fee variance and orphaned retry sessions; swept back after.
const MARGIN = 10000000;

// Live Solana rent baseline, refreshed from getMinimumBalanceForRentExemption.
// A system account may not sit at 0 < balance < rent-exempt minimum; both the
// burner fee-payer floor and the funding wallet floor track this live minimum.
let rentMin = ACCOUNT_OVERHEAD * FALLBACK_LAMPORTS_PER_BYTE;
let sessionRent = (SESSION_SPACE + ACCOUNT_OVERHEAD) * FALLBACK_LAMPORTS_PER_BYTE;
let initRent = INIT_RENT_BYTES * FALLBACK_LAMPORTS_PER_BYTE;
const rentCache = new WeakMap();
const RENT_TTL_MS = 5 * 60 * 1000;

async function syncRent(connection) {
  if (!connection || typeof connection.getMinimumBalanceForRentExemption !== "function") return rentMin;
  const cached = rentCache.get(connection);
  if (cached && Date.now() - cached.at < RENT_TTL_MS) {
    rentMin = cached.rentMin;
    sessionRent = cached.sessionRent;
    initRent = cached.initRent;
    return rentMin;
  }
  try {
    const [min, session] = await Promise.all([
      connection.getMinimumBalanceForRentExemption(0),
      connection.getMinimumBalanceForRentExemption(SESSION_SPACE),
    ]);
    if (Number.isFinite(min) && min > 0 && Number.isFinite(session) && session > 0) {
      rentMin = min;
      sessionRent = session;
      initRent = Math.ceil((min * INIT_RENT_BYTES) / ACCOUNT_OVERHEAD);
      rentCache.set(connection, { rentMin, sessionRent, initRent, at: Date.now() });
    }
  } catch {
    // Keep last observed live rent or SIMD-0437 fallback if baseline lookup fails.
  }
  return rentMin;
}

// On-chain write fee charged by the program at finalize, per upload method
// (verified against mainnet transfers): direct 0.001, linked-list 0.003,
// session (10+ chunks) 0.005 SOL. A single chunk near the 3.6KB cap can still
// overflow the 3.4KB inline budget and fall to the linked list, so only
// clearly-inline sizes get the direct fee.
const writeFee = (chunks, byteLength) =>
  chunks >= 10 ? 5000000 : chunks === 1 && byteLength <= 3000 ? 1000000 : 3000000;

export function estimateCost(byteLength, { accountRent = initRent } = {}) {
  const chunks = Math.max(1, Math.ceil(byteLength / CHUNK_BYTES));
  const network = (chunks + 2) * TX_FEE; // chunks + create-session + finalize
  const codeInFee = writeFee(chunks, byteLength);
  const rent = sessionRent + accountRent;
  return { chunks, network, codeInFee, rent, total: network + codeInFee + rent + rentMin + MARGIN };
}

// Quote only the missing or undersized inscription accounts, so a returning
// user's funding popup asks for the real amount instead of the init worst case.
export async function getAccountRent(connection, publicKey) {
  const accounts = [
    [contract.getCodeAccountPda(publicKey), constants.CODE_ACCOUNT_SPACE],
    [contract.getUserInventoryPda(publicKey), constants.USER_INVENTORY_SPACE],
    [contract.getUserPda(publicKey), USER_STATE_SPACE],
  ];
  const existing = await connection.getMultipleAccountsInfo(accounts.map(([address]) => address));
  for (const account of existing) {
    if (account && !account.owner.equals(contract.PROGRAM_ID)) throw new Error("unexpected inscription account owner");
  }
  const [rents] = await Promise.all([
    Promise.all(accounts.map(async ([, size], i) => {
      const account = existing[i];
      if (account && account.data.length >= size) return 0;
      const rent = await connection.getMinimumBalanceForRentExemption(size);
      return Math.max(0, rent - ((account && account.lamports) || 0));
    })),
    syncRent(connection),
  ]);
  return rents.reduce((total, rent) => total + rent, 0);
}

// Fund the burner up to `target` lamports, and (for a stock-priced mint) up to
// `token.amount` raw units of `token.mint`, sending only the shortfalls. The
// user signs this one transaction. An expired transaction can never land, so a
// fresh-blockhash retry cannot double-spend, and the shortfalls are recomputed
// each attempt.
export async function topUp(connection, wallet, burnerPubkey, target, token) {
  const mint = token && new PublicKey(token.mint);
  const short = async () => ({
    sol: Math.max(0, target - (await connection.getBalance(burnerPubkey))),
    tok: token ? Math.max(0, token.amount - (await tokenBalance(connection, burnerPubkey, mint))) : 0,
  });
  const first = await short();
  if (!first.sol && !first.tok) return;
  const walletBal = await connection.getBalance(wallet.publicKey);
  const minRent = await syncRent(connection);
  // The wallet also pays the burner's token account rent the first time.
  const solNeed = first.sol + TX_FEE + minRent + (first.tok ? TOKEN_ACCOUNT_RENT : 0);
  if (walletBal < solNeed) {
    throw new Error(
      "insufficient SOL in your wallet: need ~" + (solNeed / 1e9).toFixed(4) +
      " SOL (~" + (minRent / 1e9).toFixed(4) + " of it must stay in your wallet for rent), have " + (walletBal / 1e9).toFixed(4) +
      " SOL. fund the connected wallet and retry.",
    );
  }
  if (first.tok) {
    const have = await tokenBalance(connection, wallet.publicKey, mint);
    if (have < first.tok) {
      const units = (raw) => String(raw / 10 ** token.decimals);
      // shortToken lets the page offer a swap instead of showing this as an error.
      throw Object.assign(new Error("insufficient " + token.symbol + " in your wallet: need " + units(first.tok) + ", have " + units(have) + ". this mint is paid in " + token.symbol + "."), { shortToken: { need: first.tok, have } });
    }
  }
  const expiredTwice = () => new Error("funding transfer expired twice (slow wallet approval or congested RPC). nothing was spent; retry, or add your own RPC.");
  for (let attempt = 0; ; attempt++) {
    const need = attempt ? await short() : first;
    if (!need.sol && !need.tok) return;
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: wallet.publicKey });
    if (need.sol) tx.add(SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: burnerPubkey, lamports: need.sol }));
    if (need.tok) tx.add(createAtaIx(wallet.publicKey, burnerPubkey, mint), transferIx(wallet.publicKey, burnerPubkey, mint, need.tok, token.decimals));
    const signed = await wallet.signTransaction(tx);
    let sig;
    try { sig = await sendRaw(connection, signed); }
    catch (e) {
      // The blockhash can expire BEFORE the send while the approval popup sits
      // open; preflight then reports "Blockhash not found" - same harmless expiry.
      if (!/blockhash not found/i.test(String(e && e.message))) throw e;
      if (attempt >= 1) throw expiredTwice();
      continue;
    }
    if (await confirmOrCheck(connection, sig, blockhash, lastValidBlockHeight)) return;
    const after = await short();
    if (!after.sol && !after.tok) return;
    if (attempt >= 1) throw expiredTwice();
  }
}

// Confirm, but do not trust "block height exceeded" blindly: on congested
// public RPCs the tx frequently lands anyway, so poll before giving up.
export async function confirmOrCheck(connection, sig, blockhash, lastValidBlockHeight) {
  try {
    const result = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (result.value.err) throw new Error("transfer " + sig + " failed: " + JSON.stringify(result.value.err));
    return true;
  } catch (e) {
    if (!e || e.name !== "TransactionExpiredBlockheightExceededError") throw e;
    for (let i = 0; i < 5; i++) {
      const st = (await connection.getSignatureStatuses([sig])).value[0];
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        if (st.err) throw new Error("transfer " + sig + " failed: " + JSON.stringify(st.err));
        return true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    return false;
  }
}

// Fold preflight simulation logs into the thrown error so the UI shows the
// real on-chain cause, not just "simulation failed".
async function sendRaw(connection, signed) {
  try {
    return await connection.sendRawTransaction(signed.serialize());
  } catch (e) {
    let logs = e && e.logs;
    if (!logs && e && typeof e.getLogs === "function") { try { logs = await e.getLogs(connection); } catch (err) {} }
    if (logs && logs.length) e.message = (e.message || "send failed") + " | logs: " + logs.join(" ; ");
    throw e;
  }
}

// Refund the burner's leftover to the wallet. Best-effort callers catch: an
// inscription already on-chain must never surface a sweep hiccup as failure.
export async function sweep(connection, burner, to) {
  const balance = await connection.getBalance(burner.publicKey);
  if (balance <= TX_FEE) return 0;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const tx = new Transaction({ recentBlockhash: blockhash, feePayer: burner.publicKey }).add(
    SystemProgram.transfer({ fromPubkey: burner.publicKey, toPubkey: to, lamports: balance - TX_FEE }),
  );
  tx.sign(burner);
  const sig = await sendRaw(connection, tx);
  if (!(await confirmOrCheck(connection, sig, blockhash, lastValidBlockHeight))) {
    throw new Error("refund transfer " + sig + " was not confirmed; check its status before retrying");
  }
  return balance - TX_FEE;
}
