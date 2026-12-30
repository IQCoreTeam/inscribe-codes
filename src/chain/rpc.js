// Solana RPC selection. The public mainnet RPC rejects any browser Origin, so
// the default is a keyless CORS-open pool with automatic failover; users can
// register their own (persisted per cluster so a devnet-era override never
// leaks into mainnet).
import { Connection } from "@solana/web3.js";
import { setRpcUrl, setSenderUrl } from "@iqlabs-official/solana-sdk";

export const DEFAULT_RPC = "https://solana-rpc.publicnode.com";
export const FALLBACK_RPCS = [
  "https://solana.api.pocket.network",
  "https://solana-rpc.debridge.finance",
];
export const CLUSTER = DEFAULT_RPC.includes("devnet") ? "devnet" : "mainnet-beta";
const DEFAULT_RPCS = CLUSTER === "mainnet-beta" ? [DEFAULT_RPC, ...FALLBACK_RPCS] : [DEFAULT_RPC];
const KEY = "ic_rpc_" + CLUSTER;

let defaultIdx = 0;
let rpcDropped = false;
let savedRpc = null;
try { savedRpc = localStorage.getItem(KEY) || null; } catch (e) {}
let customRpc = savedRpc && savedRpc !== DEFAULT_RPC ? savedRpc : null;
const activeRpc = () => customRpc || DEFAULT_RPCS[defaultIdx];
setRpcUrl(activeRpc());

// Inscription transactions go straight to the slot leaders through the IQ
// sender instead of the RPC's send queue. It takes IQ program transactions
// only, and a send it refuses falls back to the RPC inside the SDK. The sender
// has no devnet leaders, so devnet keeps the RPC and the light pace.
// With it, sends do not count against the RPC's limit: 30 at a time, up to 50 a
// second (the sender takes 64 open requests across everyone; past that a send
// falls back to the RPC).
if (CLUSTER === "mainnet-beta") setSenderUrl("https://gateway.iqlabs.dev/sender/tpu/rpc");
export const UPLOAD_SPEED = CLUSTER === "mainnet-beta" ? { maxRps: 50, maxConcurrencyUpload: 30 } : "light";

export const hasOwnRpc = () => !!customRpc;

export function setRpc(url) {
  const next = typeof url === "string" ? url.trim() : "";
  customRpc = next && next !== DEFAULT_RPC ? next : null;
  if (customRpc) rpcDropped = false;
  else defaultIdx = 0;
  try { customRpc ? localStorage.setItem(KEY, customRpc) : localStorage.removeItem(KEY); } catch (e) {}
  setRpcUrl(activeRpc());
}

// A wrong custom RPC must not brick the page. Every call a Connection makes goes
// to the active RPC, so a 403/401 through this fetch means that RPC rejected us:
// drop it and reload on the default, once per load. web3 captures a fetch at its
// own import, so the Connection must be given this one explicitly (a global patch
// is too late).
//
// On the default pool, a network/CORS TypeError or HTTP 403/429/5xx rotates to
// the next fallback immediately and keeps subsequent Connection and SDK calls
// on it; the same endpoint is retried only after cycling the whole pool.
// Repeating a request is safe because a read changes nothing and a signed
// transaction lands once however often it is sent.
const RETRY_WAITS = [500, 1500, 3000];
const shouldFailover = (status) => status === 403 || status === 429 || status >= 500;

function rotateDefault(failedIdx) {
  const next = (failedIdx + 1) % DEFAULT_RPCS.length;
  if (defaultIdx === failedIdx) {
    defaultIdx = next;
    setRpcUrl(DEFAULT_RPCS[defaultIdx]);
  }
  return next;
}

export async function rpcFetch(url, opts) {
  if (hasOwnRpc()) {
    let res;
    for (let attempt = 0; ; attempt++) {
      try { res = await fetch(activeRpc(), opts); break; } catch (e) {
        if (attempt === RETRY_WAITS.length || e?.name === "AbortError") throw e;
        await new Promise((r) => setTimeout(r, RETRY_WAITS[attempt]));
      }
    }
    if (!rpcDropped && (res.status === 403 || res.status === 401)) {
      rpcDropped = true;
      setRpc(null);
      if (typeof location !== "undefined" && location.reload) location.reload();
    }
    return res;
  }

  let idx = defaultIdx;
  let lastRes, lastErr;
  for (let round = 0; ; round++) {
    for (let tried = 0; tried < DEFAULT_RPCS.length; tried++) {
      try {
        const res = await fetch(DEFAULT_RPCS[idx], opts);
        if (!shouldFailover(res.status)) return res;
        lastRes = res;
        lastErr = null;
      } catch (e) {
        if (!(e instanceof TypeError)) throw e;
        lastErr = e;
        lastRes = null;
      }
      idx = rotateDefault(idx);
    }
    if (round === RETRY_WAITS.length) {
      if (lastRes) return lastRes;
      throw lastErr;
    }
    await new Promise((r) => setTimeout(r, RETRY_WAITS[round]));
  }
}

export const connect = () => new Connection(activeRpc(), { commitment: "confirmed", fetch: rpcFetch });

export const explorerTx = (sig) => "https://solscan.io/tx/" + sig + (CLUSTER === "devnet" ? "?cluster=devnet" : "");
