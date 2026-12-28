// Solana RPC selection. The public mainnet RPC rejects any browser Origin, so
// the default is a keyless CORS-open endpoint; users can register their own
// (persisted per cluster so a devnet-era override never leaks into mainnet).
import { Connection } from "@solana/web3.js";
import { setRpcUrl, setSenderUrl } from "@iqlabs-official/solana-sdk";

export const DEFAULT_RPC = "https://solana-rpc.publicnode.com";
export const CLUSTER = DEFAULT_RPC.includes("devnet") ? "devnet" : "mainnet-beta";
const KEY = "ic_rpc_" + CLUSTER;

let active = DEFAULT_RPC;
try { active = localStorage.getItem(KEY) || DEFAULT_RPC; } catch (e) {}
setRpcUrl(active);

// Inscription transactions go straight to the slot leaders through the IQ
// sender instead of the RPC's send queue. It takes IQ program transactions
// only, and a send it refuses falls back to the RPC inside the SDK. The sender
// has no devnet leaders, so devnet keeps the RPC and the light pace.
// With it, sends do not count against the RPC's limit: 30 at a time, up to 50 a
// second (the sender takes 64 open requests across everyone; past that a send
// falls back to the RPC).
if (CLUSTER === "mainnet-beta") setSenderUrl("https://gateway.iqlabs.dev/sender/tpu/rpc");
export const UPLOAD_SPEED = CLUSTER === "mainnet-beta" ? { maxRps: 50, maxConcurrencyUpload: 30 } : "light";

export const hasOwnRpc = () => active !== DEFAULT_RPC;

export function setRpc(url) {
  active = url || DEFAULT_RPC;
  try { url ? localStorage.setItem(KEY, url) : localStorage.removeItem(KEY); } catch (e) {}
  setRpcUrl(active);
}

// A wrong custom RPC must not brick the page. Every call a Connection makes goes
// to the active RPC, so a 403/401 through this fetch means that RPC rejected us:
// drop it and reload on the default, once per load. The default is keyless and
// CORS-open, so it never trips this. web3 captures a fetch at its own import, so
// the Connection must be given this one explicitly (a global patch is too late).
//
// A public RPC sometimes drops a request outright when several arrive at once
// (the browser sees "Failed to fetch"). Such a request is sent again, at most
// RETRY_WAITS.length times; repeating one is safe because a read changes
// nothing and a signed transaction lands once however often it is sent.
const RETRY_WAITS = [500, 1500, 3000];
let rpcDropped = false;
async function rpcFetch(url, opts) {
  let res;
  for (let attempt = 0; ; attempt++) {
    try { res = await fetch(url, opts); break; } catch (e) {
      if (attempt === RETRY_WAITS.length) throw e;
      await new Promise((r) => setTimeout(r, RETRY_WAITS[attempt]));
    }
  }
  if (!rpcDropped && hasOwnRpc() && (res.status === 403 || res.status === 401)) {
    rpcDropped = true;
    setRpc(null);
    location.reload();
  }
  return res;
}

export const connect = () => new Connection(active, { commitment: "confirmed", fetch: rpcFetch });

export const explorerTx = (sig) => "https://solscan.io/tx/" + sig + (CLUSTER === "devnet" ? "?cluster=devnet" : "");
