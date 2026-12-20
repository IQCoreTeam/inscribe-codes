// The mint panel (design/NFT Launchpad Flow v6 + Mint Phases #29): price,
// phase schedule + per-wallet eligibility, progress, details and the mint
// action for one collection. Runs inline: approve -> confirming (tty bar + log)
// -> Minted, which replaces the whole panel until "Mint another".
import { esc, fmtSol, shortAddr } from "../../ui/fmt.js";
import * as nft from "../../services/nft-backend.js";
import { tensorItem } from "../../services/markets.js";
import { connect as rpcConnect, explorerTx } from "../../chain/rpc.js";
import { buildMerkleTree, parseWalletList, isSolanaPubkey } from "../../chain/merkle.js";
import { statusOf, chainOf, priceOf, amountOf, tcls, segsHtml, usdSlot, fillUsd } from "./launchpad.js";
import { session, addr, connectWallet, ensureBurner } from "./session.js";

const MINT_OVERHEAD = "~0.0135 SOL"; // image + metadata inscription + asset rent, measured on mainnet
const BAR_W = 28;
const bar = (p) => { const n = Math.max(0, Math.min(BAR_W, Math.round((BAR_W * p) / 100))); return "[" + "█".repeat(n) + "░".repeat(BAR_W - n) + "] " + Math.round(p) + "%"; };
const when = (unix) => (unix ? new Date(unix * 1000).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "");
const CANNOT = { Upcoming: "Not started yet", "Sold out": "Sold out · buy one in Market", Ended: "Mint ended" };
const STAGE_PCT = { funding: 5, pass: 12, deposit: 15, reserve: 20, image: 25, metadata: 80, register: 90, confirming: 95 };
const STAGE_LINE = {
  pass: () => "claiming on-chain mint pass",
  deposit: () => "deposit paid",
  reserve: () => "reserving your item",
  image: (x) => "item " + (x && x.index != null ? "#" + x.index : "") + ": inscribing the image",
  metadata: () => "inscribing the details",
  register: () => "registering the NFT (co-sign)",
  confirming: () => "waiting for confirmation",
};
const GATE_LABEL = { open: "PUBLIC", merkle: "ALLOWLIST", token: "TOKEN GATE", nft: "NFT GATE" };
const STATUS_LABEL = { live: "LIVE", upcoming: "UPCOMING", ended: "ENDED", sold_out: "SOLD OUT" };

function phasePriceParts(col, priceLamports) {
  const ch = chainOf(col), cur = nft.curOf(col);
  if (!priceLamports) return ["FREE", ""];
  if (cur) return [amountOf(priceLamports, col).split(" ")[0], cur.symbol];
  return [String(+(priceLamports / 1e9).toFixed(4)), ch.unit];
}

function eligibilityPill(p, wallet) {
  if (p.status === "upcoming") return { text: "UPCOMING", cls: "amber" };
  if (p.status === "ended") return { text: "ENDED", cls: "dim" };
  if (p.status === "sold_out") return { text: "SOLD OUT", cls: "dim" };
  if (!wallet) return p.gate === "open" ? { text: "OPEN", cls: "mint" } : { text: "CONNECT WALLET", cls: "amber" };
  if (p.eligible === true) {
    if (p.needsPass && p.hasPass) return { text: "PASS READY ✓", cls: "mint" };
    return { text: "ELIGIBLE ✓", cls: "mint" };
  }
  const r = String(p.reason || "").toLowerCase();
  if (r.includes("limit")) return { text: "LIMIT REACHED", cls: "bad" };
  if (p.gate === "merkle") return { text: "NOT ON LIST", cls: "bad" };
  if (p.gate === "token") return { text: "NEED TOKEN", cls: "bad" };
  if (p.gate === "nft") return { text: "NEED NFT", cls: "bad" };
  return { text: "INELIGIBLE", cls: "bad" };
}

function gateSummary(p) {
  if (p.gate === "merkle") return "Merkle allowlist on chain";
  if (p.gate === "token" && p.gateInfo) return `Hold ≥ ${p.gateInfo.minAmount} raw of ${shortAddr(p.gateInfo.mint)}`;
  if (p.gate === "nft" && p.gateInfo) return `Hold NFT in ${shortAddr(p.gateInfo.collection)}`;
  return "Open to any wallet";
}

// onMinted(collection) fires with the refreshed collection after a mint lands.
// Returns { repaint } for the page to call when the wallet changes.
export function mountMintPanel(el, col, { onMinted } = {}) {
  const st = {
    col,
    mint: "idle",
    pct: 0,
    log: [],
    result: null,
    error: null,
    short: null,
    busy: false,
    phases: null,
    selectedPhaseId: null,
    phaseWallet: null,
    phaseReq: 0,
    manageOpen: false,
    manageBusy: false,
    manageError: null,
    manageDraft: { gate: "merkle", price: "0", maxMints: "", perWallet: "1", startAt: "", endAt: "", walletText: "", rootPreview: "", mint: "", minAmount: "1", collection: "" },
  };
  const q = (sel) => el.querySelector(sel);

  function selectedPhase() {
    if (!Array.isArray(st.phases) || !st.phases.length) return null;
    if (st.selectedPhaseId !== null) {
      const hit = st.phases.find((p) => p.id === st.selectedPhaseId);
      if (hit) return hit;
    }
    return st.phases.find((p) => p.open) || st.phases.find((p) => p.status === "live") || st.phases[0];
  }

  async function refreshPhases() {
    if (!st.col || !st.col.maxSupply) return;
    const req = ++st.phaseReq;
    const wallet = addr() || null;
    st.phaseWallet = wallet;
    try {
      const res = await nft.phase(st.col.slug, wallet);
      if (!el.isConnected || req !== st.phaseReq) return;
      if (res.status === 200 && res.json && Array.isArray(res.json.phases)) {
        st.phases = res.json.phases;
        if (st.selectedPhaseId === null || !st.phases.some((p) => p.id === st.selectedPhaseId)) {
          st.selectedPhaseId = res.json.phaseId ?? (st.phases[0] ? st.phases[0].id : null);
        }
        paint(true);
      }
    } catch {}
  }

  function phasesHtml() {
    if (!Array.isArray(st.phases) || !st.phases.length) return "";
    const hasInteresting = st.phases.length > 1 || st.phases[0].gate !== "open" || st.phases[0].perWallet > 0 || st.phases[0].maxMints > 0 || st.phases[0].startAt > 0 || st.phases[0].endAt > 0;
    const isCreator = addr() && st.col.creator === addr() && st.col.maxSupply > 0;
    if (!hasInteresting && !isCreator) return "";
    const curSel = selectedPhase();
    const wallet = addr();
    return `
      <div class="nf-phases">
        <div class="nf-phhead">
          <span class="lab">Mint phases (${st.phases.length})</span>
          ${isCreator ? `<button class="btn2 nf-phbtn" id="mp_manage">${st.manageOpen ? "Close manage" : "Manage phases"}</button>` : ""}
        </div>
        ${st.phases.map((p) => {
          const on = curSel && curSel.id === p.id;
          const badge = eligibilityPill(p, wallet);
          const [pNum, pUnit] = phasePriceParts(st.col, p.priceLamports);
          const quota = p.perWallet ? `${wallet ? p.walletMints + "/" : ""}${p.perWallet}/wallet` : "no wallet cap";
          const cap = p.maxMints ? `${p.minted}/${p.maxMints}` : `${p.minted} minted`;
          const windowTxt = p.startAt || p.endAt ? `${when(p.startAt) || "now"} → ${when(p.endAt) || "open"}` : "";
          return `
            <button type="button" class="nf-phrow ${on ? "on" : ""}" data-pid="${p.id}">
              <div class="nf-phrow-top">
                <span class="nf-phgate">${esc(GATE_LABEL[p.gate] || p.gate.toUpperCase())} <span class="cm">#${p.id}</span></span>
                <span class="nf-phbadge ${badge.cls}">${esc(badge.text)}</span>
              </div>
              <div class="nf-phrow-mid">
                <span>${esc(pNum)}${pUnit ? " " + esc(pUnit) : ""}</span>
                <span class="cm">${esc(cap)} · ${esc(quota)}</span>
              </div>
              <div class="nf-phrow-sub cm">${esc(gateSummary(p))}${windowTxt ? " · " + esc(windowTxt) : ""}</div>
            </button>`;
        }).join("")}
        ${st.manageOpen && isCreator ? manageHtml() : ""}
      </div>`;
  }

  function manageHtml() {
    const d = st.manageDraft;
    const cur = nft.curOf(st.col);
    const parsedWl = d.gate === "merkle" ? parseWalletList(d.walletText) : null;
    const unit = cur ? cur.symbol : "SOL";
    return `
      <div class="nf-phmanage">
        <div class="fl">Add new phase (on chain)</div>
        <div class="nf-phgrid">
          <div><div class="fl">Gate</div>
            <select class="csel" id="mp_mg_gate">
              <option value="merkle" ${d.gate === "merkle" ? "selected" : ""}>Allowlist (Merkle)</option>
              <option value="token" ${d.gate === "token" ? "selected" : ""}>Token gate</option>
              <option value="nft" ${d.gate === "nft" ? "selected" : ""}>NFT gate</option>
              <option value="open" ${d.gate === "open" ? "selected" : ""}>Public (Open)</option>
            </select>
          </div>
          <div><div class="fl">Price (${esc(unit)})</div><input class="inp" id="mp_mg_price" value="${esc(d.price)}"></div>
          <div><div class="fl">Max supply (0 = all)</div><input class="inp" id="mp_mg_max" placeholder="0" value="${esc(d.maxMints)}"></div>
          <div><div class="fl">Per wallet (0 = ∞)</div><input class="inp" id="mp_mg_pw" placeholder="1" value="${esc(d.perWallet)}"></div>
          <div><div class="fl">Starts (optional)</div><input class="inp" type="datetime-local" id="mp_mg_start" value="${esc(d.startAt)}"></div>
          <div><div class="fl">Ends (optional)</div><input class="inp" type="datetime-local" id="mp_mg_end" value="${esc(d.endAt)}"></div>
        </div>
        ${d.gate === "merkle" ? `
          <div style="margin-top:8px">
            <div class="fl">Wallet addresses (one per line or comma-separated)</div>
            <textarea class="inp" id="mp_mg_wallets" rows="3" placeholder="Paste Solana wallet addresses…">${esc(d.walletText)}</textarea>
            <div class="cm" id="mp_mg_wstats" style="margin-top:4px">${parsedWl.wallets.length} valid wallet${parsedWl.wallets.length === 1 ? "" : "s"}${parsedWl.invalid.length ? ` · <span style="color:var(--bad)">${parsedWl.invalid.length} invalid</span>` : ""}${d.rootPreview ? ` · root <code>${esc(d.rootPreview.slice(0, 14))}…</code>` : ""}</div>
          </div>` : ""}
        ${d.gate === "token" ? `
          <div class="nf-phgrid" style="margin-top:8px">
            <div><div class="fl">Token mint (SPL / Token-2022)</div><input class="inp" id="mp_mg_mint" placeholder="Mint pubkey" value="${esc(d.mint)}"></div>
            <div><div class="fl">Min raw amount</div><input class="inp" id="mp_mg_min" placeholder="1000000" value="${esc(d.minAmount)}"></div>
          </div>` : ""}
        ${d.gate === "nft" ? `
          <div style="margin-top:8px">
            <div class="fl">Gate NFT collection address (Core or Token Metadata)</div>
            <input class="inp" id="mp_mg_col" placeholder="Collection pubkey" value="${esc(d.collection)}">
          </div>` : ""}
        ${st.manageError ? `<div class="cm" style="color:var(--bad);margin-top:6px">${esc(st.manageError)}</div>` : ""}
        <div class="nf-btnrow" style="margin-top:10px">
          <button type="button" class="btn" id="mp_mg_add" ${st.manageBusy ? "disabled" : ""}>${st.manageBusy ? "Saving on chain…" : "+ Add phase on chain"}</button>
          ${st.phases && st.phases.length > 1 && selectedPhase() ? `<button type="button" class="btn2" id="mp_mg_rm" ${st.manageBusy ? "disabled" : ""}>Remove #${selectedPhase().id}</button>` : ""}
        </div>
      </div>`;
  }

  function topHtml() {
    const c = st.col, cur = nft.curOf(c), sel = selectedPhase();
    const effectivePrice = sel ? sel.priceLamports : c.priceLamports;
    const effectiveDeposit = sel ? sel.depositLamports : c.depositLamports;
    const [num, unit] = phasePriceParts(c, effectivePrice);
    const status = sel ? (STATUS_LABEL[sel.status] || statusOf(c)) : statusOf(c);
    const gateTxt = sel ? (GATE_LABEL[sel.gate] || "PUBLIC") : (c.allowlistOnly ? "ALLOWLIST" : "PUBLIC");
    const perWallet = sel ? sel.perWallet : c.maxPerWallet;
    const startAt = sel ? sel.startAt : c.startAt;
    const endAt = sel ? sel.endAt : c.endAt;
    return `
      <div class="lab" style="letter-spacing:.2em;opacity:.7">Mint</div>
      <div class="nf-pricebox">
        <div class="nf-price"><span class="c tl"></span><span class="c tr"></span><span class="c bl"></span><span class="c br"></span>
          <span class="nf-pricenum ${tcls(c)}">${esc(num)}</span>${unit ? `<span class="nf-priceunit ${tcls(c)}">${esc(unit)}</span>` : ""}</div>
        ${effectivePrice ? `<div class="cm" style="margin-top:10px">${usdSlot(effectivePrice, c)}</div>` : ""}
        ${cur ? `<div class="cm">${esc(cur.symbol)}${cur.issuer ? " · issued by " + esc(cur.issuer) : ""}</div>` : ""}
        <div class="cm">+ ${MINT_OVERHEAD} to put your item on chain. Nothing hidden.</div>
      </div>
      <div>
        <div class="cc-segs" style="height:14px;margin:0">${segsHtml(c.minted, c.maxSupply)}</div>
        <div class="nf-mintedline"><span style="color:var(--acc)">${c.minted.toLocaleString("en-US")} / ${c.maxSupply.toLocaleString("en-US")}</span><span>Minted</span></div>
      </div>
      ${phasesHtml()}
      <details class="nf-details"><summary>details ▸</summary><div>
        <div class="kv"><span>phase</span><span class="${status === "LIVE" ? "mint" : status === "UPCOMING" || status === "Upcoming" ? "amber" : ""}">${esc(gateTxt)} · ${esc(status)}</span></div>
        <div class="kv"><span>per wallet</span><span>${perWallet ? perWallet + " per wallet" : "no limit"}</span></div>
        <div class="kv"><span>starts / ends</span><span>${when(startAt) || "open"} → ${when(endAt) || "open"}</span></div>
        <div class="kv"><span>order</span><span>${c.sequential ? "sequential" : "random"}</span></div>
        ${cur ? `<div class="kv"><span>pay with</span><span>${esc(cur.symbol)} from your wallet, plus 5% platform fee</span></div>` : ""}
        ${effectiveDeposit ? `<div class="kv"><span>deposit</span><span>${fmtSol(effectiveDeposit)} at reservation, counts toward the price</span></div>` : ""}
        <div class="kv"><span>you</span><span>${addr() ? "connected · " + esc(shortAddr(addr())) : "not connected"}</span></div>
      </div></details>
      <div id="mp_act"></div>`;
  }

  async function paint(skipPhaseFetch = false) {
    if (!el.isConnected) return;
    if (!skipPhaseFetch && (st.phases === null || st.phaseWallet !== (addr() || null))) {
      void refreshPhases();
    }
    const c = st.col, cur = nft.curOf(c), sel = selectedPhase();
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
      q("#mp_again").onclick = () => { st.mint = "idle"; st.result = null; refreshPhases(); paint(true); };
      return;
    }
    el.innerHTML = topHtml();
    fillUsd(el);
    wirePhases();
    const act = q("#mp_act");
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

    const effectivePrice = sel ? sel.priceLamports : c.priceLamports;
    const priceLabel = effectivePrice ? amountOf(effectivePrice, c) : "FREE";
    let cannot = CANNOT[statusOf(c)];
    if (!cannot && sel && !sel.open) {
      if (sel.status === "upcoming") cannot = "Phase has not started yet";
      else if (sel.status === "ended") cannot = "Phase has ended";
      else if (sel.status === "sold_out") cannot = "Phase sold out";
      else if (addr() && sel.eligible === false) cannot = sel.reason || "Wallet not eligible for this phase";
    }
    const { pendingMint } = await import("../../chain/nft.js");
    const resume = pendingMint(c.slug);
    const passHint = sel && sel.needsPass && !sel.hasPass && addr() && sel.eligible ? " · includes pass claim" : "";
    act.innerHTML = `
      ${st.error ? `<div class="cm" style="color:var(--bad)">${esc(st.error)}</div>` : ""}
      ${!addr() && (!sel || sel.status === "live") ? '<div class="nf-connectmint" id="mp_connect">Connect wallet to mint</div>'
        : cannot ? `<div class="btn2 nf-cannot">${esc(cannot)}</div>`
        : st.short ? `<div class="btn2 nf-cannot">Mint one · ${esc(priceLabel)}</div><div class="cm" style="color:var(--cta)">Not enough ${esc(cur.symbol)} in your wallet.</div><div class="cm nf-disclose" style="border:0;padding:0">You need ${esc(amountOf(st.short.need, c))}. You have ${esc(amountOf(st.short.have, c))}.</div><div class="btn nf-mintbtn" id="mp_swap">Get ${esc(cur.symbol)} with SOL</div>`
        : `<button class="btn nf-mintbtn" id="mp_mint">${resume || st.error ? "Resume mint" : "Mint one · " + esc(priceLabel)}</button>`}
      ${resume && !st.error ? '<div class="cm" style="color:#8dffa0">An unfinished mint was found; only the missing steps are redone.</div>' : ""}
      <div class="cm">${cur && !cannot ? `<div class="nf-need" id="mp_need">Need ${esc(cur.symbol)}? Get it with SOL →</div>` : ""}<div>One signature${esc(passHint)}. You pay${cur ? " in " + esc(cur.symbol) : ""}, you own it.</div><div>The NFT points at its image and details stored on chain.</div></div>
      ${cur ? '<div class="cm nf-disclose">Not issued or custodied by inscribe.codes. Eligibility follows the issuer\'s terms.</div>' : ""}`;
    const connect = q("#mp_connect");
    if (connect) connect.onclick = () => document.querySelector("#nav_wallet .navconnect")?.click();
    const mintBtn = q("#mp_mint");
    if (mintBtn) mintBtn.onclick = run;
    for (const id of ["#mp_need", "#mp_swap"]) { const n = q(id); if (n) n.onclick = getToken; }
  }

  function wirePhases() {
    for (const row of el.querySelectorAll(".nf-phrow")) {
      row.onclick = () => {
        st.selectedPhaseId = Number(row.dataset.pid);
        st.error = null;
        paint(true);
      };
    }
    const mgBtn = q("#mp_manage");
    if (mgBtn) mgBtn.onclick = () => { st.manageOpen = !st.manageOpen; st.manageError = null; paint(true); };
    const d = st.manageDraft;
    const on = (sel, fn) => { const n = q(sel); if (n) fn(n); };
    on("#mp_mg_gate", (n) => { n.onchange = () => { d.gate = n.value; st.manageError = null; paint(true); }; });
    on("#mp_mg_price", (n) => { n.oninput = () => { d.price = n.value; }; });
    on("#mp_mg_max", (n) => { n.oninput = () => { d.maxMints = n.value; }; });
    on("#mp_mg_pw", (n) => { n.oninput = () => { d.perWallet = n.value; }; });
    on("#mp_mg_start", (n) => { n.oninput = () => { d.startAt = n.value; }; });
    on("#mp_mg_end", (n) => { n.oninput = () => { d.endAt = n.value; }; });
    on("#mp_mg_wallets", (n) => {
      const renderStats = (parsed, rootHex) => {
        const box = q("#mp_mg_wstats");
        if (!box) return;
        box.innerHTML = `${parsed.wallets.length} valid wallet${parsed.wallets.length === 1 ? "" : "s"}${parsed.invalid.length ? ` · <span style="color:var(--bad)">${parsed.invalid.length} invalid (${esc(parsed.invalid[0])})</span>` : ""}${rootHex ? ` · root <code>${esc(rootHex.slice(0, 14))}…</code>` : ""}`;
      };
      n.oninput = () => {
        d.walletText = n.value;
        const parsed = parseWalletList(n.value);
        if (!parsed.wallets.length) { d.rootPreview = ""; renderStats(parsed, ""); return; }
        renderStats(parsed, d.rootPreview);
        buildMerkleTree(parsed.wallets).then(({ rootHex }) => {
          if (d.walletText === n.value) { d.rootPreview = rootHex; renderStats(parsed, rootHex); }
        }).catch(() => {});
      };
    });
    on("#mp_mg_mint", (n) => { n.oninput = () => { d.mint = n.value.trim(); }; });
    on("#mp_mg_min", (n) => { n.oninput = () => { d.minAmount = n.value.trim(); }; });
    on("#mp_mg_col", (n) => { n.oninput = () => { d.collection = n.value.trim(); }; });
    on("#mp_mg_add", (n) => { n.onclick = saveNewPhase; });
    on("#mp_mg_rm", (n) => { n.onclick = removeSelectedPhase; });
  }

  async function saveNewPhase() {
    if (st.manageBusy) return;
    const d = st.manageDraft;
    const cur = nft.curOf(st.col);
    const decimals = cur ? cur.decimals : 9;
    const toUnix = (v) => (v ? Math.floor(new Date(v).getTime() / 1000) : 0);
    const cfg = {
      gate: d.gate,
      price: Math.round(parseFloat(d.price || "0") * 10 ** decimals) || 0,
      maxMints: parseInt(d.maxMints || "0", 10) || 0,
      perWallet: parseInt(d.perWallet || "0", 10) || 0,
      startAt: toUnix(d.startAt),
      endAt: toUnix(d.endAt),
    };
    if (d.gate === "token") {
      if (!isSolanaPubkey(d.mint)) { st.manageError = "enter a valid Solana token mint address"; return paint(true); }
      if (!/^\d+$/.test(String(d.minAmount || "")) || BigInt(d.minAmount) <= 0n) { st.manageError = "minimum token amount must be a positive integer"; return paint(true); }
      cfg.mint = d.mint;
      cfg.minAmount = String(d.minAmount);
    } else if (d.gate === "nft") {
      if (!isSolanaPubkey(d.collection)) { st.manageError = "enter a valid Solana collection address"; return paint(true); }
      cfg.collection = d.collection;
    }
    st.manageBusy = true; st.manageError = null; paint(true);
    try {
      const connection = rpcConnect();
      const { inscribeAllowlist, submitAdminPhases } = await import("../../chain/nft-deploy.js");
      if (d.gate === "merkle") {
        const burner = await ensureBurner();
        const { root, listSig } = await inscribeAllowlist(connection, burner, d.walletText, `allowlist-${st.col.slug}.txt`);
        cfg.root = root;
        cfg.listSig = listSig;
      }
      await submitAdminPhases({
        connection,
        wallet: session.wallet,
        collection: st.col.collection,
        ops: [{ op: "add", config: cfg }],
      });
      d.walletText = "";
      d.rootPreview = "";
      st.manageOpen = false;
      await refreshPhases();
    } catch (e) {
      st.manageError = String((e && e.message) || e);
    }
    st.manageBusy = false;
    paint(true);
  }

  async function removeSelectedPhase() {
    const sel = selectedPhase();
    if (!sel || st.manageBusy) return;
    st.manageBusy = true; st.manageError = null; paint(true);
    try {
      const { submitAdminPhases } = await import("../../chain/nft-deploy.js");
      await submitAdminPhases({
        connection: rpcConnect(),
        wallet: session.wallet,
        collection: st.col.collection,
        ops: [{ op: "remove", id: sel.id }],
      });
      st.selectedPhaseId = null;
      await refreshPhases();
    } catch (e) {
      st.manageError = String((e && e.message) || e);
    }
    st.manageBusy = false;
    paint(true);
  }

  // The swap window, prefilled with what one mint still needs: the price plus
  // the 5% platform fee, less what the wallet already holds. A completed swap
  // clears the shortfall so the mint button is back.
  async function getToken() {
    const sel = selectedPhase();
    const effectivePrice = sel ? sel.priceLamports : st.col.priceLamports;
    const cur = nft.curOf(st.col), due = effectivePrice + Math.floor(effectivePrice * 0.05);
    const wallet = session.wallet;
    try {
      const [{ buyerBalance }, { openSwap }] = await Promise.all([
        import("../../chain/trade.js"), import("./swap.js"),
      ]);
      const need = st.short?.need ?? due;
      const have = wallet ? await buyerBalance(rpcConnect(), wallet.publicKey, cur.mint) : 0;
      if (!el.isConnected || session.wallet !== wallet) return;
      openSwap({
        cur, want: Math.max(0, need - have), purpose: "mint",
        onClose: (got) => { if (got) { st.short = null; st.error = null; } paint(true); },
      });
    } catch (e) {
      st.error = String((e && e.message) || e);
      paint(true);
    }
  }

  async function run() {
    if (st.busy) return;
    const sel = selectedPhase();
    Object.assign(st, { busy: true, error: null, log: [], pct: 0, mint: "approve" });
    paint(true);
    const live = () => {
      const b = q("#mp_bar"), ph = q("#mp_phase"), lg = q("#mp_log");
      if (b) b.textContent = bar(st.pct);
      if (ph) ph.textContent = st.log[st.log.length - 1] || "";
      if (lg) lg.innerHTML = st.log.map((l) => "<div>&gt; " + esc(l) + "</div>").join("");
    };
    try {
      const burner = await ensureBurner();
      const { mint } = await import("../../chain/nft.js");
      st.result = await mint({
        connection: rpcConnect(),
        wallet: session.wallet,
        burner,
        slug: st.col.slug,
        collection: st.col,
        phaseId: sel ? sel.id : undefined,
        onStage: (s, x) => {
          if (s === "funding") { st.mint = "approve"; paint(true); return; }
          if (st.mint !== "confirm") { st.mint = "confirm"; paint(true); }
          if (STAGE_PCT[s]) st.pct = Math.max(st.pct, STAGE_PCT[s]);
          if (STAGE_LINE[s]) { st.log.push(STAGE_LINE[s](x)); live(); }
        },
        onProgress: (p) => { st.pct = Math.max(st.pct, 25 + Math.round(p * 0.55)); live(); },
      });
      st.mint = "done";
      paint(true);
      nft.collection(st.col.slug).then((c) => { st.col = c; if (onMinted) onMinted(c); }).catch(() => {});
      void refreshPhases();
    } catch (e) {
      st.mint = "idle";
      if (e && e.shortToken) { st.short = e.shortToken; st.busy = false; paint(true); return getToken(); }
      st.error = String((e && e.message) || e) + " · Resume picks up where it stopped.";
      paint(true);
    }
    st.busy = false;
  }

  paint();
  return { repaint: () => { refreshPhases(); paint(true); } };
}
