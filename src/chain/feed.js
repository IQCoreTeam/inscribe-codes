// The on-chain identity of the tables this site writes and the funded write
// flow into them. The feed is shared with iqlabs.dev (same db_root/table), so
// an inscription made here lists on the board there. Rows: { kind, body, who }.
import { contract, writer, utils } from "@iqlabs-official/solana-sdk";
import { estimateCost, getAccountRent, topUp, sweep } from "./burner.js";

export const DB_ROOT_LABEL = "iq6900-codein-feed-v1";
export const FEED_LABEL = "global-feed";

const programId = contract.createInstructionBuilder().programId;
const dbRootSeed = utils.toSeedBytes(DB_ROOT_LABEL);
const feedSeed = utils.toSeedBytes(FEED_LABEL);
export const feedTablePda = contract.getTablePda(contract.getDbRootPda(dbRootSeed, programId), feedSeed, programId);
// SolTube's video list on iqlabs.dev, a sibling table under the same db_root.
// Rows: { src, title, poster, dur, res, size, who }; src is the signature of
// the inscription that holds the mp4, so a list read never carries a video.
const soltubeSeed = utils.toSeedBytes("soltube");
export const soltubeTablePda = contract.getTablePda(contract.getDbRootPda(dbRootSeed, programId), soltubeSeed, programId);

// The launch registry: one small row per launched coin, in its own table so
// listing coins never carries the feed's images. Rows:
// { mint, name, symbol, src, meta, pair, at, who }; at is seconds.
const tokensSeed = utils.toSeedBytes("tokens");
export const tokensTablePda = contract.getTablePda(contract.getDbRootPda(dbRootSeed, programId), tokensSeed, programId);

// Write one feed row, funding-free: the burner must already hold enough.
// Referencing the owner's inventory PDA makes the same tx index under both the
// board (feed table) and the owner wallet's inventory (CLAUDE.md exception).
export function writeFeedRow({ connection, burner, row, owner, speed, onProgress }) {
  const userInvPda = contract.getUserInventoryPda(owner, programId);
  return writer.writeRow(connection, burner, dbRootSeed, feedSeed, row, false, [userInvPda], { speed, onProgress });
}

// The funded lifecycle of one row: estimate, top up from the user's wallet
// (one signature), `write` with one in-place retry, sweep leftover.
async function fundedWrite({ connection, wallet, burner, row, write, onRetry }) {
  const bytes = new TextEncoder().encode(row).length;
  const { total } = estimateCost(bytes, { accountRent: await getAccountRent(connection, burner.publicKey) });
  await topUp(connection, wallet, burner.publicKey, total);

  let sig;
  for (let attempt = 1; ; attempt++) {
    try {
      sig = await write();
      break;
    } catch (e) {
      // One in-place retry: the burner keeps the funds, the SDK already
      // absorbs false expiries at the chunk level, and more passes would only
      // fight rate limits. The UI offers a manual retry beyond this.
      if (attempt >= 2) throw e;
      if (onRetry) onRetry(attempt);
      await topUp(connection, wallet, burner.publicKey,
        estimateCost(bytes, { accountRent: await getAccountRent(connection, burner.publicKey) }).total);
    }
  }

  await sweep(connection, burner, wallet.publicKey).catch((e) => console.warn("[feed] sweep skipped:", e && e.message));
  return sig;
}

export async function inscribeRow({ connection, wallet, burner, kind, body, speed, onProgress, onRetry }) {
  const row = JSON.stringify({ kind, body, who: wallet.publicKey.toBase58() });
  const sig = await fundedWrite({ connection, wallet, burner, row, onRetry,
    write: () => writeFeedRow({ connection, burner, row, owner: wallet.publicKey, speed, onProgress }) });
  return { sig, row };
}

// Record a launched coin in the registry. `token` is the row without `who`.
export async function recordLaunch({ connection, wallet, burner, token }) {
  const row = { ...token, who: wallet.publicKey.toBase58() };
  const sig = await fundedWrite({ connection, wallet, burner, row: JSON.stringify(row),
    write: () => writer.writeRow(connection, burner, dbRootSeed, tokensSeed, JSON.stringify(row), false, [], { speed: "light" }) });
  return { sig, row };
}

// A plain code-in write with no table row: a launched coin's Metaplex metadata
// JSON. The returned signature becomes the coin's on-chain uri path, so the
// JSON reassembles from Solana alone.
export async function inscribeMeta({ connection, wallet, burner, json }) {
  const bytes = new TextEncoder().encode(json).length;
  const { total } = estimateCost(bytes, { accountRent: await getAccountRent(connection, burner.publicKey) });
  await topUp(connection, wallet, burner.publicKey, total);
  const sig = await writer.codeIn({ connection, signer: burner }, json, "metadata.json", 0, "json");
  await sweep(connection, burner, wallet.publicKey).catch((e) => console.warn("[feed] meta sweep skipped:", e && e.message));
  return { sig };
}

const bytesOf = (text) => new TextEncoder().encode(text).length;
const videoRow = (src, card, owner) => JSON.stringify({ src, ...card, who: owner.toBase58() });

// What a video upload asks the wallet for, in estimateCost's shape: the mp4,
// its SolTube row, and the poster written to the feed as the image of the coin
// launched from it. The one-time account rent and the margin are counted once.
export function videoCost(video, { accountRent } = {}) {
  const parts = [
    estimateCost(bytesOf(video.body), { accountRent }),
    estimateCost(bytesOf(videoRow("x".repeat(88), video.card, { toBase58: () => "x".repeat(44) })), { accountRent: 0 }),
    estimateCost(bytesOf(video.card.poster) + 120, { accountRent: 0 }),
  ];
  const sum = (key) => parts.reduce((total, part) => total + part[key], 0);
  const out = { chunks: sum("chunks"), network: sum("network"), codeInFee: sum("codeInFee"), rent: sum("rent") };
  return { ...out, total: parts[0].total + parts.slice(1).reduce((total, part) => total + part.network + part.codeInFee + part.rent, 0) };
}

// Put a video on SolTube: the mp4 as its own inscription, then the list row
// that points at it. `video` is { body, card } and gains `src` once the mp4 is
// on chain, so a second call after a failed row write does not upload and pay
// for the mp4 again; onUploaded fires at that moment so the caller can keep
// `src` past a reload. `resume` is the SDK's { known, onLanded }: the landed
// chunk signatures of an unfinished upload, so continuing it does not read them
// back. The burner is funded once and left funded: the caller
// writes the coin's image next and that write sweeps the leftover.
export async function uploadVideo({ connection, wallet, burner, video, speed, resume, onProgress, onUploaded }) {
  const { total } = videoCost(video, { accountRent: await getAccountRent(connection, burner.publicKey) });
  await topUp(connection, wallet, burner.publicKey, total);
  if (!video.src) {
    video.src = await writer.codeIn({ connection, signer: burner, resume }, video.body, "video.mp4", 0, "video/mp4", onProgress, speed);
    await onUploaded();
  }
  const row = videoRow(video.src, video.card, wallet.publicKey);
  const userInvPda = contract.getUserInventoryPda(wallet.publicKey, programId);
  const sig = await writer.writeRow(connection, burner, dbRootSeed, soltubeSeed, row, false, [userInvPda], { speed: "light" });
  return { sig, row: JSON.parse(row) };
}
