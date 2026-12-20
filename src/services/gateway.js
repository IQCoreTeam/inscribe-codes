// iq-gateway client (cache layer over the chain; anyone can run one, data
// survives it). Reads come from here so the site never hammers public RPC.
import { feedTablePda, soltubeTablePda, tokensTablePda } from "../chain/feed.js";

const GATEWAYS = ["https://gateway.iqlabs.dev"];
const feedTable = feedTablePda.toBase58();
export const soltubeTable = soltubeTablePda.toBase58();
export const tokensTable = tokensTablePda.toBase58();

async function gwFetch(path) {
  let lastErr;
  for (const base of GATEWAYS) {
    try {
      const res = await fetch(base + path);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error("gateway " + res.status);
      return await res.json();
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("gateway unreachable");
}

const normalize = (items) => (items || []).map((it) => it.row || it);

export async function readBoard(limit = 24, before) {
  const data = await gwFetch("/table/" + feedTable + "/rows?limit=" + limit + (before ? "&before=" + encodeURIComponent(before) : ""));
  return { rows: normalize(data && data.rows), nextCursor: (data && data.nextCursor) || null };
}

// Per-wallet inscriptions: the gateway indexes by the wallet-derived inventory
// PDA, so burner-signed writes list under the owner. /assets gives signatures;
// /slice decodes them; rows without a kind (init/session txs) decode empty.
// /slice decodes any row by its signature, so a wallet's SolTube uploads come
// back in the same answer: rows with a src and no kind, returned as kind "video".
export async function readMine(pubkey, limit = 24) {
  const idx = await gwFetch("/user/" + pubkey + "/assets?limit=" + limit);
  const sigs = ((idx && idx.assets) || idx || []).map((a) => a.signature || a.txSignature || a).filter(Boolean);
  if (!sigs.length) return { rows: [] };
  const data = await gwFetch("/table/" + feedTable + "/slice?sigs=" + sigs.join(","));
  return { rows: normalize(data && data.rows).map((r) => (r && !r.kind && r.src ? { ...r, kind: "video" } : r)).filter((r) => r && r.kind) };
}

// Launched coins, newest first: the tokens table holds one small row per launch.
export async function readTokens(maxPages = 20) {
  const tokens = [];
  const seenCursors = new Set();
  let before = "";
  for (let page = 0; page < maxPages; page++) {
    let data;
    try {
      data = await gwFetch("/table/" + tokensTable + "/rows?limit=100" + before);
    } catch (e) {
      if (tokens.length) break;
      throw e;
    }
    tokens.push(...normalize(data && data.rows).filter((t) => t && t.mint && !tokens.some((x) => x.mint === t.mint)));
    const next = data && data.nextCursor;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    before = "&before=" + encodeURIComponent(next);
  }
  return tokens;
}

// One decoded row by its tx signature: a feed row, or a row of `table`.
export async function readRow(sig, table = feedTable) {
  const data = await gwFetch("/table/" + table + "/slice?sigs=" + sig);
  const rows = normalize(data && data.rows);
  return rows[0] || null;
}

// Warm the gateway's durable index right after a confirmed write; best-effort.
// extra.signer (the owner wallet) invalidates that wallet's inventory cache.
export function notify(sig, row, extra = {}, table = feedTable) {
  return fetch(GATEWAYS[0] + "/table/" + table + "/notify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txSignature: sig, row, ...extra }),
  }).catch(() => {});
}

const netQuery = (network) => (network && network !== "solana" ? "?network=" + encodeURIComponent(network) : "");

export const imgUrl = (sig, network) => GATEWAYS[0] + "/img/" + sig + ".png" + netQuery(network);
// A video row's poster frame. The same route as imgUrl without the extension:
// Cloudflare caches the .png form for a year, and holds stale copies of video
// rows from before the route learned to serve their poster.
export const posterUrl = (sig, network) => GATEWAYS[0] + "/img/" + sig + netQuery(network);
// An inscribed video, audio, or binary file, streamed by byte range.
export const mediaUrl = (sig, network) => GATEWAYS[0] + "/media/" + sig + netQuery(network);
export const metaUrl = (sig, network) => GATEWAYS[0] + "/token-meta/" + sig + netQuery(network);
// The raw body of any inscription (a phase's wallet list, for one).
export const dataUrl = (sig, network) => GATEWAYS[0] + "/data/" + sig + netQuery(network);
// The coin's inscribed metadata JSON (description, links, attributes); null when unknown.
export const readTokenMeta = (sig, network) => gwFetch("/token-meta/" + sig + netQuery(network));
export const renderUrl = (sig, network) => GATEWAYS[0] + "/render/" + sig + netQuery(network);
// Card picture of a hanLock-encrypted inscription (a Solana signature or an
// EVM tx hash): the start of its ciphertext on the QUANTUM INSCRIBED template.
export const lockedCardUrl = (tx) => "https://browser.iqlabs.dev/locked/" + tx + ".png";
