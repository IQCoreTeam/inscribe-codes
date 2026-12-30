// The mint panel (design/NFT Launchpad Flow v6 + Phases B Mint): overall
// progress, one row per sale phase with this wallet's standing under it,
// details and the mint action for one collection. The button mints from the
// cheapest open phase the wallet qualifies for; clicking another open row
// changes that. It is the right column of the collection
// page and the market's side window while a collection is open. The mint runs
// inline: approve -> confirming (tty bar + log) -> Minted, which replaces the
// whole panel until "Mint another".
import { esc, fmtSol, shortAddr } from "../../ui/fmt.js";
import * as nft from "../../services/nft-backend.js";
import { tensorItem } from "../../services/markets.js";
import { connect as rpcConnect, setRpc, hasOwnRpc, explorerTx } from "../../chain/rpc.js";
import { steady } from "../../chain/steady.js";
import { amountOf, tcls, segsHtml, usdSlot, fillUsd } from "./launchpad.js";
import { inOrder, describeGates, gateLabel, priceLabel, windowLabel, limitLabel, statusLabel, statusColor } from "./phases.js";
import { session, addr, connectWallet, ensureBurner } from "./session.js";

const MINT_OVERHEAD = "~0.0135 SOL"; // image + metadata inscription + asset rent, measured on mainnet
const BAR_W = 28;
const bar = (p) => { const n = Math.max(0, Math.min(BAR_W, Math.round((BAR_W * p) / 100))); return "[" + "█".repeat(n) + "░".repeat(BAR_W - n) + "] " + Math.round(p) + "%"; };
const STAGE_PCT = { funding: 5, pass: 10, deposit: 15, reserve: 20, image: 25, metadata: 80, register: 90, confirming: 95 };
const STAGE_LINE = {
  pass: () => "eligibility confirmed, mint pass claimed",
  deposit: () => "deposit paid",
  reserve: () => "reserving your item",
  image: (x) => "item " + (x && x.index != null ? "#" + x.index : "") + ": inscribing the image",
  metadata: () => "inscribing the details",
  register: () => "registering the NFT (co-sign)",
  confirming: () => "waiting for confirmation",
};

// onMinted(collection) fires with the refreshed collection after a mint lands.
// Returns { repaint } for the page to call when the wallet changes.
export function mountMintPanel(el, col, { onMinted } = {}) {
  // short: { need, have } raw token units, set when a mint stopped because the
  // wallet does not hold enough of the collection's token.
  // phases: the collection's phases judged for the connected wallet; sel: the
  // phase id the visitor picked (the cheapest open one when they picked none).
  const st = { col, phases: null, loadError: null, sel: null, mint: "idle", pct: 0, log: [], result: null, error: null, short: null, busy: false };
  const q = (sel) => el.querySelector(sel);
  const cur = () => nft.curOf(st.col);

  async function load() {
    const wallet = addr();
    try {
      const phases = (await nft.phases(st.col.slug, wallet)).phases;
      await describeGates(phases);
      if (wallet !== addr()) return; // the wallet changed while this was loading
      st.phases = phases; st.loadError = null;
    } catch (e) { st.loadError = String((e && e.message) || e); }
    paint();
  }

  // This wallet under one phase: can it mint there, and the line that says why.
  function mine(p) {
    const closed = p.status === "ended" || p.status === "sold_out";
    if (p.eligible === null) return p.gate === "open" ? { ok: true, t: "" } : { unknown: true, t: closed ? "" : "connect to check" };
    if (p.eligible) return { ok: true, t: closed || p.gate === "open" ? "" : "✓ eligible" };
    if (p.perWallet && p.walletMints + p.walletReserved >= p.perWallet) return { used: true, t: closed ? "" : p.walletMints + p.walletReserved + " / " + p.perWallet + " minted" };
    const g = p.gateInfo || {};
    return { t: closed ? "" : p.gate === "merkle" ? "not on the list" : p.gate === "token" ? "needs " + gateLabel(p).replace("Token WL: ", "").replace(/\+$/, "") : "no " + (g.name || "matching") + " NFT in this wallet" };
  }
  const can = (p) => !!addr() && p.status === "live" && p.eligible === true;
  const picked = () => { const open = st.phases.filter(can).sort((a, b) => a.priceLamports - b.priceLamports); return open.find((p) => p.id === st.sel) || open[0] || null; };
  // Why the button cannot mint, when no phase is open to this wallet.
  function cannot() {
    const c = st.col, ps = st.phases;
    if ((c.maxSupply && c.minted >= c.maxSupply) || ps.every((p) => p.status === "sold_out")) return "Sold out · buy one in Market";
    if (ps.every((p) => p.status === "ended" || p.status === "sold_out")) return "Mint ended";
    const pub = ps.find((p) => p.gate === "open" && p.status === "upcoming");
    return (ps.some((p) => p.status === "live" && mine(p).used) ? "Limit reached" : ps.some((p) => p.status === "live") ? "Not eligible yet" : "Not started yet") + (pub ? " · public " + statusLabel(pub).replace("starts", "opens") : "");
  }

  function topHtml() {
    const c = st.col, u = cur(), sel = picked();
    return `
      <div class="lab" style="letter-spacing:.2em;opacity:.7">Mint</div>
      <div>
        <div class="cc-segs" style="height:14px;margin:0">${segsHtml(c.minted, c.maxSupply)}</div>
        <div class="nf-mintedline"><span style="color:var(--acc)">${c.maxSupply ? Math.round((100 * c.minted) / c.maxSupply) : 0}% minted</span><span>${c.minted.toLocaleString("en-US")} / ${c.maxSupply.toLocaleString("en-US")}</span></div>
      </div>
      <div class="phl">${inOrder(st.phases).map((p) => {
        const me = mine(p), off = p.status === "ended" || p.status === "sold_out" || (!!addr() && !me.ok && !me.unknown), on = sel && sel.id === p.id;
        return `<div class="phrow${can(p) ? " can" : ""}${on ? " sel" : ""}${off && !on ? " dim" : ""}" data-phase="${p.id}"><span class="n">${esc(p.name)}</span><span class="p ${tcls(c)}">${esc(priceLabel(p, u))}</span><span class="l">${esc(limitLabel(p).replace("unlimited", "no limit"))}</span><span class="g">${esc(gateLabel(p))}</span><span class="st" style="color:${statusColor(p)}">${esc(statusLabel(p))}</span><span class="c">${p.minted.toLocaleString("en-US")}${p.maxMints ? " / " + p.maxMints.toLocaleString("en-US") : ""}</span><span class="me" style="color:${me.ok ? "#8dffa0" : me.unknown ? "#737f74" : "#ffb347"}">${esc(me.t)}</span></div>`;
      }).join("")}</div>
      <div class="phnote">${u && sel ? `<span style="color:var(--ink2)">${usdSlot(sel.priceLamports, c)}</span> · ${esc(u.symbol)}${u.issuer ? " · issued by " + esc(u.issuer) : ""} · ` : ""}+ ${MINT_OVERHEAD} to put your item on chain. Nothing hidden.</div>
      <details class="nf-details"><summary>details ▸</summary><div>
        ${sel ? `<div class="kv"><span>phase</span><span class="mint">${esc(sel.name)} · ${esc(gateLabel(sel))}</span></div>
        <div class="kv"><span>per wallet</span><span>${sel.perWallet ? sel.perWallet + " per wallet" : "no limit"}</span></div>
        <div class="kv"><span>starts / ends</span><span>${esc(windowLabel(sel))}</span></div>` : ""}
        <div class="kv"><span>order</span><span>${c.sequential ? "sequential" : "random"}</span></div>
        ${u ? `<div class="kv"><span>pay with</span><span>${esc(u.symbol)} from your wallet, plus 5% platform fee</span></div>` : ""}
        ${sel && sel.depositLamports ? `<div class="kv"><span>deposit</span><span>${fmtSol(sel.depositLamports)} at reservation, counts toward the price</span></div>` : ""}
        <div class="kv"><span>you</span><span>${addr() ? "connected · " + esc(shortAddr(addr())) : "not connected"}</span></div>
      </div></details>
      <div id="mp_act"></div>`;
  }

  async function paint() {
    if (!el.isConnected) return;
    const c = st.col, u = cur();
    if (st.mint === "done") {
      const r = st.result;
      el.innerHTML = `
        <div style="text-align:center;padding:6px 0 2px"><div data-tty class="nf-minted">Minted.</div><div class="cm" style="margin-top:10px">${esc(r.name || c.name + " #" + r.index)} · owner ${esc(shortAddr(addr()))}</div></div>
        <div>
          <div class="kv"><span>image on chain</span><span class="mint">${esc(shortAddr(r.C))}</span></div>
          <div class="kv"><span>details on chain</span><span class="mint">${esc(shortAddr(r.M))}</span></div>
          <div class="kv"><span>link</span><span>gateway.iqlabs.dev/token-meta/${esc(shortAddr(r.M))}</span></div>
        </div>
        <div class="nf-btnrow lab">
          <a class="btng" href="?view=nft&asset=${esc(r.asset)}">View NFT →</a>
          <a class="btn2" href="${esc(tensorItem(r.asset))}" target="_blank" rel="noopener">Tensor</a>
          <a class="btn2" href="${esc(explorerTx(r.C))}" target="_blank" rel="noopener">Solscan</a>
          <button class="btn2" id="mp_again">Mint another</button>
        </div>`;
      q("#mp_again").onclick = () => { st.mint = "idle"; st.result = null; load(); };
      return;
    }
    if (!st.phases) {
      el.innerHTML = st.loadError
        ? `<div class="cm" style="color:var(--bad)">Could not load the mint phases: ${esc(st.loadError)}</div><button class="btn2" id="mp_reload">Try again</button>`
        : '<div class="ttyspin cm">Loading phases…</div><div class="phskel"></div><div class="phskel"></div>';
      const again = q("#mp_reload");
      if (again) again.onclick = () => { st.loadError = null; paint(); load(); };
      return;
    }
    // A phase has no say once every item is gone.
    if (c.maxSupply && c.minted >= c.maxSupply) for (const p of st.phases) if (p.status !== "ended") p.status = "sold_out";
    el.innerHTML = topHtml();
    fillUsd(el);
    const sel = picked();
    for (const row of el.querySelectorAll(".phrow.can")) row.onclick = () => { st.sel = Number(row.dataset.phase); paint(); };
    const act = q("#mp_act");
    if (st.mint === "check") {
      act.innerHTML = '<div class="ttyspin nf-checking">Checking eligibility…</div><div class="phnote">Looking you up on the wallet list. No extra wallet prompt.</div>';
      return;
    }
    if (st.mint === "approve") {
      act.innerHTML = '<div class="ttyspin nf-approve">Approve in your wallet…</div><div class="cm">One transfer funds the whole mint; whatever is left comes back to you.</div>';
      return;
    }
    if (st.mint === "confirm") {
      act.innerHTML = `<div class="ttybar" id="mp_bar">${bar(st.pct)}</div><div class="ttyspin cm" style="margin-top:6px" id="mp_phase">${esc(st.log[st.log.length - 1] || "working…")}</div>
        <div class="nf-log" id="mp_log">${st.log.map((l) => "<div>&gt; " + esc(l) + "</div>").join("")}</div>
        <div class="cm">Keep this tab open. If it stops, come back and press Resume: every step is checkpointed, nothing is paid twice.</div>`;
      return;
    }
    // idle (or paused with an error). A mint that cannot happen says so before
    // asking for a wallet. An unfinished mint can always be resumed: its own
    // reservation is what uses up a per-wallet limit.
    const { pendingMint } = await import("../../chain/nft.js");
    const resume = !!addr() && (pendingMint(c.slug) || (st.error && sel));
    const price = sel ? priceLabel(sel, u) : "";
    const ownRpc = hasOwnRpc();
    act.innerHTML = `
      ${st.error ? `<div class="cm" style="color:var(--bad)">${esc(st.error)}</div>
        <details class="nf-details" id="mp_rpcbox" style="margin:4px 0 8px"><summary>${ownRpc ? "Use custom RPC (saved) ▸" : "Use custom RPC ▸"}</summary>
          <div class="nf-prpc">
            <input id="mp_rpc" placeholder="https://your-rpc.example" autocomplete="off" spellcheck="false">
            <div class="phed-row"><button type="button" class="btn2" id="mp_rpcsave" style="padding:6px 12px;font-size:16px">Save RPC</button><button type="button" class="btn2" id="mp_rpcreset" style="padding:6px 12px;font-size:16px${ownRpc ? "" : ";display:none"}">Use default</button></div>
            <span class="cm" id="mp_rpcnote">${ownRpc ? "Using your saved RPC. Saved in this browser only." : "Paste your own RPC URL if the public one fails. Saved in this browser only."}</span>
          </div>
        </details>` : ""}
      ${resume ? '<button class="btn nf-mintbtn" id="mp_mint">Resume mint</button>'
        : !addr() ? (st.phases.some((p) => p.status === "live") ? '<div class="nf-connectmint" id="mp_connect">Connect wallet to mint</div>' : `<div class="btn2 nf-cannot">${esc(cannot())}</div>`)
        : !sel ? `<div class="btn2 nf-cannot">${esc(cannot())}</div>`
        : st.short ? `<div class="btn2 nf-cannot">Mint · ${esc(price)}</div><div class="cm" style="color:var(--cta)">Not enough ${esc(u.symbol)} in your wallet.</div><div class="cm nf-disclose" style="border:0;padding:0">You need ${esc(amountOf(st.short.need, c))}. You have ${esc(amountOf(st.short.have, c))}.</div><div class="btn nf-mintbtn" id="mp_swap">Get ${esc(u.symbol)} with SOL</div>`
        : `<button class="btn nf-mintbtn" id="mp_mint">Mint · ${esc(gateLabel(sel))} · ${esc(price)}</button>`}
      ${resume && !st.error ? '<div class="cm" style="color:#8dffa0">An unfinished mint was found; only the missing steps are redone.</div>' : ""}
      <div class="cm">${u && sel ? `<div class="nf-need" id="mp_need">Need ${esc(u.symbol)}? Get it with SOL →</div>` : ""}<div>One signature. You pay${u ? " in " + esc(u.symbol) : ""}, you own it.</div><div>The NFT points at its image and details stored on chain.</div></div>
      ${u ? '<div class="cm nf-disclose">Not issued or custodied by inscribe.codes. Eligibility follows the issuer\'s terms.</div>' : ""}`;
    const connect = q("#mp_connect");
    if (connect) connect.onclick = () => document.querySelector("#nav_wallet .navconnect")?.click();
    const mintBtn = q("#mp_mint");
    if (mintBtn) mintBtn.onclick = run;
    const rpcSave = q("#mp_rpcsave"), rpcReset = q("#mp_rpcreset");
    if (rpcSave) rpcSave.onclick = () => {
      const url = q("#mp_rpc").value.trim(), note = q("#mp_rpcnote");
      if (!/^https?:\/\//i.test(url)) { note.textContent = "Enter a full https:// RPC URL."; return; }
      setRpc(url);
      q("#mp_rpcbox summary").textContent = "Use custom RPC (saved) ▸";
      note.textContent = "Custom RPC saved. Press Resume mint to retry.";
      if (rpcReset) rpcReset.style.display = "";
    };
    if (rpcReset) rpcReset.onclick = () => {
      setRpc(null);
      q("#mp_rpc").value = "";
      q("#mp_rpcbox summary").textContent = "Use custom RPC ▸";
      q("#mp_rpcnote").textContent = "Back on the default RPC pool.";
      rpcReset.style.display = "none";
    };
    for (const id of ["#mp_need", "#mp_swap"]) { const n = q(id); if (n) n.onclick = getToken; }
  }

  // The swap window, prefilled with what one mint still needs: the price plus
  // the 5% platform fee, less what the wallet already holds. A completed swap
  // clears the shortfall so the mint button is back.
  async function getToken() {
    const u = cur(), price = (picked() || st.col).priceLamports, due = price + Math.floor(price * 0.05);
    const wallet = session.wallet;
    try {
      const [{ buyerBalance }, { openSwap }] = await Promise.all([
        import("../../chain/trade.js"), import("./swap.js"),
      ]);
      const need = st.short?.need ?? due;
      const have = wallet ? await buyerBalance(rpcConnect(), wallet.publicKey, u.mint) : 0;
      if (!el.isConnected || session.wallet !== wallet) return;
      openSwap({
        cur: u, want: Math.max(0, need - have), purpose: "mint",
        onClose: (got) => { if (got) { st.short = null; st.error = null; } paint(); },
      });
    } catch (e) {
      st.error = String((e && e.message) || e);
      paint();
    }
  }

  async function run() {
    if (st.busy) return;
    // A fresh mint goes to the picked phase; a resumed one stays in its own.
    const phase = picked();
    Object.assign(st, { busy: true, error: null, log: [], pct: 0, mint: phase && phase.gate === "merkle" && !phase.hasPass ? "check" : "approve" });
    paint();
    const live = () => {
      const b = q("#mp_bar"), ph = q("#mp_phase"), lg = q("#mp_log");
      if (b) b.textContent = bar(st.pct);
      if (ph) ph.textContent = st.log[st.log.length - 1] || "";
      if (lg) lg.innerHTML = st.log.map((l) => "<div>&gt; " + esc(l) + "</div>").join("");
    };
    try {
      const burner = await ensureBurner();
      const { mint } = await import("../../chain/nft.js");
      st.result = await steady(mint)({
        connection: rpcConnect(), wallet: session.wallet, burner, slug: st.col.slug, collection: st.col, phaseId: phase ? phase.id : undefined,
        onStage: (s, x) => {
          if (s === "funding") { st.mint = "approve"; paint(); return; }
          if (st.mint !== "confirm") { st.mint = "confirm"; paint(); }
          if (STAGE_PCT[s]) st.pct = Math.max(st.pct, STAGE_PCT[s]);
          if (STAGE_LINE[s]) { st.log.push(STAGE_LINE[s](x)); live(); }
        },
        onProgress: (p) => { st.pct = Math.max(st.pct, 25 + Math.round(p * 0.55)); live(); },
      });
      st.mint = "done";
      paint();
      nft.collection(st.col.slug).then((c) => { st.col = c; if (onMinted) onMinted(c); }).catch(() => {});
    } catch (e) {
      st.mint = "idle";
      // Holding too little of the token is not an error to read: go straight
      // to the swap, and keep the shortfall on the panel behind it.
      if (e && e.shortToken) { st.short = e.shortToken; st.busy = false; paint(); return getToken(); }
      st.error = String((e && e.message) || e) + " · Resume picks up where it stopped.";
      st.busy = false;
      return load();
    }
    st.busy = false;
  }

  paint();
  load();
  // The page calls repaint when the wallet changes: eligibility is per wallet.
  return { repaint: load };
}
