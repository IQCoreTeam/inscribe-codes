// Token side (Board v5): markets.exe + the launch-a-token flow, Solana,
// Robinhood and BNB in one page (same structure, different accent + venue).
// Launch = (1) stage content: text / ascii / image / file, or pick an
// inscription you already own; (2) inscribe it; (3) name it and launch
// (pump.fun on Solana, Pons on Robinhood, Flap on BNB). A tokens-table row
// lists the coin in Markets here and on the iqlabs.dev board.
import { typeLabels } from "../../ui/tty.js";
import { skeleton } from "../../ui/skeleton.js";
import { esc, fmtUsd, fmtPct, fmtWhen, shortAddr } from "../../ui/fmt.js";
import { toAscii } from "../../ui/ascii.js";
import { readTokens, readMine, readRow, soltubeTable, tokensTable, notify, imgUrl, renderUrl, lockedCardUrl, mediaUrl, metaUrl, readTokenMeta } from "../../services/gateway.js";
import { marketRows, tradeUrl, tradeLabel, usdPrice } from "../../services/markets.js";
import { currencies } from "../../services/nft-backend.js";
import { tickerChip } from "../../ui/cur.js";
import { session } from "../nft/session.js";
import { connect as rpcConnect } from "../../chain/rpc.js";
import { estimateCost } from "../../chain/burner.js";
import { videoCost } from "../../chain/feed.js";
import { keep, kept, drop } from "../../ui/kept.js";
import { nav, paintWalletPill as paintNavWallet } from "../../ui/nav.js";

const hasMarketPrice = (row) => Number.isFinite(Number(row.priceUsd)) && Number(row.priceUsd) > 0;

const CAP_KB = 256; // encoded row cap for the in-browser path; bigger goes via the SDK
const SDK_DOCS = "https://iqlabs.mintlify.app/docs-typescript";

// The only place the chains differ. `market` doubles as the EVM network id
// (what evm.js and the gateway's ?network= call the chain); `view` is the
// public link back to a source inscription.
const CHAINS = {
  solana: { label: "SOLANA", nav: "Solana", market: "solana", venue: "pump.fun", base: "SOL",
    view: (sig) => "https://iqlabs.dev/?menu=codein&post=" + sig },
  hood: { label: "ROBINHOOD", nav: "Robinhood", market: "robinhood", venue: "Pons", base: "ETH",
    view: (sig) => "https://iqlabs.dev/?menu=hoodin&post=" + sig },
  // No iqlabs.dev board exists for BNB yet; the gateway's render route shows
  // the inscription itself.
  bnb: { label: "BNB", nav: "BNB", market: "bsc", venue: "Flap", base: "BNB",
    view: (sig) => "https://gateway.iqlabs.dev/render/" + sig + "?network=bsc" },
};
const IQ_FEE_SOL = 0.069, NETWORK_SOL = 0.003; // the launch fee, and what the coin's own accounts cost

const st = {
  chain: "solana",
  sol: { wallet: null, burner: null, mine: null },
  hood: { address: null, mine: null },
  bnb: { address: null, mine: null },
  open: false, tab: "text", phase: "menu",
  text: "", staged: null, picked: null,
  staging: null, // the file being read and compressed right now: { tab, name }
  ascii: { dataUrl: null, font: 8, spacing: -2, out: "" },
  srcSig: null, srcKind: null,
  // A video upload that did not finish, found again after a reload: the staged
  // video as it was, plus the wallet that started it.
  kept: null,
  // The SolTube video being launched: { sig, src, who, poster }; src is the
  // inscription that holds the mp4.
  // Its poster is staged as the coin's image; see videoSrc().
  video: null,
  name: "", symbol: "", desc: "", buy: "", xlink: "",
  // pair: the mint the coin trades against ("" = the chain's own currency).
  // offered: the stock tokens this visitor may see (empty where they are not
  // offered); pairs: those of them pump accepts as a pair right now.
  pair: "", offered: [], pairs: [], usd: {}, filter: "all",
  checking: false, short: null, wouldFail: null, metaDone: null,
  result: null, error: null, progress: 0, stepLabel: "",
  coins: [], priced: {}, info: {},
};
const ch = () => CHAINS[st.chain];
// The video this launch is for, only while its poster is still the image being
// launched: any other image, tab or pick makes it an ordinary launch.
const videoSrc = () => (st.video && st.tab === "image" && st.staged && st.staged.body === st.video.poster ? st.video : null);
// The stock token a coin trades against, or null for the chain's own currency.
const pairOf = (c) => (st.chain === "solana" && c.pair && st.offered.find((u) => u.mint === c.pair)) || null;
const picked = () => pairOf({ pair: st.pair });
// The coins this visitor sees. A coin paired with a stock token is left out
// where that token is not offered, the same rule the NFT pages apply to a
// collection priced in one.
const listed = () => st.coins.filter((c) => !c.pair || pairOf(c));

export async function mount(root) {
  root.innerHTML = `
${nav("token")}
<div id="desk" style="padding:14px 16px 48px">
  <div class="win" id="markets">
    <div class="wh"><span data-tty>Markets</span><span class="wh-right" id="tk_count"></span></div>
    <div style="display:flex;gap:18px;align-items:center;padding:14px 16px;border-bottom:1px solid var(--acc);flex-wrap:wrap">
      <div style="flex:0 0 238px;aspect-ratio:7/3;border:1px solid var(--line);overflow:hidden;background:var(--panel)"><img src="public/img/launch_hero.png" alt="" style="width:100%;height:100%;object-fit:cover"></div>
      <div style="flex:1 1 260px;min-width:0">
        <div class="hero" style="font-size:22px" data-tty>Launch a token from an on-chain inscription.</div>
        <div class="sm" style="margin-top:4px;line-height:1.6">Inscribe an image, text, anything, or pick one you already own. Name it, launch it. The coin page links back to the on-chain original forever.</div>
        <div id="tk_new" class="tk-new" hidden></div>
      </div>
      <button class="cta" id="tk_open" style="flex:0 0 auto">&rarr; Launch a token</button>
    </div>
    <div id="tk_tip" style="display:flex;justify-content:space-between;gap:12px;align-items:center;padding:7px 14px;border-bottom:1px solid var(--line)"><span class="sm">Click any token to see its chart.</span><span class="sm lnk" id="tk_tipx" style="padding:0 4px">x</span></div>
    <div class="tk-list-head"><span class="sm">Recent launches</span><span style="display:flex;gap:12px;align-items:baseline"><span class="sm tk-chart-hint">click a card for the chart</span><select class="csel" id="tk_filter" hidden style="padding:4px 32px 4px 10px"></select></span></div>
    <div id="tk_cards" class="ttyrows">${skeleton(6, "tk")}</div>
    <p class="sm" style="margin:0;padding:10px 14px;border-top:1px solid var(--line)">Tokens launched from the feed, biggest first. Prices refresh every 30 seconds when available.</p>
  </div>
</div>
<div id="tk_modal"></div><div id="tk_swap"></div>`;

  typeLabels(root);
  // ?chain=hood (or robinhood) opens the Robinhood board directly; the board
  // links on iqlabs.dev use it. Same reset as switchChain, before the first paint.
  const params = new URLSearchParams(location.search);
  // ?video=<sig> (MAKE IT A TOKEN on a SolTube video) is a Solana launch.
  const video = params.get("video");
  const want = video ? "solana" : { hood: "hood", robinhood: "hood", solana: "solana", bnb: "bnb", bsc: "bnb" }[params.get("chain")];
  if (want && want !== st.chain) {
    st.chain = want;
    st.open = false; st.picked = null; st.staged = null;
    st.coins = []; st.priced = {};
  }
  paintChainNav(root);
  wireWallet(root);
  loadPairs(root);
  root.querySelector("#tk_filter").onchange = (e) => { st.filter = e.target.value; paintCards(root); };
  root.querySelector("#tk_open").onclick = () => { st.open = true; st.phase = "menu"; st.error = null; paintModal(root); };
  if (video) void stageVideo(root, video);
  else kept("video").then((upload) => {
    if (!upload || !root.isConnected || st.chain !== "solana") return;
    st.kept = upload; st.open = true; st.phase = "menu"; st.tab = "video";
    paintModal(root);
  }).catch(() => {});
  const tipx = root.querySelector("#tk_tipx");
  if (tipx) tipx.onclick = () => { const t = root.querySelector("#tk_tip"); if (t) t.remove(); };

  const modal = root.querySelector("#tk_modal");
  let mint = params.get("mint");
  let timer;
  async function refresh() {
    try {
      await loadCoins(root);
      if (mint && modal.isConnected && (!want || want === st.chain) && listed().some(coin => coin.mint === mint)) {
        openChart(root, mint);
      }
      mint = null;
    } finally {
      if (modal.isConnected) timer = setTimeout(refresh, 30000);
    }
  }
  void refresh().catch(() => {});
  return () => { clearTimeout(timer); document.body.removeAttribute("data-net"); };

}

// Launch from a SolTube video row: its poster frame becomes the staged image
// and its title the coin name. The poster comes from a row anyone can write
// and is placed in markup, so only a plain base64 image is accepted.
const posterOf = (row) => (row && /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(String(row.poster)) ? row.poster : null);
function useVideo(row) {
  const poster = posterOf(row);
  st.tab = "image"; st.picked = null;
  if (!poster) { st.error = "That SolTube video could not be loaded. Pick an image to launch instead."; return; }
  const title = String(row.title || "").trim();
  st.error = null;
  st.video = { sig: row.__txSignature, src: String(row.src || ""), who: String(row.who || ""), poster };
  st.staged = { tab: "image", kind: "image", body: poster, label: (title || "SolTube video") + " · video poster", bytes: poster.length };
  st.name = title.slice(0, 32);
}

// ?video=<sig>: open the launcher on that video.
async function stageVideo(root, sig) {
  const row = await readRow(sig, soltubeTable).catch(() => null);
  if (!root.isConnected) return;
  st.open = true; st.phase = "menu";
  useVideo(row);
  paintModal(root);
}

// Stock pairs: what the backend offers this visitor, narrowed to what pump
// accepts as a pair. Both are empty in a region where stocks are not offered,
// and every stock control on this page is drawn from them.
async function loadPairs(root) {
  st.offered = await currencies();
  if (!st.offered.length || !root.isConnected) return;
  paintPairUi(root);
  if (st.coins.length) paintCards(root);
  try {
    const { pumpQuoteMints } = await import("../../chain/launch/pumpfun.js");
    const accepted = await pumpQuoteMints(rpcConnect());
    st.pairs = st.offered.filter((u) => accepted.has(u.mint));
  } catch (e) { console.warn("[pairs] pump's pair list is unavailable:", e.message); }
  if (!root.isConnected) return;
  paintPairUi(root);
  if (st.open && st.phase === "form") paintModal(root);
}

// The hero's stock line and the pair filter above the cards.
function paintPairUi(root) {
  const on = st.chain === "solana" && st.offered.length > 0;
  const line = root.querySelector("#tk_new"), filter = root.querySelector("#tk_filter");
  line.hidden = !(on && st.pairs.length);
  if (!line.hidden) line.innerHTML = `<b>NEW</b><span>Trade it against SOL, or against a tokenized stock.</span>${st.pairs.slice(0, 3).map((u) => tickerChip(u)).join("")}<span class="sm">${st.pairs.length > 3 ? "+ more, " : ""}with ${esc(st.pairs[0].issuer)}</span>`;
  filter.hidden = !on;
  if (!on) return;
  const used = st.offered.filter((u) => st.coins.some((c) => c.pair === u.mint));
  if (st.filter !== "all" && st.filter !== "stock" && st.filter !== "base" && !used.some((u) => u.mint === st.filter)) st.filter = "all";
  filter.innerHTML = [["all", "Any pair"], ["stock", "Stock pairs"], ["base", "SOL"], ...used.map((u) => [u.mint, u.symbol + (u.name ? " · " + u.name : "")])]
    .map(([v, label]) => `<option value="${esc(v)}" ${st.filter === v ? "selected" : ""}>${esc(label)}</option>`).join("");
}

function paintChainNav(root) {
  if (st.chain === "solana") document.body.removeAttribute("data-net");
  else document.body.setAttribute("data-net", st.chain === "hood" ? "hood" : "bsc");
  const slot = root.querySelector("#nav_chain");
  if (!slot) return;
  slot.innerHTML = Object.keys(CHAINS).filter((c) => c !== st.chain).map((c) =>
    `<button class="navbtn2" data-chain="${c}" aria-label="Switch to ${CHAINS[c].nav}">${CHAINS[c].nav}<span class="nav-chain-word">&nbsp;chain</span>&nbsp;&rarr;</button>`).join("");
  for (const b of slot.querySelectorAll("[data-chain]")) b.onclick = () => switchChain(root, b.dataset.chain);
}

function switchChain(root, chain) {
  if (st.chain === chain) return;
  st.chain = chain;
  st.open = false; st.picked = null; st.staged = null;
  if (st.tab === "video") st.tab = "text";
  st.sol.mine = null; st.hood.mine = null; st.bnb.mine = null;
  st.coins = []; st.priced = {}; st.pair = ""; st.filter = "all";
  paintChainNav(root);
  paintPairUi(root);
  paintWalletPill(root);
  silentEvmConnect(root);
  root.querySelector("#tk_modal").innerHTML = "";
  root.querySelector("#tk_cards").innerHTML = skeleton(6, "tk");
  loadCoins(root).catch(() => {});
}

// ── wallets (per chain) ─────────────────────────────────────────────────────
// One EVM wallet connection is live at a time (evm.js), so an address on one
// EVM chain clears the other's.
const setEvmAddress = (addr) => { st.hood.address = null; st.bnb.address = null; if (st.chain !== "solana") st[st.chain].address = addr; };

// Reconnect the wallet already approved for the current EVM chain, without a
// popup; also warms the evm.js module for the sync fee estimate.
let evm = null;
function silentEvmConnect(root) {
  if (st.chain === "solana") return;
  const chain = st.chain;
  import("../../chain/evm.js").then((m) => {
    evm = m;
    return m.connectEvm({ network: CHAINS[chain].market, silent: true })
      .then((a) => { if (a && st.chain === chain) { setEvmAddress(a); paintWalletPill(root); } });
  }).catch(() => {});
}

async function wireWallet(root) {
  const sol = await import("../../chain/wallets.js");
  st.connectWallet = async () => {
    const { connectSolana, connectEvmChain } = await import("../../ui/wallet-picker.js");
    if (st.chain === "solana") st.sol.wallet = await connectSolana();
    else setEvmAddress(await connectEvmChain(ch().market));
    paintWalletPill(root); paintModal(root);
  };
  st.disconnectWallet = async () => {
    if (st.chain === "solana") { await sol.disconnect(); st.sol.wallet = null; st.sol.burner = null; st.sol.mine = null; }
    else { (await import("../../chain/evm.js")).disconnectEvm(); setEvmAddress(null); st.hood.mine = null; st.bnb.mine = null; }
    paintWalletPill(root); paintModal(root);
  };
  // The wallet may have been disconnected on another page since this one last showed.
  if (st.sol.wallet !== sol.current()) { st.sol.wallet = sol.current(); st.sol.burner = null; st.sol.mine = null; }
  paintWalletPill(root);
  sol.restore().then((w) => { if (w) { st.sol.wallet = w; paintWalletPill(root); paintModal(root); } });
  silentEvmConnect(root);
}

const walletAddr = () => (st.chain === "solana" ? (st.sol.wallet ? st.sol.wallet.publicKey.toBase58() : null) : st[st.chain].address);

const paintWalletPill = (root) => paintNavWallet(root.querySelector("#nav_wallet"), walletAddr(), st.connectWallet, st.disconnectWallet);

// ── markets ─────────────────────────────────────────────────────────────────
// A coin's picture is its source inscription. /img serves it when that is an
// image; when it is not, the picture falls through to the QUANTUM INSCRIBED
// card (an encrypted inscription), then to the gateway's text render.
const fallbacks = (c) => (c.imgAlt
  ? `data-alt="${esc(c.imgAlt.join(" "))}" onerror="const a=this.dataset.alt.split(' ');const n=a.shift();this.dataset.alt=a.join(' ');if(n)this.src=n;else this.onerror=null"`
  : "");
let latestLoad = 0;
async function loadCoins(root) {
  const load = ++latestLoad;
  const cards = root.querySelector("#tk_cards");
  const chain = st.chain;
  const current = () => cards?.isConnected && load === latestLoad && st.chain === chain;
  if (!current()) return;
  let coins = [];
  try {
    if (chain === "solana") {
      coins = await readTokens();
      for (const c of coins) if (c.src) { c.img = imgUrl(c.src); c.imgAlt = [lockedCardUrl(c.src), renderUrl(c.src)]; }
    } else {
      const { readEvmTokens, evmImgUrl, evmRenderUrl } = await import("../../chain/evm.js");
      const network = CHAINS[chain].market;
      coins = await readEvmTokens(network);
      for (const c of coins) if (c.src) { c.img = evmImgUrl(network, c.src); c.imgAlt = [lockedCardUrl(c.src), evmRenderUrl(network, c.src)]; }
    }
  } catch {
    if (!current()) return;
    if (!cards.querySelector(".tkcard")) cards.textContent = "Could not load launches. Retrying shortly.";
    return;
  }
  if (!current()) return;
  st.coins = coins;
  paintCards(root, true);
  paintPairUi(root);
  for (const u of new Set(coins.map(pairOf))) if (u && !st.usd[u.mint]) usdPrice(u.mint).then((p) => { if (p) { st.usd[u.mint] = p; paintCards(root); } });
  if (!coins.length) return;
  const priced = await marketRows(CHAINS[chain].market, coins.map(c => c.mint));
  if (!current()) return;
  st.priced = Object.fromEntries(priced.map(p => [p.mint, p]));
  paintCards(root);
}

function paintCards(root, pricingPending = false) {
  const el = root.querySelector("#tk_cards");
  if (!el || !root.isConnected) return;
  const coins = listed();
  root.querySelector("#tk_count").textContent = coins.length + " LAUNCHED · " + ch().label;
  if (!coins.length) { el.innerHTML = '<span class="sm">no launches yet on ' + ch().label.toLowerCase() + '. be the first.</span>'; return; }
  const shown = st.filter === "all" ? coins : coins.filter((c) => { const u = pairOf(c); return st.filter === "stock" ? !!u : st.filter === "base" ? !u : !!u && u.mint === st.filter; });
  if (!shown.length) { el.innerHTML = '<span class="sm">no launches with this pair yet.</span>'; return; }
  const sorted = shown.slice().sort((a, b) => ((st.priced[b.mint] || {}).mcap || 0) - ((st.priced[a.mint] || {}).mcap || 0));
  el.innerHTML = sorted.map((c) => {
    const p = st.priced[c.mint] || {};
    const u = pairOf(c), inPair = u && st.usd[u.mint];
    const live = Number(p.mcap) > 0;
    const price = Number(p.priceUsd);
    const hasPrice = hasMarketPrice(p);
    return `<div class="flick tkcard" data-mint="${esc(c.mint)}" style="border:1px solid ${live ? "var(--acc)" : "var(--line)"};background:var(--panel);cursor:pointer">
      <div style="aspect-ratio:1;overflow:hidden;background:var(--panel);position:relative">
        ${(p.icon || c.img) ? `<img src="${esc(p.icon || c.img)}" alt="" loading="lazy" ${fallbacks(c)} style="width:100%;height:100%;object-fit:contain;image-rendering:pixelated">` : `<div class="hero" style="display:grid;place-items:center;height:100%;font-size:28px;color:var(--mut)">$${esc((c.symbol || "?").slice(0, 6))}</div>`}
        ${p.chg24 != null ? `<span class="chip live" style="position:absolute;left:6px;top:6px;background:rgba(0,0,0,.85);color:${p.chg24 >= 0 ? "var(--acc)" : "var(--bad)"}">${fmtPct(p.chg24)}</span>` : ""}
      </div>
      <div style="padding:9px 10px 10px">
        <div style="color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font:400 16px 'Jersey 15',monospace">${esc(c.name || "")}</div>
        <div class="sm" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">$${esc(c.symbol || "?")} ${u ? tickerChip(u, "") : ""}</div>
        <div style="margin-top:6px;display:flex;justify-content:space-between;align-items:baseline"><span class="hero" style="font-size:22px">${live ? fmtUsd(p.mcap) : "-"}</span><span class="sm">MC</span></div>
        <div class="sm${inPair ? " t-" + esc(u.symbol) : ""}" style="margin-top:6px${inPair ? ";color:var(--tc,#ffb347)" : ""}">${!hasPrice ? "&nbsp;" : inPair ? (price / st.usd[u.mint]).toPrecision(4) + " " + esc(u.symbol) : "$" + price.toPrecision(4)}</div>
        <div class="sm" style="margin-top:4px;color:${hasPrice ? "var(--mut)" : "var(--cta)"}">${hasPrice ? esc(p.via || "") : pricingPending ? "Loading price…" : "No price data"}</div>
      </div>
    </div>`;
  }).join("");
  for (const card of el.querySelectorAll(".tkcard")) card.onclick = () => openChart(root, card.dataset.mint);
}

function openChart(root, mint) {
  const c = listed().find((x) => x.mint === mint) || {};
  const p = st.priced[mint] || {};
  const chain = ch();
  const modal = root.querySelector("#tk_modal");
  modal.innerHTML = `
<div class="tk_backdrop" style="position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.88);display:flex;align-items:flex-start;justify-content:center;padding:26px 16px;overflow:auto">
  <div class="win" style="width:1120px;max-width:100%;background:var(--bg)">
    <div class="wh"><span data-tty>Chart</span><span style="color:var(--acc)">$${esc(c.symbol || "?")} ${esc(c.name || "")}</span><span class="wh-right">mint: ${esc(shortAddr(mint))}</span><span class="wh-x tk_close">x</span></div>
    <div class="tk_split">
      <aside class="tk_info" data-mint="${esc(mint)}">${infoHtml(c, p, chain, null)}</aside>
      <section style="padding:14px;min-width:0">
        ${p.embed ? `<iframe src="${esc(p.embed)}" style="width:100%;height:480px;border:1px solid var(--line);background:var(--panel)"></iframe>`
          : `<div style="height:480px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:0 20px;text-align:center;border:1px dashed rgba(63,210,79,.3)"><span class="cm" style="color:var(--cta)">Chart unavailable</span><span class="cm">Open ${esc(chain.venue)} to view this token.</span></div>`}
        <div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:12px;align-items:center">
          <a class="cta" style="font-size:16px;padding:8px 14px" href="${esc(tradeUrl(chain.market, mint))}" target="_blank" rel="noopener">${tradeLabel(chain.market)}</a>
          ${p.url ? `<a class="btn2" style="font-size:16px" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.siteLabel || "CHART SITE")}</a>` : ""}
          <span class="btn2 tk_copy" style="font-size:16px" data-copy="${esc(mint)}">COPY MINT</span>
          <span class="btn2 tk_close" style="font-size:16px;margin-left:auto">BACK TO LIST</span>
        </div>
      </section>
    </div>
  </div>
</div>`;
  wireModalClose(modal);
  for (const b of modal.querySelectorAll(".tk_copy")) b.onclick = () => copyText(b, b.dataset.copy);
  typeLabels(modal);
  loadInfo(modal, c, p, chain);
}

// Left pane of the chart modal: what the coin registered on chain. info=null
// paints the head + a skeleton while the description is still loading.
function infoHtml(c, p, chain, info) {
  const live = Number(p.mcap) > 0;
  const hasPrice = hasMarketPrice(p);
  const img = p.icon || c.img;
  const stat = (k, v, color) => `<div class="tk_stat"><span class="lab">${k}</span><span${color ? ` style="color:${color}"` : ""}>${v}</span></div>`;
  const head = `
    <div class="tk_infohead">
      <div class="tk_infoimg">${img ? `<img src="${esc(img)}" alt="" ${fallbacks(c)}>` : `<div class="hero" style="display:grid;place-items:center;height:100%;font-size:20px;color:var(--mut)">$${esc((c.symbol || "?").slice(0, 6))}</div>`}</div>
      <div style="min-width:0">
        <div style="font:400 22px/1.1 'Jersey 15',monospace;color:var(--ink);word-break:break-word">${esc(c.name || "")}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px"><span class="chip">$${esc(c.symbol || "?")}</span><span class="chip">${esc(chain.label)}</span><span class="chip ${hasPrice ? "live" : "soon"}">${hasPrice ? "LIVE" : "NO PRICE DATA"}</span></div>
      </div>
    </div>
    <div class="tk_stats">
      ${stat("price", hasPrice ? "$" + Number(p.priceUsd).toPrecision(4) : "-")}
      ${stat("24h", p.chg24 != null ? fmtPct(p.chg24) : "...", p.chg24 == null ? "" : p.chg24 >= 0 ? "var(--acc)" : "var(--bad)")}
      ${stat("market cap", live ? fmtUsd(p.mcap) : "-")}
      ${stat("24h volume", p.vol24 != null ? fmtUsd(p.vol24) : "...")}
    </div>`;
  if (!info) return head + `<div class="skel" style="border:0;margin-top:16px"><div class="b" style="padding:0"><i></i><i style="width:85%"></i><i style="width:60%"></i><i style="width:40%;margin-top:18px"></i><i style="width:70%"></i><i style="width:55%"></i></div></div>`;

  const section = (label, body) => `<div class="tk_sec"><span class="lab">${label}</span>${body}</div>`;
  const isUrl = (u) => /^https?:\/\//i.test(u || "");
  const shown = (u) => String(u).replace(/^https?:\/\//i, "");
  // Registered links: urls open in a new tab, bare handles show as text.
  const links = [];
  for (const [label, v] of [["website", info.website], ["x / twitter", info.twitter], ["telegram", info.telegram], ["discord", info.discord], ["farcaster", info.farcaster], ["launch post", info.external]]) {
    if (!v || links.some((l) => l[1] === v)) continue;
    links.push([label, v]);
  }
  const linkRows = links.map(([label, v]) => isUrl(v)
    ? `<a class="tk_link" href="${esc(v)}" target="_blank" rel="noopener" title="${esc(v)}"><span class="lab">${label}</span><span>${esc(shown(v))} ↗</span></a>`
    : `<div class="tk_kv" title="${esc(v)}"><span class="lab">${label}</span><span>${esc(v)}</span></div>`).join("");
  // On-chain record: the mint, then every attribute the metadata carries. An
  // attribute may carry its own href (BNB's gateway links); the defaults here
  // are the Solana ones.
  const u = pairOf(c);
  const kvRows = [...(u || !c.pair ? [["pair", "$" + (c.symbol || "?") + " / " + (u ? u.symbol : chain.base), null]] : []), ...(u ? [["quote", u.symbol + (u.issuer ? " (" + u.issuer + ")" : ""), null]] : []), ["mint", c.mint, null], ...info.attributes.map(([k, v, href]) => [k, v, href || (k === "inscription tx" ? chain.view(v) : k === "metadata inscription" ? metaUrl(v) : null)])]
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v, href]) => href
      ? `<a class="tk_link" href="${esc(href)}" target="_blank" rel="noopener" title="${esc(v)}"><span class="lab">${esc(k)}</span><span>${esc(v)} ↗</span></a>`
      : `<div class="tk_kv" title="${esc(v)}"><span class="lab">${esc(k)}</span><span>${esc(v)}</span></div>`).join("");
  return head
    + section("DESCRIPTION", info.description ? `<div class="tk_desc">${esc(info.description)}</div>` : `<span class="cm">no description on record</span>`)
    + section("LINKS", linkRows || `<span class="cm">none registered</span>`)
    + section("ON CHAIN", kvRows);
}

async function loadInfo(modal, c, p, chain) {
  if (!c.mint) return;
  let info = st.info[c.mint];
  if (!info) {
    try {
      info = chain.market === "solana" ? await solanaInfo(c) : chain.market === "bsc" ? await bnbInfo(c) : await hoodInfo(c);
      st.info[c.mint] = info;
    } catch (e) {
      console.warn("[chart] token info failed:", e.message);
      info = { description: "", attributes: [["inscription tx", c.src]] };
    }
  }
  const aside = modal.querySelector(".tk_info");
  if (aside && aside.dataset.mint === c.mint) aside.innerHTML = infoHtml(c, p, chain, info);
}

// The coin's inscribed Metaplex-style JSON (c.meta), mapped to the info pane.
function metaInfo(c, m, metaHref) {
  if (!m || typeof m !== "object") return { description: "", attributes: [["inscription tx", c.src]] };
  const attributes = (m.attributes || []).map((a) => [a.trait_type, a.value]);
  if (c.meta) attributes.push(["metadata inscription", c.meta, metaHref]);
  return { description: m.description || "", website: m.website, twitter: m.twitter, external: m.external_url, attributes };
}

// Solana: the launch inscribed the JSON the coin's uri points at.
async function solanaInfo(c) {
  return metaInfo(c, c.meta ? await readTokenMeta(c.meta) : null);
}

// BNB: the same JSON, inscribed on IQ BSC; the gateway's /data route serves it
// (/token-meta does not walk EVM chains) wrapped in a { data } envelope.
export async function bnbInfo(c) {
  const { evmDataUrl } = await import("../../chain/evm.js");
  const url = c.meta ? evmDataUrl("bsc", c.meta) : null;
  const m = url ? await fetch(url).then((r) => (r.ok ? r.json() : null)).then((raw) => (typeof raw?.data === "string" ? JSON.parse(raw.data) : raw)).catch(() => null) : null;
  return metaInfo(c, m, url);
}

// Robinhood: the Pons token holds its description + socials itself.
async function hoodInfo(c) {
  const [{ readProvider }, { readPonsToken }] = await Promise.all([import("../../chain/evm.js"), import("../../chain/launch/pons.js")]);
  const t = await readPonsToken(readProvider("robinhood"), c.mint);
  return { ...t, attributes: [["inscription tx", c.src]] };
}

async function copyText(btn, text) {
  try {
    await navigator.clipboard.writeText(text);
    const was = btn.textContent;
    btn.textContent = "COPIED";
    setTimeout(() => { btn.textContent = was; }, 1200);
  } catch (e) { console.warn("[chart] copy failed:", e.message); }
}

// ── launch layer ────────────────────────────────────────────────────────────
// VIDEO uploads to SolTube, which lives on Solana only.
const TABS = [["text", "TEXT"], ["ascii", "ASCII"], ["image", "IMAGE"], ["video", "VIDEO"], ["file", "FILE"], ["pick", "MY INSCRIPTIONS"]];
const STEP = {
  text: { title: "Step 1 of 2: write your text", img: "step_text",
    blurb: "Your token starts as text written to the chain. Type it here; the coin page will show it forever." },
  ascii: { title: "Step 1 of 2: turn an image into ASCII", img: "step_ascii",
    blurb: "Pick an image and we turn it into ASCII art on chain. Tune the font size and spacing, then launch." },
  image: { title: "Step 1 of 2: pick your image", img: "step_image",
    blurb: "Your token needs an image that lives on chain. Upload a new one, or pick one you already saved under My inscriptions." },
  video: { title: "Step 1 of 2: pick your video", img: "step_image",
    blurb: "Your video goes on SolTube, stored on chain. Its first frame becomes the coin's image and the coin page links back to it." },
  file: { title: "Step 1 of 2: pick your file", img: "step_file",
    blurb: "Any file can back a token. Up to " + CAP_KB + " KB in the browser; bigger files go through the SDK." },
  pick: { title: "Step 1 of 2: choose a saved inscription", img: "step_pick",
    blurb: "Everything you already inscribed on inscribe.codes or iqlabs.dev shows up here. Pick one and launch it as a token." },
};

function paintModal(root) {
  const modal = root.querySelector("#tk_modal");
  if (!modal || !root.isConnected) return;
  if (!st.open) { modal.innerHTML = ""; return; }
  const body =
    st.phase === "menu" ? menuHtml() :
    st.phase === "inscribing" || st.phase === "launching" ? progressHtml() :
    st.phase === "form" ? formHtml() :
    doneHtml();
  modal.innerHTML = `
<div class="tk_backdrop" style="position:fixed;inset:0;z-index:25;background:rgba(0,0,0,.88);display:flex;align-items:flex-start;justify-content:center;padding:26px 16px;overflow:auto">
  <div class="win" style="width:780px;max-width:100%;background:var(--bg)">
    <div class="wh"><span>Launch a token · ${ch().label}</span><span class="sm wh-right">${st.phase === "menu" ? "step 1 of 2" : st.phase === "form" ? "step 2 of 2" : ""}</span><span class="wh-x tk_close">x</span></div>
    <div style="padding:20px 22px 22px">${body}</div>
  </div>
</div>`;
  wireModalClose(modal, st.phase === "inscribing" || st.phase === "launching");
  wireModalEvents(root, modal);
  typeLabels(modal);
}

// Encoded byte size of whatever is staged on the current tab, or 0.
function stagedBytes() {
  if (st.tab === "text") return st.text.trim() ? new TextEncoder().encode(st.text).length + 80 : 0;
  if (st.tab === "ascii") return st.ascii.out ? new TextEncoder().encode(st.ascii.out).length + 80 : 0;
  return st.staged && st.staged.tab === st.tab ? st.staged.bytes : 0;
}

// What the staged content costs to write. A video is three writes, not one.
const stagedCost = () => (st.tab === "video" ? videoCost(st.staged) : estimateCost(stagedBytes()));

function sizeLine() {
  const bytes = stagedBytes();
  if (!bytes) return "";
  const kb = (bytes / 1024).toFixed(1) + " KB";
  if (st.chain !== "solana") return kb + " -> 3 signatures (the burner uploads the batches)";
  const e = stagedCost();
  // Measured on the default RPC: about 0.7 seconds a chunk.
  return kb + " -> " + e.chunks + " chunk" + (e.chunks > 1 ? "s" : "") + (st.tab === "video" ? ", about " + Math.max(1, Math.ceil(e.chunks * 0.7 / 60)) + " min to upload" : "");
}

function detailsHtml() {
  const bytes = stagedBytes();
  if (!bytes) return "";
  const kb = (bytes / 1024).toFixed(1) + " KB";
  const rows = st.chain === "solana"
    ? (() => {
        const e = stagedCost();
        return [["size", kb], ["parts", e.chunks + " chunk" + (e.chunks > 1 ? "s" : "")],
          ["network fee", (e.network / 1e9).toFixed(5) + " SOL"],
          ["service fee", (e.codeInFee / 1e9).toFixed(5) + " SOL"],
          ["temporary deposit", (e.rent / 1e9).toFixed(5) + " SOL"],
          ["__total", (e.total / 1e9).toFixed(4) + " SOL"]];
      })()
    : [["size", kb], ["wallet signatures", "3 (the burner uploads the batches)"],
       ["__total", evm ? evm.estimateEvmCost(ch().market, bytes).totalLabel : "..."]];
  const body = rows.map(([k, v]) => k === "__total"
    ? `<div class="kv" style="padding:10px 12px 8px;border-top:1px solid var(--line)"><span style="color:var(--ink)">you pay</span><span style="color:var(--acc)">${v}</span></div>`
    : `<div class="kv" style="padding:6px 12px"><span>${k}</span><span style="color:var(--ink2)">${v}</span></div>`).join("");
  return `<details style="margin-top:12px"><summary class="lnk" style="list-style:none;letter-spacing:.1em;padding:6px 0">details &#9656;</summary>
    <div style="margin-top:4px;border:1px solid var(--mut)" class="sm">${body}</div>
    <div class="sm" style="margin-top:10px">Leftover sweeps back to your wallet. File too big? <a href="${SDK_DOCS}" target="_blank" rel="noopener">upload large files from the terminal</a>.</div>
  </details>`;
}

function asciiBox(label, hint, decId, val, incId, note) {
  return `<div style="border:1px solid var(--line);padding:12px 14px">
    <div class="sm" style="display:flex;justify-content:space-between;align-items:baseline"><span>${label}</span><span style="opacity:.6">${hint}</span></div>
    <div style="display:inline-flex;border:1px solid var(--line);overflow:hidden;margin-top:10px;font:400 16px 'Jersey 15',monospace;color:var(--ink)">
      <div id="${decId}" style="width:32px;text-align:center;padding:5px 0;cursor:pointer">-</div>
      <div style="width:46px;text-align:center;padding:5px 0;border-left:1px solid var(--line);border-right:1px solid var(--line);color:var(--acc)">${val}</div>
      <div id="${incId}" style="width:32px;text-align:center;padding:5px 0;cursor:pointer">+</div>
    </div>
    <div class="sm" style="margin-top:8px">${note}</div>
  </div>`;
}

function menuHtml() {
  const tabs = TABS.filter(([id]) => id !== "video" || st.chain === "solana").map(([id, label]) =>
    `<button class="tk_tab chip ${st.tab === id ? "live" : ""}" data-tab="${id}" style="padding:8px 12px;font-size:12px">${label}</button>`).join("");
  const step = STEP[st.tab];
  const dash = "border:1px dashed var(--acc);text-align:center;cursor:pointer;display:block";
  let content = "";
  if (st.tab === "text") {
    content = `<div style="padding:8px;border:1px solid var(--acc);outline:1px dotted var(--acc);outline-offset:3px;background-color:var(--panel2);background-image:radial-gradient(var(--acc) 1px,transparent 1.2px);background-size:5px 5px">
      <textarea id="tk_text" placeholder="gm. on-chain forever." style="width:100%;box-sizing:border-box;min-height:120px;resize:vertical;display:block;background:var(--bg);color:var(--acc);border:1px solid var(--acc);font:400 18px/1.7 'Jersey 15',monospace;padding:14px;outline:none">${esc(st.text)}</textarea>
    </div>`;
  } else if (st.tab === "ascii") {
    content = `
      <label style="${dash};padding:20px">
        <span class="sm" style="font-size:13px">${st.ascii.dataUrl ? "Pick a different image" : "Select image"}</span><br>
        <span class="sm">PNG / JPG / WEBP</span>
        <input id="tk_afile" type="file" accept="image/*" style="display:none">
      </label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px">
        ${asciiBox("Font size", "5 to 50", "tk_fdec", st.ascii.font, "tk_finc", "Smaller packs in more characters.")}
        ${asciiBox("Spacing", "-50 to 50", "tk_sdec", st.ascii.spacing, "tk_sinc", "Distance between characters.")}
      </div>
      ${st.ascii.out ? `<pre style="margin:12px 0 0;border:1px solid var(--line);padding:14px;font:400 7px/1.15 monospace;color:var(--acc);background:var(--panel2);max-height:240px;overflow:auto">${esc(st.ascii.out)}</pre>` : ""}`;
  } else if (st.tab === "image" || st.tab === "file") {
    const staged = st.staged && st.staged.tab === st.tab ? st.staged : null;
    const busy = st.staging && st.staging.tab === st.tab;
    const prompt = busy ? `<span class="ttyspin" style="color:var(--acc)">Compressing ${esc(st.staging.name)}…</span>` : staged ? esc(staged.label) : st.tab === "image" ? "Drop an image here" : "Drop any file here";
    content = `<label style="${dash};padding:26px;font:400 14px/1.9 'Jersey 15',monospace;color:var(--mut)${busy ? ";border-color:var(--acc);cursor:progress" : ""}">
      ${prompt}${busy ? `<br><span class="sm">Making it small enough to live on chain. Nothing is uploaded yet.</span>` : st.tab === "image" ? `<br><span class="sm">You see a preview before anything is paid.</span>` : ""}
      <input id="tk_file" type="file" ${st.tab === "image" ? 'accept="image/*"' : ""} ${busy ? "disabled" : ""} style="display:none">
    </label>
    ${staged && staged.kind === "image" ? `<img src="${staged.body}" alt="" style="margin-top:10px;max-height:160px;border:1px solid var(--line)">` : ""}
    ${st.tab === "file" ? `<a href="${SDK_DOCS}" target="_blank" rel="noopener" style="margin-top:10px;display:flex;justify-content:space-between;border:1px solid #b07a1a;padding:10px 14px;font:400 11px/1.6 'Silkscreen',monospace;color:var(--mut);text-decoration:none"><span>bigger than ${CAP_KB} KB?</span><span style="color:#b07a1a">upload from the terminal -></span></a>` : ""}`;
  } else if (st.tab === "video") {
    const staged = st.staged && st.staged.tab === "video" ? st.staged : null;
    const busy = st.staging && st.staging.tab === "video";
    content = `<label style="${dash};padding:26px;font:400 14px/1.9 'Jersey 15',monospace;color:var(--mut)${busy ? ";border-color:var(--acc);cursor:progress" : ""}">
      ${busy ? `<span class="ttyspin" style="color:var(--acc)" id="tk_vbusy">Shrinking ${esc(st.staging.name)}…</span><br><span class="sm">Making it small enough to live on chain. Nothing is uploaded yet.</span>`
        : staged ? esc(staged.label) : `Pick a video<br><span class="sm">MP4 or WebM. You see the size and the price before anything is paid.</span>`}
      <input id="tk_vfile" type="file" accept="video/mp4,video/webm" ${busy ? "disabled" : ""} style="display:none">
    </label>
    ${staged ? `<div style="display:flex;gap:12px;margin-top:10px;align-items:flex-end;flex-wrap:wrap">
      <img src="${staged.card.poster}" alt="" style="max-height:120px;border:1px solid var(--line)">
      <label class="sm" style="flex:1 1 240px">Title on SolTube
        <input id="tk_vtitle" maxlength="100" value="${esc(staged.card.title)}" style="width:100%;box-sizing:border-box;margin-top:6px;background:var(--bg);color:var(--acc);border:1px solid var(--acc);font:400 16px/1.6 'Jersey 15',monospace;padding:8px 10px;outline:none">
      </label>
    </div>` : ""}`;
  } else {
    content = walletAddr()
      ? `<div id="tk_minelist"><div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">${skeleton(6, "tk")}</div></div>`
      : `<div class="sm" style="border:1px dashed var(--acc);padding:22px;text-align:center">Connect your wallet to see what you have saved. Anything from inscribe.codes or iqlabs.dev shows up here.<br><br><span class="lnk" id="tk_connect2">Connect wallet</span></div>`;
  }
  const ready = hasContent();
  const goLabel = !walletAddr() ? "Connect wallet" : st.tab === "pick" ? (st.picked ? "Continue with pick ->" : "Pick an inscription to continue") : "Continue -> fund";
  const strip = "background:var(--bg);box-decoration-break:clone;-webkit-box-decoration-break:clone";
  return `
    <div style="position:relative;margin-bottom:12px;height:196px;border:1px solid var(--line);background:var(--panel);overflow:hidden">
      ${step.img ? `<div style="position:absolute;inset:0;image-rendering:pixelated;opacity:.8"><img src="public/img/${step.img}.webp" alt="" style="width:100%;height:100%;object-fit:cover;display:block"></div>` : ""}
      <div style="position:relative;padding:18px 16px 16px;display:flex;flex-direction:column;align-items:flex-start;gap:8px;justify-content:flex-end;height:196px;box-sizing:border-box">
        <div class="hero" data-tty style="font-size:30px;min-height:1.1em;padding:6px 12px 4px;${strip}">${esc(step.title)}</div>
        <p style="margin:0;max-width:58ch;font:400 15px/1.6 'Jersey 15',monospace;color:var(--ink);padding:4px 12px;${strip}">${esc(step.blurb)}</p>
      </div>
    </div>
    ${st.kept && st.chain === "solana" ? `<div class="sm" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px;border:1px solid #b07a1a;padding:10px 12px">
      <span style="flex:1 1 240px;min-width:0;overflow-wrap:anywhere"><span style="color:#e0a84e">Unfinished upload</span> · ${esc(st.kept.label)} · wallet ${esc(shortAddr(st.kept.who))}</span>
      <span class="lnk" id="tk_resume">Resume</span><span class="lnk" id="tk_discard">Discard</span>
    </div>` : ""}
    <div style="display:flex;gap:8px;flex-wrap:wrap">${tabs}</div>
    <div style="margin-top:12px">${content}</div>
    ${st.tab === "text" || st.tab === "ascii" || (st.staged && st.staged.tab === st.tab) ? `<div class="sm" id="tk_size" style="margin-top:8px">${sizeLine()}</div>` : ""}
    <div id="tk_est">${st.tab === "pick" ? "" : detailsHtml()}</div>
    ${st.error ? `<div class="sm" style="margin-top:10px;color:var(--bad)">${esc(st.error)}</div>` : ""}
    <button id="tk_go" class="cta" style="width:100%;margin-top:14px;text-align:center" ${ready || !walletAddr() ? "" : "disabled"}>${goLabel}</button>
    ${st.picked ? `<div class="sm" style="margin-top:8px;text-align:center">Using ${esc(st.picked.kind)} inscription ${esc(shortAddr(st.picked.__txSignature))} · <span class="lnk" id="tk_clearpick">upload a new one instead</span></div>` : ""}`;
}

function progressHtml() {
  return `
    <div class="hero" data-tty style="font-size:22px">${st.phase === "inscribing" ? "Writing to chain. Keep this tab open." : "Launching..."}</div>
    <div style="margin-top:14px;border:1px solid var(--line);aspect-ratio:7/3;overflow:hidden;background:var(--panel);image-rendering:pixelated"><img src="public/img/step_chain.webp" alt="" style="width:100%;height:100%;object-fit:cover;display:block"></div>
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:14px" class="sm"><span>Progress</span><span id="tk_steplabel">${esc(st.stepLabel || "preparing")}</span></div>
    <div style="margin-top:6px;border:1px solid var(--acc);padding:3px"><div id="tk_bar" style="height:14px;background:var(--acc);width:${st.progress}%"></div></div>
    <div class="sm" style="margin-top:10px">&gt; keep this tab open until every part lands. ${st.chain === "solana" ? "One approval funds a burner key; everything else signs itself, and leftover sweeps back." : "The burner uploads the batches; you sign 3 small clean transactions, and leftover sweeps back."}</div>`;
}

// The opening buy line of the fee table, the total, and the launch button's
// label: the parts of the form that follow the symbol and the buy as typed.
function feesHtml() {
  const u = picked(), buy = Number(st.buy) || 0, unit = u ? u.symbol : "SOL";
  const usd = u && st.usd[u.mint] && buy ? ` <span class="approx">≈ ${fmtUsd(buy * st.usd[u.mint])}</span>` : "";
  const rows = st.chain === "solana"
    ? [["IQ launch fee", IQ_FEE_SOL + " SOL"], ["opening buy", (buy || 0) + " " + esc(unit) + usd],
       ["total", u ? "~" + (IQ_FEE_SOL + NETWORK_SOL).toFixed(3) + " SOL + " + buy + " " + esc(unit) : "~" + (IQ_FEE_SOL + NETWORK_SOL + buy).toFixed(3) + " SOL"]]
    : st.chain === "bnb"
    ? [["Flap launch fee", "free"], ["metadata + registry writes", "0.001 to 0.002 BNB"], ["opening buy", (buy || 0) + " BNB"],
       ["total", "~" + (0.002 + buy).toFixed(3) + " BNB + gas"]]
    : [["pons launch fee", "0.0005 ETH"], ["total", "~0.0015 ETH + gas"]];
  return rows.map(([k, v], i) => `<div class="kv" style="padding:6px 12px"><span${i === rows.length - 1 ? ' style="color:var(--ink)"' : ""}>${k}</span><span style="color:var(--acc)">${v}</span></div>`).join("");
}
const launchLabel = () => (st.wouldFail ? "Check again" : "Launch on " + ch().venue + (picked() ? " · $" + (st.symbol || "TOKEN") + " / " + picked().symbol : ""));
const pairNote = () => (picked() ? "$" + esc(st.symbol || "TOKEN") + " is priced and traded in " + esc(picked().symbol) + ", on the curve and after it graduates. " : "") + "The pair can't be changed after launch.";

function formHtml() {
  const u = picked(), sol = st.chain === "solana";
  const field = "width:100%;box-sizing:border-box;background:var(--panel2);color:var(--acc);border:1px solid var(--line);font:inherit;font-size:18px;padding:9px 10px";
  return `
    <div class="big" data-tty>Step 2 of 2: name it and launch</div>
    <div class="tk_row" style="display:flex;gap:10px;margin-top:14px">
      <div style="flex:1"><div class="sm">Name</div><input id="tk_name" value="${esc(st.name)}" style="${field}"></div>
      <div style="flex:0 0 140px"><div class="sm">Symbol</div><input id="tk_sym" value="${esc(st.symbol)}" maxlength="10" style="${field}"></div>
    </div>
    <div class="sm" style="margin-top:10px">Description</div>
    <textarea id="tk_desc" style="${field};min-height:54px;resize:vertical;font-size:16px">${esc(st.desc)}</textarea>
    <div style="margin-top:12px">
      <div class="sm">Trading pair</div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:4px">
        <span class="tk-box" id="tk_pairbase">$${esc(st.symbol || "TOKEN")}</span>
        <span class="big" style="color:var(--mut)">/</span>
        ${sol && st.pairs.length
          ? `<select class="csel" id="tk_prov" style="flex:0 1 230px"><option value="">Solana (SOL)</option><option value="stock" ${u ? "selected" : ""}>${esc(st.pairs[0].issuer)}</option></select>`
          : `<span class="tk-box">${ch().base}</span>`}
        ${u ? `<select class="csel" id="tk_pair" style="flex:0 1 230px">${st.pairs.map((x) => `<option value="${esc(x.mint)}" ${x.mint === u.mint ? "selected" : ""}>${esc(x.symbol + (x.name ? " · " + x.name : ""))}</option>`).join("")}</select>` : ""}
      </div>
      ${u ? `<div class="tk-strip">${tickerChip(u, "")}<span class="sm">${st.usd[u.mint] ? "1 " + esc(u.symbol) + " ≈ " + fmtUsd(st.usd[u.mint]) : ""}</span><span style="margin-left:auto;color:var(--ink2)">Stock pairs with ${esc(u.issuer)}</span></div>` : ""}
      <div class="sm" id="tk_pairnote" style="margin-top:6px;line-height:1.6">${pairNote()}</div>
    </div>
    <div class="tk_row" style="display:flex;gap:10px;margin-top:12px">
      ${sol || st.chain === "bnb" ? `<div style="flex:0 0 250px"><div class="sm">Opening buy (${esc(sol && u ? u.symbol : ch().base)})</div><input id="tk_buy" inputmode="decimal" value="${esc(st.buy)}" placeholder="0" style="${field}"></div>` : ""}
      <div style="flex:1"><div class="sm">X link (optional)</div><input id="tk_x" value="${esc(st.xlink)}" placeholder="https://x.com/..." style="${field}"></div>
    </div>
    ${u && !st.short ? `<div class="sm" style="margin-top:8px"><span class="lnk tk_get" style="color:var(--cta);text-decoration:underline;text-underline-offset:4px">Need ${esc(u.symbol)}? Get it with SOL &rarr;</span></div>` : ""}
    ${u && st.short ? `<div class="tk-note"><div style="flex:1;min-width:0"><div style="color:var(--cta)">Not enough ${esc(u.symbol)}.</div><div class="sm" style="font-size:13px">You need ${st.short.need} ${esc(u.symbol)}, you have ${st.short.have} ${esc(u.symbol)}.</div></div><div class="btn tk_get" style="font-size:16px;padding:8px 14px">Get ${esc(u.symbol)} with SOL</div></div>` : ""}
    <div style="margin-top:12px;border:1px solid var(--line)" class="sm" id="tk_fees">${feesHtml()}</div>
    <div class="sm" style="margin-top:8px">${sol ? "Fees stream to token holders (holder-rewards coin). If the launch does not go through, the launch fee is not charged."
      : st.chain === "bnb" ? "Trading fees stream to token holders (Flap dividend coin). The launch is checked before your wallet opens; one that would fail charges nothing."
      : "Launched on Pons; the coin page links back to your on-chain original. If the launch does not go through, nothing is charged."}</div>
    ${u ? `<div class="sm" style="margin-top:8px;border-top:1px dotted var(--line);padding-top:8px;line-height:1.6"><div>Not issued or custodied by inscribe.codes.</div><div>Eligibility follows the issuer's terms.</div></div>` : ""}
    ${st.wouldFail ? `<div class="tk-note bad"><div style="color:var(--bad)">This launch would fail.</div><div style="color:var(--ink2);margin-top:2px">${esc(st.wouldFail)}</div><div class="sm" style="font-size:13px;margin-top:4px">Checked before your wallet opened. Nothing was signed or charged.</div></div>` : ""}
    ${st.error ? `<div class="sm" style="margin-top:10px;color:var(--bad)">${esc(st.error)}</div>` : ""}
    ${st.checking
      ? `<div class="ttyspin sm" style="margin-top:12px;border:1px solid var(--line);text-align:center;padding:13px 0">Checking the launch…</div>`
      : `<button id="tk_launch" class="cta" style="width:100%;margin-top:12px;text-align:center">${esc(launchLabel())}</button>`}
    <div class="sm lnk" id="tk_back" style="margin-top:10px;text-align:center">&larr; back</div>`;
}

function doneHtml() {
  const r = st.result;
  return `
    <div style="border:1px solid var(--line);aspect-ratio:7/3;overflow:hidden;background:var(--panel);image-rendering:pixelated"><img src="public/img/step_launched.webp" alt="" style="width:100%;height:100%;object-fit:cover;display:block"></div>
    <div style="text-align:center;padding:16px 0 4px">
      <div class="hero" style="font-size:48px" data-tty>Launched.</div>
      <div class="big" style="margin-top:12px">$${esc(st.symbol)} · ${esc(st.name)}</div>
      <div style="margin-top:8px;font:400 16px 'Jersey 15',monospace;color:var(--ink2)">Live on ${ch().venue} as $${esc(st.symbol)} / ${picked() ? `<span class="t-${esc(picked().symbol)}" style="color:var(--tc,#ffb347)">${esc(picked().symbol)}</span> · with ${esc(picked().issuer)}` : `<span style="color:var(--ink)">${ch().base}</span>`}</div>
      <div class="sm" style="margin-top:8px">mint: ${esc(r.mint)}<br>a kind=token row was inscribed, so it shows in Markets and on the iqlabs.dev board</div>
    </div>
    <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;margin-top:18px" class="sm">
      <a class="cta" style="font-size:16px;padding:10px 16px" href="${esc(tradeUrl(ch().market, r.mint))}" target="_blank" rel="noopener">View on ${ch().venue}</a>
      <span class="lnk tk_close" style="align-self:center;border:1px solid var(--line);padding:9px 16px">Open in markets</span>
      <span class="lnk tk_again" style="align-self:center;border:1px solid var(--line);padding:9px 16px">Launch another</span>
    </div>`;
}

// ── wiring + flow ───────────────────────────────────────────────────────────
function wireModalClose(modal, locked) {
  for (const el of modal.querySelectorAll(".tk_close")) el.onclick = () => { st.open = false; modal.innerHTML = ""; };
  const back = modal.querySelector(".tk_backdrop");
  if (back && !locked) back.onclick = (e) => { if (e.target === back) { st.open = false; modal.innerHTML = ""; } };
}

function wireModalEvents(root, modal) {
  for (const b of modal.querySelectorAll(".tk_tab")) b.onclick = () => { st.tab = b.dataset.tab; st.error = null; paintModal(root); };
  const text = modal.querySelector("#tk_text");
  if (text) { text.oninput = () => { st.text = text.value; st.picked = null; refreshEstimate(modal); }; text.focus(); }
  const file = modal.querySelector("#tk_file");
  if (file) file.onchange = () => stageFile(root, file.files[0]);
  const resume = modal.querySelector("#tk_resume");
  if (resume) resume.onclick = () => resumeVideo(root);
  const discard = modal.querySelector("#tk_discard");
  if (discard) discard.onclick = () => discardVideo(root);
  const vfile = modal.querySelector("#tk_vfile");
  if (vfile) vfile.onchange = () => stageVideoFile(root, vfile.files[0]);
  const vtitle = modal.querySelector("#tk_vtitle");
  if (vtitle) vtitle.oninput = () => { st.staged.card.title = vtitle.value.trim() || st.staged.name; };
  const afile = modal.querySelector("#tk_afile");
  if (afile) afile.onchange = () => stageAsciiSource(root, afile.files[0]);
  for (const [id, delta, key] of [["tk_fdec", -1, "font"], ["tk_finc", 1, "font"], ["tk_sdec", -1, "spacing"], ["tk_sinc", 1, "spacing"]]) {
    const b = modal.querySelector("#" + id);
    if (b) b.onclick = () => { st.ascii[key] = Math.max(key === "font" ? 5 : -50, Math.min(50, st.ascii[key] + delta)); renderAscii(root); };
  }
  const c2 = modal.querySelector("#tk_connect2");
  if (c2) c2.onclick = () => st.connectWallet().catch((e) => alert(e.message));
  const clear = modal.querySelector("#tk_clearpick");
  if (clear) clear.onclick = () => { st.picked = null; paintModal(root); };
  const again = modal.querySelector(".tk_again");
  if (again) again.onclick = () => {
    st.phase = "menu"; st.picked = null; st.staged = null; st.text = ""; st.ascii = { dataUrl: null, font: 8, spacing: -2, out: "" };
    st.srcSig = null; st.srcKind = null; st.result = null; st.error = null; st.progress = 0;
    paintModal(root);
  };
  const go = modal.querySelector("#tk_go");
  if (go) go.onclick = () => (walletAddr() ? startInscribe(root) : st.connectWallet().catch((e) => alert(e.message)));
  const launch = modal.querySelector("#tk_launch");
  if (launch) launch.onclick = () => { readForm(modal); if (!st.name || !st.symbol) { st.error = "name and symbol are required"; return paintModal(root); } startLaunch(root); };
  const back = modal.querySelector("#tk_back");
  if (back) back.onclick = () => { readForm(modal); st.phase = "menu"; paintModal(root); };
  // The symbol and the opening buy show up in the pair line, the fee table and
  // the button as they are typed; a new pair redraws the form.
  for (const id of ["#tk_sym", "#tk_buy"]) {
    const input = modal.querySelector(id);
    if (input) input.oninput = () => {
      readForm(modal);
      modal.querySelector("#tk_pairbase").textContent = "$" + (st.symbol || "TOKEN");
      modal.querySelector("#tk_pairnote").innerHTML = pairNote();
      modal.querySelector("#tk_fees").innerHTML = feesHtml();
      if (launch) launch.textContent = launchLabel();
    };
  }
  const setPair = (mint) => {
    readForm(modal);
    st.pair = mint; st.buy = ""; st.short = null;
    if (mint && !st.usd[mint]) usdPrice(mint).then((p) => { if (p) { st.usd[mint] = p; if (st.pair === mint && st.phase === "form") paintModal(root); } });
    paintModal(root);
  };
  const prov = modal.querySelector("#tk_prov");
  if (prov) prov.onchange = () => setPair(prov.value ? st.pairs[0].mint : "");
  const pair = modal.querySelector("#tk_pair");
  if (pair) pair.onchange = () => setPair(pair.value);
  for (const get of modal.querySelectorAll(".tk_get")) get.onclick = () => { readForm(modal); getPairToken(root); };
  if (st.tab === "pick" && walletAddr() && st.phase === "menu") loadMine(root);
}

function refreshEstimate(modal) {
  const go = modal.querySelector("#tk_go");
  if (go && walletAddr()) go.toggleAttribute("disabled", !hasContent());
  const box = modal.querySelector("#tk_est");
  if (box) box.innerHTML = st.tab === "pick" ? "" : detailsHtml();
  const size = modal.querySelector("#tk_size");
  if (size) size.textContent = sizeLine();
}

// Copy what is typed in the form into the state. Anything that was wrong with
// the last attempt no longer describes the form once it changes.
function readForm(modal) {
  st.name = ((modal.querySelector("#tk_name") || {}).value || st.name).trim();
  st.symbol = ((modal.querySelector("#tk_sym") || {}).value || "").toUpperCase().trim();
  const d = modal.querySelector("#tk_desc"); if (d) st.desc = d.value;
  st.buy = ((modal.querySelector("#tk_buy") || {}).value || "").trim();
  st.xlink = ((modal.querySelector("#tk_x") || {}).value || "").trim();
  st.error = null; st.wouldFail = null;
}

// "Get <token> with SOL": the same swap window the NFT pages use, filled in
// with what the opening buy still lacks.
async function getPairToken(root) {
  const u = picked();
  const { openSwap } = await import("../nft/swap.js");
  session.wallet = st.sol.wallet;
  const lacking = st.short ? st.short.need - st.short.have : Number(st.buy) || 0;
  openSwap({
    host: root.querySelector("#tk_swap"), cur: u, want: Math.ceil(lacking * 10 ** u.decimals), purpose: "launch",
    onClose: (got) => { if (got) st.short = null; if (st.open && st.phase === "form") paintModal(root); },
  });
}

const hasContent = () =>
  !!st.picked ||
  (st.tab === "text" ? st.text.trim().length > 0 :
   st.tab === "ascii" ? !!st.ascii.out :
   st.staged && st.staged.tab === st.tab);

const dataUrlOf = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

// An image picked on the IMAGE tab is turned into WebP here, before its size is
// judged (the FILE tab keeps a file byte for byte): a photo or a
// screenshot is far over the cap as it comes and well under it compressed. The
// longest edge steps down until it fits. The original is kept when it is the
// smaller of the two (tiny pixel art), and a GIF is only converted when it does
// not fit as it is, since converting drops its animation.
async function webpOf(f) {
  const bitmap = await createImageBitmap(f);
  const canvas = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height });
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  const pixels = canvas.getContext("2d").getImageData(0, 0, bitmap.width, bitmap.height);
  const { compressImage } = await import("../../ui/image.js");
  let out;
  for (const maxEdge of [1024, 768, 512]) {
    out = await compressImage(pixels, { maxEdge });
    if (out.bytes.length * (4 / 3) / 1024 <= CAP_KB) break;
  }
  return new Blob([out.bytes], { type: out.mime });
}

async function stageFile(root, f) {
  if (!f || st.staging) return;
  const tab = st.tab;
  const fits = (body) => body.length / 1024 <= CAP_KB;
  let body = await dataUrlOf(f);
  if (tab === "image" && f.type.startsWith("image/") && !(f.type === "image/gif" && fits(body))) {
    // Compressing a large image takes a few seconds: say so, and let that paint
    // before the work starts.
    st.staging = { tab, name: f.name }; st.staged = null; st.error = null;
    paintModal(root);
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    try { const webp = await dataUrlOf(await webpOf(f)); if (webp.length < body.length || !fits(body)) body = webp; }
    catch (e) { console.warn("[stage] could not convert " + f.name + " to webp, using it as it is:", e.message); }
    st.staging = null;
  }
  const kb = body.length / 1024;
  if (!fits(body)) { st.error = f.name + " is " + kb.toFixed(0) + " KB encoded; the browser cap is " + CAP_KB + " KB. Use the SDK for big files."; st.staged = null; }
  else { st.error = null; st.picked = null; st.staged = { tab, kind: tab === "image" || f.type.startsWith("image/") ? "image" : "file", body, label: f.name + " · " + kb.toFixed(0) + " KB", bytes: Math.ceil(kb * 1024) }; }
  paintModal(root);
}

// A picked video is re-encoded small and its poster frame taken, all in the
// page; the upload itself starts with Continue.
async function stageVideoFile(root, f) {
  if (!f || st.staging) return;
  st.staging = { tab: "video", name: f.name }; st.staged = null; st.error = null;
  paintModal(root);
  try {
    const { prepareVideo } = await import("../../ui/video.js");
    const out = await prepareVideo(f, (p) => {
      const line = root.querySelector("#tk_vbusy");
      if (line) line.textContent = "Shrinking " + f.name + " " + Math.round(p * 100) + "%";
    });
    const body = await dataUrlOf(out.mp4);
    const name = f.name.replace(/\.[^.]+$/, "").slice(0, 100);
    st.staged = {
      tab: "video", kind: "video", body, bytes: body.length, name,
      card: { title: name, poster: await dataUrlOf(out.poster), dur: out.dur, res: out.res, size: out.mp4.size },
      label: f.name + " · " + Math.floor(out.dur / 60) + ":" + String(out.dur % 60).padStart(2, "0") + " · " + (out.mp4.size / 1048576).toFixed(1) + " MB",
    };
    st.picked = null;
  } catch (e) {
    st.error = String((e && e.message) || e);
  }
  st.staging = null;
  paintModal(root);
}

// Pick an unfinished upload back up: the same bytes go to the same burner, so
// the chunks already on chain are skipped and nothing is paid for twice.
async function resumeVideo(root) {
  if (!walletAddr()) { await st.connectWallet().catch((e) => alert(e.message)); if (!walletAddr()) return; }
  if (walletAddr() !== st.kept.who) {
    st.error = "This upload was started by wallet " + shortAddr(st.kept.who) + ". Connect that wallet to resume it.";
    return paintModal(root);
  }
  const { who, ...staged } = st.kept;
  st.tab = "video"; st.staged = staged; st.picked = null;
  startInscribe(root);
}

// Forget an unfinished upload and return what its burner still holds.
async function discardVideo(root) {
  const mine = walletAddr() === st.kept.who;
  st.kept = null;
  await drop("video").catch(() => {});
  paintModal(root);
  if (!mine) return;
  try {
    const { sweep } = await import("../../chain/burner.js");
    await sweep(rpcConnect(), await ensureSolBurner(), st.sol.wallet.publicKey);
  } catch (e) { console.warn("[video] nothing swept back:", e && e.message); }
}

function stageAsciiSource(root, f) {
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => { st.ascii.dataUrl = reader.result; renderAscii(root); };
  reader.readAsDataURL(f);
}

async function renderAscii(root) {
  if (!st.ascii.dataUrl) { paintModal(root); return; }
  try {
    st.ascii.out = await toAscii(st.ascii.dataUrl, st.ascii.font, st.ascii.spacing);
    st.picked = null;
    st.error = null;
  } catch (e) { st.error = "ascii render failed: " + e.message; }
  paintModal(root);
}

async function loadMine(root) {
  const modal = root.querySelector("#tk_modal");
  const el = modal && modal.querySelector("#tk_minelist");
  if (!el) return;
  const side = st.chain === "solana" ? st.sol : st[st.chain];
  if (!side.mine) {
    try {
      // launch-registry rows are not inscriptions
      const rows = st.chain === "solana" ? (await readMine(walletAddr(), 30)).rows
        : (await (await import("../../chain/evm.js")).readEvmMine(ch().market, walletAddr(), 30)).rows;
      side.mine = rows.filter((r) => r.kind !== "token");
    } catch (e) { el.textContent = "could not load your inscriptions: " + e.message; return; }
  }
  const mine = side.mine;
  if (!mine.length) { el.innerHTML = '<div style="text-align:center;padding:16px 0"><div class="big">Nothing saved yet</div><p class="sm">Upload an image first. It is saved on chain, then you come straight back here to launch it.</p></div>'; return; }
  el.innerHTML = '<div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;max-height:236px;overflow-y:auto">' + mine.map((r, i) => {
    const picture = r.kind === "video" ? posterOf(r) : r.kind === "locked" ? lockedCardUrl(r.__txSignature)
      : typeof r.body === "string" && r.body.startsWith("data:image/") ? r.body : null;
    return `<div class="tk_pickit" data-i="${i}" style="min-width:0;border:1px solid ${st.picked === r ? "var(--acc)" : "var(--line)"};cursor:pointer">
      <div style="aspect-ratio:7/4;overflow:hidden;background:var(--panel);display:grid;place-items:center">${picture ? `<img src="${picture}" alt="" style="width:100%;height:100%;object-fit:cover">` : `<span class="sm">${esc(r.kind)}</span>`}</div>
      <div style="padding:7px 9px" class="sm"><span class="chip" style="padding:1px 6px">${esc(r.kind)}</span> ${fmtWhen(r.__blockTime)}<div style="margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.kind === "video" && r.title ? r.title : shortAddr(r.__txSignature || ""))}</div></div>
    </div>`;
  }).join("") + "</div>";
  for (const it of el.querySelectorAll(".tk_pickit")) it.onclick = () => {
    const r = mine[Number(it.dataset.i)];
    // A video launches through its poster, staged on the image tab.
    if (r.kind === "video") useVideo(r); else { st.picked = r; st.staged = null; }
    paintModal(root);
  };
}

function liveProgress(root, pct, label) {
  st.progress = Math.max(st.progress, Math.min(100, pct));
  if (label) st.stepLabel = label;
  const bar = root.querySelector("#tk_bar");
  const lab = root.querySelector("#tk_steplabel");
  if (bar) bar.style.width = st.progress + "%";
  if (lab && label) lab.textContent = label;
  if (!bar) paintModal(root);
}

async function startInscribe(root) {
  if (!hasContent()) return;
  if (videoSrc() && videoSrc().who !== walletAddr()) {
    st.error = "This video was uploaded by another wallet. Connect the wallet that uploaded it, or pick your own image.";
    return paintModal(root);
  }
  if (st.picked) {
    st.srcSig = st.picked.__txSignature;
    st.srcKind = st.picked.kind;
    st.phase = "form";
    return paintModal(root);
  }
  st.phase = "inscribing"; st.progress = 2; st.stepLabel = "preparing"; st.error = null;
  paintModal(root);
  try {
    const who = walletAddr();
    // Read at the write, not before: a video upload stages its poster first.
    const staged = () => (st.tab === "text" ? ["text", st.text] : st.tab === "ascii" ? ["ascii", st.ascii.out] : [st.staged.kind, st.staged.body]);
    let sig, kind, body;
    if (st.chain === "solana") {
      liveProgress(root, 4, "deriving your burner key (one signature)");
      const connection = rpcConnect();
      const burner = await ensureSolBurner();
      const { inscribeRow, uploadVideo } = await import("../../chain/feed.js");
      if (st.tab === "video") {
        // The video goes on SolTube first. From there it is a launch from a
        // SolTube video like any other: its poster is written as the image.
        liveProgress(root, 10, "funding + uploading the video to SolTube");
        // Kept before the first chunk and again once the mp4 is on chain, so a
        // reload at any point can pick the upload back up.
        const job = st.staged;
        const remember = () => keep("video", { ...job, who }).then(() => { st.kept = { ...job, who }; }, () => {});
        await remember();
        const up = await uploadVideo({
          connection, wallet: st.sol.wallet, burner, video: job, onUploaded: remember,
          onProgress: (p) => liveProgress(root, 10 + Math.round(p * 0.7)),
        });
        notify(up.sig, up.row, {}, soltubeTable);
        st.kept = null;
        drop("video").catch(() => {});
        useVideo({ ...up.row, __txSignature: up.sig });
        if (st.error) throw new Error(st.error);
        st.sol.mine = null;
      }
      [kind, body] = staged();
      liveProgress(root, 10, videoSrc() ? "writing the coin's image" : "funding + writing to chain");
      ({ sig } = await inscribeRow({
        connection, wallet: st.sol.wallet, burner, kind, body, speed: "light",
        onProgress: (p) => liveProgress(root, 10 + Math.round(p * 0.85)),
        onRetry: () => liveProgress(root, st.progress, "paused, retrying (funds are safe in your burner)"),
      }));
      notify(sig, { kind, body, who });
    } else {
      [kind, body] = staged();
      const { inscribeEvm, notifyEvm } = await import("../../chain/evm.js");
      const network = ch().market;
      ({ sig } = await inscribeEvm({
        network, kind, body, who,
        onProgress: (p) => liveProgress(root, 10 + Math.round(p * 0.7)),
        onStatus: (label) => liveProgress(root, st.progress, label),
      }));
      void notifyEvm(network, sig, { kind, body, who });
    }
    st.srcSig = sig; st.srcKind = kind;
    st.sol.mine = null; st.hood.mine = null; st.bnb.mine = null;
    st.phase = "form";
  } catch (e) {
    st.phase = "menu";
    st.error = String((e && e.message) || e);
  }
  paintModal(root);
}

async function ensureSolBurner() {
  if (st.sol.burner) return st.sol.burner;
  const { deriveBurner } = await import("../../chain/burner.js");
  st.sol.burner = await deriveBurner((m) => st.sol.wallet.signMessage(m));
  return st.sol.burner;
}

async function startLaunch(root) {
  if ((st.chain === "solana" || st.chain === "bnb") && !(await checkLaunch(root))) return;
  st.phase = "launching"; st.progress = 5; st.stepLabel = "preparing"; st.error = null;
  paintModal(root);
  try {
    if (st.chain === "solana") await launchSolana(root);
    else if (st.chain === "bnb") await launchBnb(root);
    else await launchHood(root);
    st.phase = "done";
    loadCoins(root).catch(() => {});
  } catch (e) {
    st.phase = "form";
    // The Flap launcher simulates before the wallet opens; a launch that would
    // fail arrives here with the decoded revert.
    if (e && e.wouldFail) st.wouldFail = e.wouldFail;
    else st.error = String((e && e.message) || e);
  }
  paintModal(root);
}

// Validate buy, verify wallet BNB covers buy + metadata inscription fee, and
// run Flap's eth_call preflight before any on-chain metadata write is signed.
export async function checkBnbLaunch({ name, symbol, buy = "0", metaJson, hasMeta = false }) {
  const { evmSigner, evmDataUrl, evmWriteFee } = await import("../../chain/evm.js");
  const { launchOnFlap, parseBnb } = await import("../../chain/launch/flap.js");
  const network = CHAINS.bnb.market;
  const value = parseBnb(buy);
  const signer = evmSigner(network);
  const metaFee = hasMeta ? 0n : evmWriteFee(network, new TextEncoder().encode(metaJson).length);
  const need = value + metaFee;
  const bal = await signer.provider.getBalance(await signer.getAddress());
  if (bal <= need) {
    const wouldFail = "not enough BNB in your wallet (need > " + (Number(need) / 1e18).toFixed(5) + " BNB + gas, have " + (Number(bal) / 1e18).toFixed(5) + " BNB)";
    throw Object.assign(new Error(wouldFail), { wouldFail });
  }
  await launchOnFlap({ signer, name, symbol, meta: evmDataUrl(network, "0x" + "0".repeat(64)), buy, checkOnly: true });
}

// Before anything is signed or paid: does the wallet hold the opening buy, and
// would the launch itself go through? The launch is simulated with a stand-in
// metadata address of the real one's length. Returns whether to go on.
async function checkLaunch(root) {
  const u = picked(), need = Number(st.buy) || 0;
  st.checking = true; st.short = null;
  paintModal(root);
  try {
    if (st.chain === "bnb") {
      const { evmImgUrl, evmRenderUrl } = await import("../../chain/evm.js");
      const metaJson = JSON.stringify(buildBnbMeta(evmImgUrl, evmRenderUrl).meta);
      await checkBnbLaunch({ name: st.name, symbol: st.symbol, buy: st.buy || "0", metaJson, hasMeta: !!st.metaDone && st.metaDone.json === metaJson });
      return true;
    }
    const connection = rpcConnect();
    if (u && need) {
      const { tokenBalance } = await import("../../chain/token.js");
      const { PublicKey } = await import("@solana/web3.js");
      const have = (await tokenBalance(connection, st.sol.wallet.publicKey, new PublicKey(u.mint))) / 10 ** u.decimals;
      if (have < need) { st.short = { need, have }; getPairToken(root); return false; }
    }
    const { launchOnPump } = await import("../../chain/launch/pumpfun.js");
    await launchOnPump({ connection, wallet: st.sol.wallet, name: st.name, symbol: st.symbol, uri: metaUrl("1".repeat(88)), pair: st.pair, buy: st.buy || "0", checkOnly: true });
    return true;
  } catch (e) {
    if (e && e.wouldFail) st.wouldFail = e.wouldFail;
    else st.error = String((e && e.message) || e);
    return false;
  } finally {
    st.checking = false;
    if (st.phase === "form") paintModal(root);
  }
}

async function launchSolana(root) {
  const connection = rpcConnect();
  const burner = await ensureSolBurner();
  // An encrypted inscription launches with its card: the ciphertext is the art.
  const locked = st.srcKind === "locked";
  const image = st.srcKind === "image" ? imgUrl(st.srcSig) : locked ? lockedCardUrl(st.srcSig) : renderUrl(st.srcSig);
  // A coin made from a SolTube video links back to the video, not to the
  // poster inscription its image comes from.
  const viewLink = videoSrc() ? "https://iqlabs.dev/?menu=soltube&v=" + videoSrc().sig : ch().view(st.srcSig);
  const meta = {
    name: st.name, symbol: st.symbol,
    description: (st.desc.trim() ? st.desc.trim() + "\n\n" : "") + (locked
      ? "quantum inscribed: this coin is an encrypted Solana inscription, locked with hanLock. only its password opens it. make your own encrypted inscription at https://iqlabs.dev/?menu=codein original: " + viewLink
      : "fully on-chain: this coin's artwork and metadata are Solana inscriptions. recover them with the IQ SDK from the chain alone. original: " + viewLink),
    image, external_url: viewLink, website: st.xlink || viewLink, showName: true,
    attributes: [
      { trait_type: "inscription tx", value: st.srcSig },
      { trait_type: "inscription kind", value: st.srcKind },
      ...(videoSrc() ? [{ trait_type: "soltube video", value: videoSrc().sig }] : []),
      { trait_type: "rewards", value: "token holders" },
      ...(picked() ? [{ trait_type: "trading pair", value: picked().symbol }, { trait_type: "pair mint", value: st.pair }] : []),
      { trait_type: "storage", value: "fully on-chain (solana code-in)" },
      { trait_type: "registry", value: "iq6900-codein-feed-v1 / tokens" },
    ],
    properties: { category: "image", files: [{ uri: image, type: "image/png" }] },
  };
  if (st.xlink) meta.twitter = st.xlink;
  // The video rides in the Metaplex field wallets and explorers play. Not in
  // pump.fun's own `video` field: its player only loads from pump's storage,
  // by file name, and would show a broken player in place of the image.
  if (videoSrc()) {
    meta.animation_url = mediaUrl(videoSrc().src);
    meta.properties = { category: "video", files: [...meta.properties.files, { uri: meta.animation_url, type: "video/mp4" }] };
  }
  // Warm the gateway caches: pump fetches uri + image with short timeouts and a
  // cold reassembly (~25s) would cache as a permanent miss.
  try { fetch(image, { mode: "no-cors" }); } catch (e) {}

  liveProgress(root, 10, "inscribing the coin metadata");
  const { inscribeMeta, recordLaunch } = await import("../../chain/feed.js");
  // A launch that stopped after this step is tried again with the metadata
  // already on chain, as long as the form still says the same thing.
  const json = JSON.stringify(meta);
  if (!st.metaDone || st.metaDone.json !== json) st.metaDone = { json, sig: (await inscribeMeta({ connection, wallet: st.sol.wallet, burner, json })).sig };
  const metaSig = st.metaDone.sig;
  try { fetch(metaUrl(metaSig), { mode: "no-cors" }); } catch (e) {}

  liveProgress(root, 35, "creating the coin on pump.fun");
  const { launchOnPump } = await import("../../chain/launch/pumpfun.js");
  st.result = await launchOnPump({
    connection, wallet: st.sol.wallet, name: st.name, symbol: st.symbol,
    uri: metaUrl(metaSig), pair: st.pair, buy: st.buy || "0",
    onStep: (label) => liveProgress(root, Math.min(90, st.progress + 18), label),
  });

  liveProgress(root, 95, "recording the launch in the registry");
  // The coin exists either way; a registry miss is reported, not fatal.
  try {
    const { sig, row } = await recordLaunch({ connection, wallet: st.sol.wallet, burner,
      token: { mint: st.result.mint, name: st.name, symbol: st.symbol, src: st.srcSig, meta: metaSig, ...(st.pair ? { pair: st.pair } : {}), at: Math.floor(Date.now() / 1000) } });
    notify(sig, row, {}, tokensTable);
  } catch (e) { console.warn("[launch] registry row failed, the coin is live anyway:", e.message); }
}

async function launchHood(root) {
  const { evmSigner, evmImgUrl, evmRenderUrl, recordEvmLaunch, notifyEvm, TOKENS_TABLE } = await import("../../chain/evm.js");
  const { launchOnPons, stripUrls, PONS_DESC_MAX } = await import("../../chain/launch/pons.js");
  const network = ch().market;
  const who = walletAddr();
  const locked = st.srcKind === "locked";
  const logo = st.srcKind === "image" ? evmImgUrl(network, st.srcSig) : locked ? lockedCardUrl(st.srcSig) : evmRenderUrl(network, st.srcSig);
  const viewLink = ch().view(st.srcSig);
  // Pons hides descriptions over 256 chars or containing any url (measured);
  // the recovery pointer rides socials.website instead.
  const description = (stripUrls(st.desc) + (locked
    ? " quantum inscribed: an encrypted inscription locked with hanLock. make your own on IQ Labs Hood In"
    : " fully on-chain, reassembles via the IQ SDK")).trim().slice(0, PONS_DESC_MAX);
  try { fetch(logo, { mode: "no-cors" }); } catch (e) {}

  liveProgress(root, 20, "launching on pons");
  const out = await launchOnPons({
    signer: evmSigner(network), name: st.name, symbol: st.symbol, logo, description,
    socials: { twitter: st.xlink, website: viewLink },
    onStep: (label) => liveProgress(root, Math.min(85, st.progress + 20), label),
  });
  st.result = { mint: out.token, sig: out.txHash };

  liveProgress(root, 92, "recording the launch in the registry");
  try {
    const { sig, row } = await recordEvmLaunch({ network, who, token: { mint: out.token, name: st.name, symbol: st.symbol, src: st.srcSig, at: Math.floor(Date.now() / 1000) } });
    void notifyEvm(network, sig, row, TOKENS_TABLE);
  } catch (e) { console.warn("[launch] registry row failed, the coin is live anyway:", e.message); }
}

function buildBnbMeta(evmImgUrl, evmRenderUrl) {
  const network = CHAINS.bnb.market;
  const locked = st.srcKind === "locked";
  const image = st.srcKind === "image" ? evmImgUrl(network, st.srcSig) : locked ? lockedCardUrl(st.srcSig) : evmRenderUrl(network, st.srcSig);
  const viewLink = CHAINS.bnb.view(st.srcSig);
  const meta = {
    name: st.name, symbol: st.symbol,
    description: (st.desc.trim() ? st.desc.trim() + "\n\n" : "") + (locked
      ? "quantum inscribed: this coin is an encrypted BNB Chain inscription, locked with hanLock. only its password opens it. original: " + viewLink
      : "fully on-chain: this coin's artwork and metadata are BNB Chain inscriptions. recover them with the IQ SDK from the chain alone. original: " + viewLink),
    image, external_url: viewLink, website: st.xlink || viewLink,
    attributes: [
      { trait_type: "inscription tx", value: st.srcSig },
      { trait_type: "inscription kind", value: st.srcKind },
      { trait_type: "rewards", value: "token holders" },
      { trait_type: "storage", value: "fully on-chain (bsc code-in)" },
      { trait_type: "registry", value: "iq6900-codein-feed-v1 / tokens" },
    ],
  };
  if (st.xlink) meta.twitter = st.xlink;
  return { meta, image };
}

// BNB: the metadata JSON is inscribed on IQ BSC first (one wallet popup), then
// mirrored to Flap's IPFS pin so flap.sh renders the coin; the launch itself
// carries the pinned CID, or the permanent gateway URL when the pin fails.
async function launchBnb(root) {
  const { evmSigner, evmImgUrl, evmRenderUrl, evmDataUrl, inscribeEvmMeta, recordEvmLaunch, notifyEvm, TOKENS_TABLE } = await import("../../chain/evm.js");
  const { launchOnFlap, mirrorFlapMetadata } = await import("../../chain/launch/flap.js");
  const network = ch().market;
  const who = walletAddr();
  const { meta, image } = buildBnbMeta(evmImgUrl, evmRenderUrl);
  // Warm the gateway's image cache before flap.sh and wallets fetch it.
  try { fetch(image, { mode: "no-cors" }); } catch (e) {}

  liveProgress(root, 10, "inscribing the coin metadata (approve in your wallet)");
  const json = JSON.stringify(meta);
  // A launch that stopped after this step is tried again with the metadata
  // already on chain, as long as the form still says the same thing.
  if (!st.metaDone || st.metaDone.json !== json) st.metaDone = { json, sig: (await inscribeEvmMeta({ network, json, who })).sig };
  const metaSig = st.metaDone.sig;

  liveProgress(root, 30, "mirroring the metadata for flap.sh");
  const flapMeta = await mirrorFlapMetadata({
    imageUrl: image, description: meta.description, website: meta.website, twitter: st.xlink,
    creator: who, fallback: evmDataUrl(network, metaSig),
  });

  liveProgress(root, 45, "creating the coin on Flap");
  const out = await launchOnFlap({
    signer: evmSigner(network), name: st.name, symbol: st.symbol, meta: flapMeta, buy: st.buy || "0",
    onStep: (label) => liveProgress(root, Math.min(88, st.progress + 12), label),
  });
  st.result = { mint: out.token, sig: out.txHash };

  liveProgress(root, 92, "recording the launch in the registry");
  try {
    const { sig, row } = await recordEvmLaunch({ network, who,
      token: { mint: out.token, name: st.name, symbol: st.symbol, src: st.srcSig, meta: metaSig, at: Math.floor(Date.now() / 1000) } });
    void notifyEvm(network, sig, row, TOKENS_TABLE);
  } catch (e) { console.warn("[launch] registry row failed, the coin is live anyway:", e.message); }
}
