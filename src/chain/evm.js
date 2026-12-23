// EVM chain adapter (Robinhood Chain + BNB Smart Chain): EIP-6963 wallet
// discovery, Model B hybrid writes, and gateway feed reads. Same feed labels
// as Solana so both chains share the board and launch registry structure.
//
// Hybrid signing: a deterministic burner signs the big-calldata chunk txs + the
// shared board row (dbCodeIn) through the public RPC (no "risky" wallet warning,
// no per-batch popups), while the USER WALLET signs only the small native
// inventory finalize. The user signs ~3 clean txs regardless of file size.
// BURNER_MSG is a cross-site protocol constant (same burner as iqlabs.dev).
import { BrowserProvider, JsonRpcProvider, Wallet, formatEther, parseEther, keccak256, toUtf8Bytes } from "ethers";
import * as sdk from "@iqlabs-official/ethereum-sdk";

export const DB_ROOT_ID = "iq6900-codein-feed-v1";
export const TABLE = "global-feed";
// The launch registry, a sibling table: { mint, name, symbol, src, meta, at, who }.
export const TOKENS_TABLE = "tokens";

export const EVM_CHAINS = {
  robinhood: {
    id: "robinhood",
    chainId: 4663,
    chainHex: "0x1237",
    chainName: "Robinhood Chain",
    rpc: "https://rpc.mainnet.chain.robinhood.com",
    rpcKey: "ic_rpc_robinhood",
    explorer: "https://robinhoodchain.blockscout.com",
    explorerTx: "https://robinhoodchain.blockscout.com/tx/",
    currency: { name: "ETH", symbol: "ETH", decimals: 18 },
    codeIn: "0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223",
    gatewayNet: "robinhood",
    gasBuffer: 0.0005,
  },
  bsc: {
    id: "bsc",
    chainId: 56,
    chainHex: "0x38",
    chainName: "BNB Smart Chain",
    rpc: "https://bsc-rpc.publicnode.com",
    rpcKey: "ic_rpc_bsc",
    explorer: "https://bscscan.com",
    explorerTx: "https://bscscan.com/tx/",
    currency: { name: "BNB", symbol: "BNB", decimals: 18 },
    codeIn: "0x88af59e58C7E5DcbE7cc12972B90cff3fEEF7223",
    gatewayNet: "bsc",
    gasBuffer: 0.001,
  },
};

export const EXPLORER_TX = EVM_CHAINS.robinhood.explorerTx;
const GATEWAY = "https://gateway.iqlabs.dev";
const BURNER_MSG = "IQ6900 hood-in inscription burner v1";
const WALLET_KEY = "ic_evm_wallet";
const WALLET_CHANGED = "Wallet account or network changed. Reconnect your wallet before inscribing.";

// Per-chain contract fee cache (fallbacks measured live on mainnet).
const chainFees = {
  robinhood: { basic: 0.00012, linked: 0.00036, fetched: false },
  bsc: { basic: 0.0005, linked: 0.0015, fetched: false },
};

const normNet = (net) => (net === "hood" ? "robinhood" : net === "bnb" ? "bsc" : net || activeNetwork);
export const evmChain = (net = activeNetwork) => EVM_CHAINS[normNet(net)] || EVM_CHAINS.robinhood;
export const evmExplorerTx = (net = activeNetwork) => evmChain(net).explorerTx;
export const evmExplorerAddress = (addr, net = activeNetwork) => evmChain(net).explorer + "/address/" + addr;

function rpcOf(net) {
  const cfg = evmChain(net);
  try { return localStorage.getItem(cfg.rpcKey) || cfg.rpc; } catch (e) { return cfg.rpc; }
}

let activeNetwork = "robinhood";
sdk.setNetwork(activeNetwork, rpcOf(activeNetwork));

let signer = null;
let signerNetwork = null;
let injected = null;
let burnerWallet = null;
let burnerNetwork = null;
let inscribeCheckpoint = null; // { network, row, at: HybridCheckpoint } survives RETRY for the same row
let walletGeneration = 0;
let disconnected = false;
const found = new Map();

if (typeof window !== "undefined") {
  window.addEventListener("eip6963:announceProvider", ({ detail }) => {
    if (!detail || !detail.info || !detail.info.rdns || typeof (detail.provider || {}).request !== "function") return;
    if ([...found.values()].some((w) => w.provider === detail.provider)) return;
    found.set(detail.info.rdns, { id: detail.info.rdns, name: detail.info.name, icon: detail.info.icon || null, provider: detail.provider });
  });
  try { window.dispatchEvent(new Event("eip6963:requestProvider")); } catch (e) {}
}

export const evmNetwork = () => activeNetwork;

export function setEvmNetwork(network) {
  const cfg = evmChain(network);
  activeNetwork = cfg.id;
  sdk.setNetwork(cfg.id, rpcOf(cfg.id));
  if (burnerNetwork !== cfg.id) { burnerWallet = null; burnerNetwork = null; }
  if (inscribeCheckpoint && inscribeCheckpoint.network !== cfg.id) inscribeCheckpoint = null;
  refreshFees(cfg.id);
  return cfg;
}

function refreshFees(net) {
  const f = chainFees[net];
  if (!f || f.fetched) return;
  f.fetched = true;
  (async () => {
    try {
      const p = new JsonRpcProvider(evmChain(net).rpc);
      const [b, l] = await Promise.all([sdk.utils.getBasicFee(p), sdk.utils.getLinkedListFee(p)]);
      f.basic = Number(formatEther(b));
      f.linked = Number(formatEther(l));
    } catch (e) { /* keep mainnet fallbacks */ }
  })();
}
refreshFees(activeNetwork);

export function evmWallets() {
  if (found.size) return [...found.values()];
  if (typeof window === "undefined") return [];
  const eths = (window.ethereum && window.ethereum.providers) || (window.ethereum ? [window.ethereum] : []);
  return eths.map((eth, i) => ({ id: "injected-" + i, name: eth.isPhantom ? "Phantom" : eth.isMetaMask ? "MetaMask" : "Browser wallet", provider: eth }));
}

export const evmSigner = (network = activeNetwork) => (signer && signerNetwork === evmChain(network).id ? signer : null);
export const evmAddress = (network = activeNetwork) => {
  const s = evmSigner(network);
  return s ? s.address : null;
};

export async function connectEvm({ silent = false, walletId, network = activeNetwork } = {}) {
  const cfg = setEvmNetwork(network);
  const options = evmWallets();
  let saved; try { saved = localStorage.getItem(WALLET_KEY); } catch (e) {}
  if (silent && (disconnected || saved === "disconnected")) return null;
  const choice = options.find((w) => w.id === (walletId || saved))
    || (!walletId && !saved && options.length === 1 ? options[0] : null)
    || (!silent && options.length ? options[0] : null);
  if (!choice) { if (silent) return null; throw new Error("no EVM wallet found. install MetaMask or Rabby."); }
  const eth = choice.provider;
  const generation = ++walletGeneration;
  signer = null; signerNetwork = null; burnerWallet = null; burnerNetwork = null; inscribeCheckpoint = null; injected = eth;
  if (silent) {
    const accounts = await eth.request({ method: "eth_accounts" });
    if (generation !== walletGeneration) throw new Error(WALLET_CHANGED);
    if (!accounts.length || (await eth.request({ method: "eth_chainId" })).toLowerCase() !== cfg.chainHex) return null;
  } else {
    await eth.request({ method: "eth_requestAccounts" });
    if (generation !== walletGeneration) throw new Error(WALLET_CHANGED);
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: cfg.chainHex }] });
    } catch (err) {
      if (err && (err.code === 4902 || /unrecognized|not added/i.test(String(err.message)))) {
        await eth.request({ method: "wallet_addEthereumChain", params: [{
          chainId: cfg.chainHex,
          chainName: cfg.chainName,
          rpcUrls: [cfg.rpc],
          nativeCurrency: cfg.currency,
          blockExplorerUrls: [cfg.explorer],
        }] });
      } else throw err;
    }
  }
  if ((await eth.request({ method: "eth_chainId" })).toLowerCase() !== cfg.chainHex) {
    throw new Error("switch the wallet to " + cfg.chainName + " before connecting");
  }
  const s = await new BrowserProvider(eth).getSigner();
  if (generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  signer = s;
  signerNetwork = cfg.id;
  disconnected = false;
  try { localStorage.setItem(WALLET_KEY, choice.id); } catch (e) {}
  return s.address;
}

export function disconnectEvm() {
  walletGeneration++;
  signer = null; signerNetwork = null; injected = null; burnerWallet = null; burnerNetwork = null; inscribeCheckpoint = null; disconnected = true;
  try { localStorage.setItem(WALLET_KEY, "disconnected"); } catch (e) {}
}

// Read-only provider on the requested chain's active RPC, for contract getters.
export const readProvider = (network = activeNetwork) => {
  const cfg = evmChain(network);
  return new JsonRpcProvider(rpcOf(cfg.id), cfg.chainId, { staticNetwork: true });
};

// -- fees + estimate ---------------------------------------------------------
// writeRow tx count: <=700 B inline skips the chunk chain; larger batches 850
// char chunks under the SDK's 80KB payload budget, then dbCodeIn + tail = 2.
const BATCH_CHARS = 850 * 96;
const sigsFor = (len) => (len <= 700 ? 2 : Math.ceil(len / BATCH_CHARS) + 2);

// Board + inventory are charged separately, so the on-chain fee is 2x base.
export function estimateEvmCost(bytes, network = activeNetwork) {
  const cfg = evmChain(network);
  const f = chainFees[cfg.id];
  const batches = Math.max(0, sigsFor(bytes) - 2);
  const fee = (bytes <= 700 ? f.basic : f.linked) * 2;
  return { sigs: 3, chunks: batches, fee, symbol: cfg.currency.symbol, totalLabel: fee.toFixed(5) + " " + cfg.currency.symbol + " + gas" };
}

// -- burner ------------------------------------------------------------------
async function getBurner(session) {
  if (burnerWallet && burnerNetwork === session.cfg.id) return burnerWallet;
  const sig = await session.signer.signMessage(BURNER_MSG);
  if (session.generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  burnerWallet = new Wallet(keccak256(toUtf8Bytes(sig)), readProvider(session.cfg.id));
  burnerNetwork = session.cfg.id;
  return burnerWallet;
}

async function writeSession(who, network = activeNetwork) {
  const cfg = setEvmNetwork(network);
  const s = evmSigner(cfg.id);
  if (!s) throw new Error("connect your " + cfg.chainName + " wallet first");
  const session = { signer: s, generation: walletGeneration, cfg };
  const accounts = await injected.request({ method: "eth_accounts" });
  const chain = await injected.request({ method: "eth_chainId" });
  if (session.generation !== walletGeneration || chain.toLowerCase() !== cfg.chainHex ||
      (accounts[0] || "").toLowerCase() !== session.signer.address.toLowerCase() || (who || "").toLowerCase() !== session.signer.address.toLowerCase()) {
    throw new Error(WALLET_CHANGED);
  }
  return session;
}

// Top the burner up for the board fee + gas. A generous flat per-tx buffer
// sweeps back; running the burner dry mid-upload is worse. NOT scaled up on
// retry (a resume needs less; have>=need tops up the shortfall).
async function fundBurner(burner, rowLen, session, onStatus) {
  const { cfg } = session;
  const f = chainFees[cfg.id];
  const boardFee = rowLen <= 700 ? f.basic : f.linked;
  const need = parseEther((boardFee + cfg.gasBuffer * sigsFor(rowLen)).toFixed(9));
  const have = await burner.provider.getBalance(burner.address);
  if (have >= need) return;
  const topUp = need - have;
  const walletBal = await session.signer.provider.getBalance(session.signer.address);
  if (session.generation !== walletGeneration) throw new Error(WALLET_CHANGED);
  if (walletBal <= topUp) {
    throw new Error("not enough " + cfg.currency.symbol + " in your wallet to start the write (need ~"
      + Number(formatEther(topUp)).toFixed(5) + " " + cfg.currency.symbol + ", most of it comes back). add "
      + cfg.currency.symbol + " and retry.");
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

// -- writes ------------------------------------------------------------------
// Model B hybrid write (sdk writeRowWithInventory): the burner uploads chunks +
// writes the board row; the user signs only the 2 small inventory-finalize txs.
// On a stall the SDK throws with a phase checkpoint; keeping it keyed to the
// exact network+row lets a RETRY resume instead of redoing (and re-paying) everything.
export async function inscribeEvm({ kind, body, who, network = activeNetwork, onProgress, onStatus }) {
  const row = JSON.stringify({ kind, body, who });
  const session = await writeSession(who, network);
  onStatus && onStatus("preparing - approve the wallet message if prompted");
  const burner = await getBurner(session);
  const resume = inscribeCheckpoint && inscribeCheckpoint.network === session.cfg.id && inscribeCheckpoint.row === row
    ? inscribeCheckpoint.at : undefined;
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
    if (session.generation === walletGeneration && e && e.checkpoint) inscribeCheckpoint = { network: session.cfg.id, row, at: e.checkpoint };
    throw e;
  }
}

// Plain code-in write for token metadata JSON on EVM (mirrors Solana's inscribeMeta).
export async function inscribeEvmMeta({ json, who, network = activeNetwork }) {
  const session = await writeSession(who, network);
  const sig = await sdk.writer.codeIn(session.signer, json, "metadata.json", "application/json");
  return { sig };
}

// Record a launched coin in the registry via the user's wallet: a tiny inline
// row, small enough that its calldata never trips the wallet warning, so no
// burner and no inventory finalize. `token` is the row without `who`.
export async function recordEvmLaunch({ token, who, network = activeNetwork }) {
  const session = await writeSession(who, network);
  const row = { ...token, who };
  const hash = await sdk.writer.writeRow(session.signer, DB_ROOT_ID, TOKENS_TABLE, JSON.stringify(row));
  return { sig: hash, row };
}

// -- reads (gateway; rows come back with __txHash, mirror to __txSignature) --
const normRows = (rows) => (Array.isArray(rows) ? rows : []).map((r) => (
  r && r.row ? r.row : r
)).map((r) => (r && r.__txHash && !r.__txSignature ? Object.assign({ __txSignature: r.__txHash }, r) : r));

async function gwJson(path) {
  const res = await fetch(GATEWAY + path);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("gateway " + res.status);
  return res.json();
}

const netParam = (network) => "network=" + evmChain(network).gatewayNet;

export async function readEvmBoard(limit = 24, before, table = TABLE, network = activeNetwork) {
  const data = await gwJson("/table/" + DB_ROOT_ID + "/" + table + "/rows?" + netParam(network) + "&limit=" + limit + (before ? "&before=" + before : ""));
  return { rows: normRows(data && data.rows), nextCursor: (data && data.nextCursor) || null };
}

// writeRow does not touch the per-user codeIn chain on EVM, so "mine" is the
// feed filtered by the who column, paged a few cursors deep.
export async function readEvmMine(addr, limit = 24, network = activeNetwork) {
  const me = String(addr || "").toLowerCase();
  const out = []; let cursor = null;
  for (let i = 0; i < 5; i++) {
    const page = await readEvmBoard(50, cursor, TABLE, network);
    out.push(...page.rows.filter((r) => String(r.who || "").toLowerCase() === me));
    cursor = page.nextCursor;
    if (!cursor || out.length >= limit) break;
  }
  return { rows: out.slice(0, limit) };
}

// Launched coins, newest first.
export async function readEvmTokens(networkOrMaxPages = activeNetwork, maxPages = 20) {
  let network = activeNetwork;
  let limit = maxPages;
  if (typeof networkOrMaxPages === "number") {
    limit = networkOrMaxPages;
  } else if (networkOrMaxPages) {
    network = networkOrMaxPages;
  }
  const tokens = [];
  const seenCursors = new Set();
  let before = null;
  for (let page = 0; page < limit; page++) {
    let res;
    try {
      res = await readEvmBoard(100, before, TOKENS_TABLE, network);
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

export const evmImgUrl = (hash, network = activeNetwork) => GATEWAY + "/img/" + hash + ".png?" + netParam(network);
export const evmMediaUrl = (hash, network = activeNetwork) => GATEWAY + "/media/" + hash + "?" + netParam(network);
export const evmDataUrl = (hash, network = activeNetwork) => GATEWAY + "/data/" + hash + "?" + netParam(network);
export const evmRenderUrl = (hash, network = activeNetwork) => GATEWAY + "/render/" + hash + "?" + netParam(network);

// Warm the durable index after a landed write. Without it the first read
// cold-walks the chain and a fresh post is invisible for minutes.
export async function notifyEvm(hash, row, table = TABLE, network = activeNetwork) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 30000);
  try {
    const res = await fetch(GATEWAY + "/table/" + DB_ROOT_ID + "/" + table + "/notify?" + netParam(network), {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txSignature: hash, txHash: hash, row }), signal: ctrl.signal,
    });
    return res.ok;
  } catch (e) { return false; } finally { clearTimeout(t); }
}
