// EVM chain adapter (Robinhood Chain + BNB Smart Chain): EIP-6963 wallet
// discovery, the Model B hybrid write, and the EVM feed reads. Same feed
// labels as Solana, one entry per chain in CHAINS; network ids are the
// gateway's ("robinhood", "bsc"). One wallet connection is live at a time.
//
// Hybrid signing: a deterministic burner signs the big-calldata chunk txs + the
// shared board row (dbCodeIn) through the public RPC (no "risky" wallet warning,
// no per-batch popups), while the USER WALLET signs only the small native
// inventory finalize. The user signs ~3 clean txs regardless of file size.
// BURNER_MSG is a cross-site protocol constant (same burner as iqlabs.dev);
// the same signature derives the same burner key on every EVM chain.
import { BrowserProvider, JsonRpcProvider, Wallet, formatEther, parseEther, keccak256, toUtf8Bytes } from "ethers";
import * as sdk from "@iqlabs-official/ethereum-sdk";

export const DB_ROOT_ID = "iq6900-codein-feed-v1";
export const TABLE = "global-feed";
// The launch registry, a sibling table: { mint, name, symbol, src, meta, pair, at, who }.
export const TOKENS_TABLE = "tokens";

export const EVM_CHAINS = {
  robinhood: {
    name: "Robinhood Chain", chainId: "0x1237", currency: "ETH",
    rpc: "https://rpc.mainnet.chain.robinhood.com", rpcKey: "ic_rpc_robinhood",
    explorer: "https://robinhoodchain.blockscout.com",
    // Contract fee fallbacks, the mainnet values measured at feed setup;
    // refreshed from chain on first use. gasBuffer: flat per-tx burner funding.
    fees: { basic: 0.00012, linked: 0.00036 }, gasBuffer: 0.0005,
  },
  bsc: {
    name: "BNB Smart Chain", chainId: "0x38", currency: "BNB",
    rpc: "https://bsc-dataseed.bnbchain.org", rpcKey: "ic_rpc_bsc",
    explorer: "https://bscscan.com",
    fees: { basic: 0.0005, linked: 0.0015 }, gasBuffer: 0.001,
  },
};
const cfg = (network) => {
  const c = EVM_CHAINS[network];
  if (!c) throw new Error("unknown EVM network: " + network);
  return c;
};
export const evmExplorerTx = (network, hash) => cfg(network).explorer + "/tx/" + hash;

const GATEWAY = "https://gateway.iqlabs.dev";
const BURNER_MSG = "IQ6900 hood-in inscription burner v1";
const WALLET_KEY = "ic_evm_wallet";
const WALLET_CHANGED = "Wallet account or network changed. Reconnect your wallet before inscribing.";

const rpcOf = (network) => {
  try { return localStorage.getItem(cfg(network).rpcKey) || cfg(network).rpc; } catch (e) { return cfg(network).rpc; }
};
// Read-only provider on a chain's active RPC (a custom RPC is respected).
export const readProvider = (network) => new JsonRpcProvider(rpcOf(network), parseInt(cfg(network).chainId, 16), { staticNetwork: true });

let signer = null;
let signerNet = null;
let sdkNet = null;
let injected = null;

function selectNetwork(network) {
  sdk.setNetwork(network, rpcOf(network));
  if (sdkNet !== network) {
    // The SDK caches fees by contract address alone; Robinhood and BSC share
    // the same CREATE2 address with different on-chain fees.
    sdk.utils.clearFeeCache();
    sdkNet = network;
  }
}
const burners = {}; // network -> burner Wallet (same key, chain-local provider)
let inscribeCheckpoint = null; // { network, row, at: HybridCheckpoint } survives RETRY for the same row
let walletGeneration = 0;
let disconnected = false;
const found = new Map();
window.addEventListener("eip6963:announceProvider", ({ detail }) => {
  if (!detail || !detail.info || !detail.info.rdns || typeof (detail.provider || {}).request !== "function") return;
  if ([...found.values()].some((w) => w.provider === detail.provider)) return;
  found.set(detail.info.rdns, { id: detail.info.rdns, name: detail.info.name, icon: detail.info.icon || null, provider: detail.provider });
});
try { window.dispatchEvent(new Event("eip6963:requestProvider")); } catch (e) {}

export function evmWallets() {
  if (found.size) return [...found.values()];
  const eths = (window.ethereum && window.ethereum.providers) || (window.ethereum ? [window.ethereum] : []);
  return eths.map((eth, i) => ({ id: "injected-" + i, name: eth.isPhantom ? "Phantom" : eth.isMetaMask ? "MetaMask" : "Browser wallet", provider: eth }));
}

export const evmAddress = (network) => (signer && signerNet === network ? signer.address : null);

// The live signer for the launch modules (pons, flap); throws when the
// connection is for another chain.
export function evmSigner(network) {
  if (!signer || signerNet !== network) throw new Error("connect your " + cfg(network).name + " wallet first");
  return signer;
}

export async function connectEvm({ network, silent = false, walletId } = {}) {
  const chain = cfg(network);
  selectNetwork(network);
  const options = evmWallets();
  let saved; try { saved = localStorage.getItem(WALLET_KEY); } catch (e) {}
  if (silent && (disconnected || saved === "disconnected")) return null;
  const choice = options.find((w) => w.id === (walletId || saved)) || (!walletId && !saved && options.length === 1 ? options[0] : null) || (!silent && options.length ? options[0] : null);
  if (!choice) { if (silent) return null; throw new Error("no EVM wallet found. install MetaMask or Phantom."); }
  const eth = choice.provider;
  const generation = ++walletGeneration;
  signer = null; signerNet = null; delete burners[network]; inscribeCheckpoint = null; injected = eth;
  if (silent) {
    const accounts = await eth.request({ method: "eth_accounts" });
    if (generation !== walletGeneration) throw new Error(WALLET_CHANGED);
    if (!accounts.length || (await eth.request({ method: "eth_chainId" })).toLowerCase() !== chain.chainId) return null;
  } else {
    await eth.request({ method: "eth_requestAccounts" });
    if (generation !== walletGeneration) throw new Error(WALLET_CHANGED);
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: chain.chainId }] });
    } catch (err) {
      if (err && (err.code === 4902 || /unrecognized|not added/i.test(String(err.message)))) {
        await eth.request({ method: "wallet_addEthereumChain", params: [{
          chainId: chain.chainId, chainName: chain.name,
          rpcUrls: [chain.rpc], nativeCurrency: { name: chain.currency, symbol: chain.currency, decimals: 18 },
          blockExplorerUrls: [chain.explorer],
        }] });
      } else throw err;
    }
  }
  if ((await eth.request({ method: "eth_chainId" })).toLowerCase() !== chain.chainId) throw new Error("switch the wallet to " + chain.name + " before connecting");
  const s = await new BrowserProvider(eth).getSigner();
  if (generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  signer = s;
  signerNet = network;
  disconnected = false;
  try { localStorage.setItem(WALLET_KEY, choice.id); } catch (e) {}
  return s.address;
}

export function disconnectEvm() {
  walletGeneration++;
  signer = null; signerNet = null; injected = null; for (const k in burners) delete burners[k]; inscribeCheckpoint = null; disconnected = true;
  try { localStorage.setItem(WALLET_KEY, "disconnected"); } catch (e) {}
}

// ── fees + estimate ─────────────────────────────────────────────────────────
// Contract fees cached per chain for the sync estimator; refreshed once from
// chain in background on the first estimate (fallbacks in CHAINS until then).
const BASIC_FEE_CALL = keccak256(toUtf8Bytes("basicFee()")).slice(0, 10);
const LINKED_FEE_CALL = keccak256(toUtf8Bytes("linkedListFee()")).slice(0, 10);
const feesFetched = {};
const feesPending = {};
function fees(network) {
  const chain = cfg(network);
  if (!feesFetched[network] && !feesPending[network]) {
    feesPending[network] = true;
    (async () => {
      try {
        const to = sdk.contract.NETWORKS[network].contractAddress;
        const p = readProvider(network);
        const [b, l] = await Promise.all([
          p.call({ to, data: BASIC_FEE_CALL }),
          p.call({ to, data: LINKED_FEE_CALL }),
        ]);
        if (!/^0x[0-9a-fA-F]{64}$/.test(b) || !/^0x[0-9a-fA-F]{64}$/.test(l)) throw new Error("unexpected fee response");
        chain.fees = { basic: Number(formatEther(BigInt(b))), linked: Number(formatEther(BigInt(l))) };
        feesFetched[network] = true;
      } catch (e) { /* keep fallbacks; retry on next call */ } finally {
        feesPending[network] = false;
      }
    })();
  }
  return chain.fees;
}

// writeRow tx count: <=700 B inline skips the chunk chain; larger batches 850
// char chunks under the SDK's 80KB payload budget, then dbCodeIn + tail = 2.
const BATCH_CHARS = 850 * 96;
const sigsFor = (len) => (len <= 700 ? 2 : Math.ceil(len / BATCH_CHARS) + 2);
const baseFee = (network, bytes) => { const f = fees(network); return bytes <= 700 ? f.basic : f.linked; };

// Single-write contract fee in wei (inline <=700 B vs linked list).
export const evmWriteFee = (network, bytes) => parseEther(baseFee(network, bytes).toFixed(9));

// Board + inventory are charged separately, so the on-chain fee is 2x base.
export function estimateEvmCost(network, bytes) {
  const batches = Math.max(0, sigsFor(bytes) - 2);
  const fee = baseFee(network, bytes) * 2;
  return { sigs: 3, chunks: batches, totalLabel: fee.toFixed(5) + " " + cfg(network).currency + " + gas" };
}

// ── burner ──────────────────────────────────────────────────────────────────
async function getBurner(session) {
  const { network } = session;
  if (burners[network]) return burners[network];
  const sig = await session.signer.signMessage(BURNER_MSG);
  if (session.generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  burners[network] = new Wallet(keccak256(toUtf8Bytes(sig)), readProvider(network));
  return burners[network];
}

async function writeSession(network, who) {
  const s = evmSigner(network);
  selectNetwork(network);
  const session = { signer: s, network, generation: walletGeneration };
  const accounts = await injected.request({ method: "eth_accounts" });
  const chain = await injected.request({ method: "eth_chainId" });
  if (session.generation !== walletGeneration || chain.toLowerCase() !== cfg(network).chainId ||
      (accounts[0] || "").toLowerCase() !== session.signer.address.toLowerCase() || (who || "").toLowerCase() !== session.signer.address.toLowerCase())
    throw new Error(WALLET_CHANGED);
  return session;
}

// Top the burner up for the board fee + gas. A generous flat per-tx buffer is
// tiny and sweeps back; running the burner dry mid-upload is worse. NOT
// scaled up on retry (a resume needs less; have>=need tops up the shortfall).
async function fundBurner(burner, rowLen, session, onStatus) {
  const chain = cfg(session.network);
  const need = parseEther((baseFee(session.network, rowLen) + chain.gasBuffer * sigsFor(rowLen)).toFixed(9));
  const have = await burner.provider.getBalance(burner.address);
  if (have >= need) return;
  const topUp = need - have;
  const walletBal = await session.signer.provider.getBalance(session.signer.address);
  if (session.generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  if (walletBal <= topUp) {
    throw new Error("not enough " + chain.currency + " in your wallet to start the write (need ~"
      + Number(formatEther(topUp)).toFixed(5) + " " + chain.currency + ", most of it comes back). add " + chain.currency + " and retry.");
  }
  onStatus && onStatus("funding - approve the transfer in your wallet");
  const tx = await session.signer.sendTransaction({ to: burner.address, value: topUp });
  onStatus && onStatus("funding - waiting for confirmation");
  await tx.wait();
}

// Best-effort leftover return; a deterministic burner means stranded dust is
// recoverable on the next run anyway.
async function sweepBurner(burner, to) {
  try {
    const bal = await burner.provider.getBalance(burner.address);
    const gp = (await burner.provider.getFeeData()).gasPrice || 100000000n;
    const cost = gp * 21000n * 2n;
    if (bal > cost) { const tx = await burner.sendTransaction({ to, value: bal - cost }); await tx.wait(); }
  } catch (e) { /* best-effort */ }
}

// ── writes ──────────────────────────────────────────────────────────────────
// Model B hybrid write (sdk writeRowWithInventory): the burner uploads chunks +
// writes the board row; the user signs only the 2 small inventory-finalize txs.
// On a stall the SDK throws with a phase checkpoint; keeping it keyed to the
// exact network+row lets a RETRY resume instead of redoing (and re-paying) everything.
export async function inscribeEvm({ network, kind, body, who, onProgress, onStatus }) {
  const row = JSON.stringify({ kind, body, who });
  const session = await writeSession(network, who);
  onStatus && onStatus("preparing - approve the wallet message if prompted");
  const burner = await getBurner(session);
  const resume = inscribeCheckpoint && inscribeCheckpoint.network === network && inscribeCheckpoint.row === row ? inscribeCheckpoint.at : undefined;
  await fundBurner(burner, row.length, session, onStatus);
  if (session.generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  let finalStep = resume && resume.inventoryTx ? 1 : 0;
  const finalizeSigner = new Proxy(session.signer, {
    get(target, key) {
      if (key === "sendTransaction") return async (...args) => {
        const step = ++finalStep;
        onStatus && onStatus("final signature " + step + "/2 - approve in your wallet");
        const tx = await target.sendTransaction(...args);
        onStatus && onStatus("final transaction " + step + "/2 - confirming");
        return tx;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    const out = await sdk.writer.writeRowWithInventory(
      burner, finalizeSigner, DB_ROOT_ID, TABLE, row,
      { filename: kind, filetype: "text/plain", resume, onProgress: (pct) => onProgress && onProgress(Math.max(0, Math.min(100, Number(pct) || 0))) },
    );
    if (session.generation === walletGeneration) inscribeCheckpoint = null;
    sweepBurner(burner, session.signer.address); // fire-and-forget
    return { sig: out.boardTx };
  } catch (e) {
    if (session.generation === walletGeneration && e && e.checkpoint) inscribeCheckpoint = { network, row, at: e.checkpoint };
    throw e;
  }
}

// Plain code-in write via the user's wallet for a coin's metadata JSON: small
// calldata, one popup, readable back at evmDataUrl(network, sig).
export async function inscribeEvmMeta({ network, json, who }) {
  const session = await writeSession(network, who);
  const sig = await sdk.writer.codeIn(session.signer, json, "metadata.json", "application/json");
  return { sig };
}

// Record a launched coin in the registry via the user's wallet: a tiny inline
// row, small enough that its calldata never trips the wallet warning, so no
// burner and no inventory finalize. `token` is the row without `who`.
export async function recordEvmLaunch({ network, token, who }) {
  const session = await writeSession(network, who);
  const row = { ...token, who };
  const hash = await sdk.writer.writeRow(session.signer, DB_ROOT_ID, TOKENS_TABLE, JSON.stringify(row));
  return { sig: hash, row };
}

// ── reads (gateway; rows come back with __txHash, mirror to __txSignature) ──
const normRows = (rows) => (Array.isArray(rows) ? rows : []).map((r) => (
  r && r.row ? r.row : r
)).map((r) => (r && r.__txHash && !r.__txSignature ? Object.assign({ __txSignature: r.__txHash }, r) : r));

async function gwJson(path) {
  const res = await fetch(GATEWAY + path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("gateway " + res.status);
  return res.json();
}

export async function readEvmBoard(network, limit = 24, before, table = TABLE) {
  const data = await gwJson("/table/" + DB_ROOT_ID + "/" + table + "/rows?network=" + network + "&limit=" + limit + (before ? "&before=" + before : ""));
  return { rows: normRows(data && data.rows), nextCursor: (data && data.nextCursor) || null };
}

// writeRow does not touch the per-user codeIn chain on EVM, so "mine" is the
// feed filtered by the who column, paged a few cursors deep.
export async function readEvmMine(network, addr, limit = 24) {
  const me = String(addr || "").toLowerCase();
  const out = []; let cursor = null;
  for (let i = 0; i < 5; i++) {
    const page = await readEvmBoard(network, 50, cursor);
    out.push(...page.rows.filter((r) => String(r.who || "").toLowerCase() === me));
    cursor = page.nextCursor;
    if (!cursor || out.length >= limit) break;
  }
  return { rows: out.slice(0, limit) };
}

// Launched coins, newest first.
export async function readEvmTokens(network, maxPages = 20) {
  const tokens = [];
  const seenCursors = new Set();
  let before = null;
  for (let page = 0; page < maxPages; page++) {
    let res;
    try {
      res = await readEvmBoard(network, 100, before, TOKENS_TABLE);
    } catch (e) {
      if (tokens.length) break;
      throw e;
    }
    tokens.push(...res.rows.filter((t) => t && t.mint && !tokens.some((x) => x.mint === t.mint)));
    const next = res.nextCursor;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    before = next;
  }
  return tokens;
}

export const evmImgUrl = (network, hash) => GATEWAY + "/img/" + hash + ".png?network=" + network;
export const evmRenderUrl = (network, hash) => GATEWAY + "/render/" + hash + "?network=" + network;
// The raw body of an EVM inscription (the EVM counterpart of gateway dataUrl;
// /token-meta does not walk EVM chains, this route does).
export const evmDataUrl = (network, hash) => GATEWAY + "/data/" + hash + "?network=" + network;

// Warm the durable index after a landed write. Not just a cache hint: without
// it the first read cold-walks the chain and a fresh post is invisible for
// minutes. The warm cold-walks too, so the timeout outlasts it.
export async function notifyEvm(network, hash, row, table = TABLE) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(GATEWAY + "/table/" + DB_ROOT_ID + "/" + table + "/notify?network=" + network, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txSignature: hash, txHash: hash, row }), signal: ctrl.signal,
    });
    return res.ok;
  } catch (e) { return false; } finally { clearTimeout(t); }
}
