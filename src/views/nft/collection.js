// Collection page (design/NFT Launchpad Flow v5): header + item grid on the
// left, the mint panel on the right. Unminted items are SEALED (no art before
// mint; a sealed cell's rarity would leak the next sequential item). The mint
// panel is its own module (mintpanel.js), shared with the market. The creator
// also gets Manage phases (design/Phases C Manage): every change is on chain.
import { esc, shortAddr } from "../../ui/fmt.js";
import * as nft from "../../services/nft-backend.js";
import { imgUrl } from "../../services/gateway.js";
import { tensorCollection } from "../../services/markets.js";
import { skeleton } from "../../ui/skeleton.js";
import { frame, statusOf, coverOf, unitChip } from "./launchpad.js";
import { mountMintPanel } from "./mintpanel.js";
import { session, addr, ensureBurner, paintWalletPill } from "./session.js";
import { mountPhases, describeGates, MAX_PHASES } from "./phases.js";
import { connect as rpcConnect } from "../../chain/rpc.js";

const PAGE = 500;
const TIER_LABEL = { legendary: "Legendary", epic: "EPIC", rare: "RARE", common: "Common" };
const st = { col: null, items: [], total: 0, hasRarity: false, filter: "all" };

export async function render(root, slug) {
  const body = frame(root, `<div class="win nf-win nf-colwin"><div class="wh"><span>Collection · ${esc(slug)}</span><a class="wh-right wh-x" href="?view=nft" data-back>← back</a></div><div class="nf-note">loading...</div></div>`, { label: "Back", href: "?view=nft" });
  paintWalletPill(root.querySelector("#nav_wallet"));
  let col;
  try { col = await nft.collection(slug); }
  catch (e) { body.querySelector(".nf-note").textContent = 'could not load "' + slug + '": ' + e.message; return; }
  Object.assign(st, { col, items: [], total: 0, hasRarity: false, filter: "all" });

  const status = statusOf(col);
  const logo = col.logo || (col.coverSig ? imgUrl(col.coverSig) : "");
  body.innerHTML = `
<div class="win nf-win nf-colwin">
  <div class="wh"><span>Collection · ${esc(col.slug)}</span><a class="wh-right wh-x" href="?view=nft" data-back>← back</a></div>
  ${col.banner ? `<img class="nf-colbanner" src="${esc(col.banner)}" alt="">` : ""}
  <div class="nf-colpage">
    <div class="nf-colleft">
      <div class="nf-colhead">
        ${logo ? `<div class="nf-collogo"><img src="${esc(logo)}" alt=""></div>` : ""}
        <div class="nf-colinfo">
          <div class="nf-coltitle"><div class="nf-colname">${esc(col.name)}</div><span class="chip ${status === "LIVE" ? "live" : status === "Upcoming" ? "soon" : "out"}">${status}</span>${unitChip(col)}</div>
          <div class="cm" style="margin-top:6px">by ${esc(shortAddr(col.creator))} · ${col.maxSupply.toLocaleString("en-US")} items${col.symbol ? " · $" + esc(col.symbol) : ""}</div>
          <p class="nf-coldesc clamp" id="nc_desc">${esc(col.description || "")}</p>
          <button type="button" class="nf-descmore" id="nc_descmore" hidden>see more</button>
          <div class="nf-collinks lab">
            <a class="btn2" href="https://solscan.io/account/${esc(col.collection)}" target="_blank" rel="noopener">Collection on chain</a>
            <a class="btn2" href="?view=nft&market=${esc(col.slug)}">Market</a>
            ${(col.chain || "solana") === "solana" ? `<a class="btn2" href="${esc(tensorCollection(col.collection))}" target="_blank" rel="noopener">Tensor</a>` : ""}
            <button class="btn" id="nc_manage" hidden>Manage phases</button>
          </div>
        </div>
      </div>
      <div class="nf-itemsbar">
        <div class="lab" style="opacity:.7" id="nc_order">// ITEMS · ${col.sequential ? "sequential" : "random, committed shuffle"}</div>
        <div class="nf-tabs lab"><div class="tab on" data-f="all">All</div><div class="tab" data-f="avail">Available</div><div class="tab" data-f="minted">Minted</div></div>
      </div>
      <div class="nf-legend" id="nc_legend"><span style="opacity:.4;margin-left:auto">? = not minted yet</span></div>
      <div class="nf-itemscroll"><div class="nf-itemgrid" id="nc_grid">${skeleton(18, "cell")}</div><div class="nf-note" id="nc_gridnote"></div></div>
      <p class="cm" style="margin:14px 0 0">Bright = minted, with its owner. ? = still available.</p>
    </div>
    <div class="nf-colright" id="nc_panel"></div>
  </div>
</div>
<div id="nc_modal"></div>`;

  const desc = body.querySelector("#nc_desc"), dmore = body.querySelector("#nc_descmore");
  if (desc.scrollHeight > desc.clientHeight + 2) {
    dmore.hidden = false;
    dmore.onclick = () => { dmore.textContent = desc.classList.toggle("clamp") ? "see more" : "see less"; };
  }

  for (const t of body.querySelectorAll(".nf-tabs .tab")) t.onclick = () => {
    st.filter = t.dataset.f;
    for (const x of body.querySelectorAll(".nf-tabs .tab")) x.classList.toggle("on", x === t);
    paintGrid(root);
  };
  // The grid cell lights up and the counts move once a mint lands.
  const panel = mountMintPanel(body.querySelector("#nc_panel"), col, { onMinted: (c) => { st.col = c; st.items = []; loadItems(root); } });
  // Only the wallet that owns the collection sees Manage phases.
  const manage = body.querySelector("#nc_manage");
  const onWallet = () => { manage.hidden = addr() !== col.creator; panel.repaint(); };
  manage.onclick = () => openManage(body.querySelector("#nc_modal"), panel);
  paintWalletPill(root.querySelector("#nav_wallet"), onWallet);
  manage.hidden = addr() !== col.creator;
  loadItems(root);
}

async function openManage(modal, panel) {
  const col = st.col;
  modal.innerHTML = `
<div class="nf-overlay" id="nc_mov"><div class="win nf-manage">
  <div class="wh"><span>Manage phases</span><span style="color:#8dffa0">${esc(col.name)}</span><span class="wh-right wh-x" id="nc_mx">x</span></div>
  <div class="nf-managebody">
    <div id="nc_phases"><div class="ttyspin cm">Loading phases…</div><div class="phskel"></div><div class="phskel"></div></div>
    <div class="phnote" style="margin-top:12px">Price, time, supply and per-wallet limit can be changed later. Who can mint is fixed when a phase is created. Every add, edit or delete is one signature.</div>
    <div id="nc_shuffle" style="margin-top:14px"></div>
    <div id="nc_banlist" style="margin-top:14px"></div>
  </div>
</div></div>`;
  const overlay = modal.querySelector("#nc_mov"), box = modal.querySelector("#nc_phases");
  overlay.onclick = (e) => { if (e.target === overlay) modal.innerHTML = ""; };
  modal.querySelector("#nc_mx").onclick = () => { modal.innerHTML = ""; };
  paintOrder(modal.querySelector("#nc_shuffle"), "idle");
  paintBan(modal.querySelector("#nc_banlist"), { state: "idle" });
  const load = async () => {
    let phases;
    try { phases = (await nft.phases(col.slug)).phases; await describeGates(phases); }
    catch (e) { if (box.isConnected) box.innerHTML = `<div class="cm" style="color:var(--bad)">Could not load the phases: ${esc(e.message)}</div>`; return; }
    if (!box.isConnected) return;
    const u = nft.curOf(col);
    mountPhases(box, {
      phases, cur: u, slug: col.slug, reload: () => { load(); panel.repaint(); },
      head: st.col.minted.toLocaleString("en-US") + " / " + col.maxSupply.toLocaleString("en-US") + " minted · priced in " + (u ? u.symbol : "SOL"),
      apply: async (change, onStep) => {
        const { changePhase } = await import("../../chain/nft-deploy.js");
        await changePhase({ connection: rpcConnect(), wallet: session.wallet, ensureBurner, col, change, full: phases.length >= MAX_PHASES, onStep });
      },
    });
  };
  load();
}

// Items arrive 500 at a time and are drawn as they land; minted indexes are
// scattered (random assignment), so the Minted filter needs the whole set.
async function loadItems(root) {
  const note = root.querySelector("#nc_gridnote");
  let offset = 0;
  do {
    let res;
    try { res = await nft.items(st.col.slug, offset, PAGE); }
    catch (e) { if (note) note.textContent = e.message; return; }
    if (!root.isConnected) return;
    st.hasRarity = !!res.hasRarity;
    st.total = res.total || st.col.maxSupply;
    st.items.push(...res.items);
    offset += res.items.length;
    paintGrid(root);
    if (note) note.textContent = offset < st.total ? "loading " + offset + " / " + st.total + "..." : "";
    if (!res.items.length) break;
  } while (offset < st.total);
  if (st.hasRarity) {
    const l = root.querySelector("#nc_legend");
    if (l) l.innerHTML = '<span style="color:#b07a1a">■ Legendary 2%</span><span style="color:#6a3fb5">■ EPIC 8%</span><span style="color:#1f5fbf">■ RARE 20%</span><span>■ Common</span><span style="opacity:.4;margin-left:auto">? = not minted yet</span>';
  }
}

// Mint order (Manage phases): a collection launched in sequential order can
// switch what is left to the random order committed at launch, once.
function paintOrder(box, state, error) {
  const col = st.col;
  if (!col.sequential || col.minted >= col.maxSupply) { box.innerHTML = state === "done" ? '<div class="phok">Remaining items are now handed out in random order ✓</div>' : ""; return; }
  box.innerHTML = `<div class="phcard">
    <div class="h"><span class="n">Mint order</span><span class="g">Sequential</span>${state === "idle" ? '<span class="phacts"><span class="phact" id="nc_shask">Shuffle the rest</span></span>' : ""}</div>
    <div class="b"><span>Items are handed out in number order: #1, #2, #3 …</span></div>
    ${state === "idle" ? "" : `<div class="phwarn" style="margin-top:10px">This cannot be undone. Every item not yet minted or reserved is handed out in the random order fixed when the collection was launched. Minted items keep their numbers.</div>
    ${error ? `<div class="phnote" style="color:#ff7a7a;margin-top:8px">${esc(error)}</div>` : ""}
    ${state === "busy" ? '<div class="ttyspin phbusy" style="margin-top:10px">Sign the message in your wallet…</div>'
      : '<div class="phed-row" style="margin-top:10px"><div class="btn2" id="nc_shno">Keep sequential</div><div class="btn" id="nc_shyes">Shuffle remaining items</div></div><div class="phnote" style="margin-top:6px">No transaction and no fee: you sign one message.</div>'}`}
  </div>`;
  const on = (id, fn) => { const n = box.querySelector(id); if (n) n.onclick = fn; };
  on("#nc_shask", () => paintOrder(box, "ask"));
  on("#nc_shno", () => paintOrder(box, "idle"));
  on("#nc_shyes", async () => {
    paintOrder(box, "busy");
    try {
      const { shuffleRemaining } = await import("../../chain/nft-deploy.js");
      await shuffleRemaining({ wallet: session.wallet, col });
      col.sequential = false;
      const label = document.querySelector("#nc_order");
      if (label) label.textContent = "// ITEMS · random, committed shuffle";
      paintOrder(box, "done");
    } catch (e) { paintOrder(box, "ask", String((e && e.message) || e)); }
  });
}

// Blacklist (Manage): wallets the creator bars from minting. The list lives on
// the mint service and is read and replaced with one signed message each; a
// listed wallet is only ever shown a generic error, never the list.
function paintBan(box, s) {
  const col = st.col;
  const paint = (next) => paintBan(box, next);
  const canEdit = s.state === "idle" || s.state === "done";
  box.innerHTML = `<div class="phcard">
    <div class="h"><span class="n">Blacklist</span><span class="g">${s.wallets ? s.wallets.length + (s.wallets.length === 1 ? " wallet" : " wallets") : "creator only"}</span>${canEdit ? '<span class="phacts"><span class="phact" id="nc_bopen">Edit list</span></span>' : ""}</div>
    <div class="b"><span>Wallets on the list cannot mint from this collection. They are shown a generic error, never the list.</span></div>
    ${s.error ? `<div class="phnote" style="color:#ff7a7a;margin-top:8px">${esc(s.error)}</div>` : ""}
    ${s.state === "loading" || s.state === "saving" ? '<div class="ttyspin phbusy" style="margin-top:10px">Sign the message in your wallet…</div>' : ""}
    ${s.state === "edit" ? `
      <textarea class="inp" id="nc_btext" rows="6" style="margin-top:10px;width:100%" placeholder="one wallet per line">${esc(s.text)}</textarea>
      <div class="phed-row" style="margin-top:10px"><div class="btn2" id="nc_bno">Cancel</div><div class="btn" id="nc_bsave">Save list</div></div>
      <div class="phnote" style="margin-top:6px">One wallet per line. Saving replaces the whole list; an empty list unbans everyone. No transaction and no fee: you sign one message.</div>` : ""}
    ${s.state === "done" ? '<div class="phok" style="margin-top:10px">Blacklist saved ✓</div>' : ""}
  </div>`;
  const on = (id, fn) => { const n = box.querySelector(id); if (n) n.onclick = fn; };
  on("#nc_bopen", async () => {
    paint({ state: "loading" });
    try {
      const { fetchBanList } = await import("../../chain/nft-deploy.js");
      const wallets = await fetchBanList({ wallet: session.wallet, col });
      paint({ state: "edit", wallets, text: wallets.join("\n") });
    } catch (e) { paint({ state: "idle", error: String((e && e.message) || e) }); }
  });
  on("#nc_bno", () => paint({ state: "idle", wallets: s.wallets }));
  on("#nc_bsave", async () => {
    const text = box.querySelector("#nc_btext").value;
    const { parseWalletList } = await import("../../chain/merkle.js");
    const { wallets, invalid } = parseWalletList(text);
    if (invalid.length) return paint({ state: "edit", wallets: s.wallets, text, error: "Not a wallet: " + invalid.slice(0, 3).join(", ") + (invalid.length > 3 ? " and " + (invalid.length - 3) + " more" : "") });
    paint({ state: "saving" });
    try {
      const { saveBanList } = await import("../../chain/nft-deploy.js");
      const saved = await saveBanList({ wallet: session.wallet, col, wallets });
      paint({ state: "done", wallets: saved });
    } catch (e) { paint({ state: "edit", wallets: s.wallets, text, error: String((e && e.message) || e) }); }
  });
}

function paintGrid(root) {
  const grid = root.querySelector("#nc_grid");
  if (!grid) return;
  const items = st.items.filter((it) => st.filter === "all" || (st.filter === "avail" ? !it.minted : it.minted));
  grid.innerHTML = items.map((it) => cellHtml(it)).join("");
}

export function cellHtml(it, col = st.col) {
  if (!it.minted) {
    const cover = col ? coverOf(col) : "";
    return `<div class="icell locked"><div class="icell-img">${cover ? `<img class="icell-lock" src="${esc(cover)}" alt="" loading="lazy">` : ""}<span class="icell-q">?</span><span class="icell-th">#${it.index}</span></div>
      <div class="icell-foot"><span>#${it.index}</span><span class="icell-st">available</span></div></div>`;
  }
  const tier = (it.rarity && it.rarity.tier) || "";
  const label = tier ? TIER_LABEL[tier] || tier : "";
  return `<a class="icell minted ${esc(tier)}" href="?view=nft&asset=${esc(it.asset)}">
    <div class="icell-img"><img src="${esc(imgUrl(it.inscriptionSig))}" alt="" loading="lazy">${label ? `<span class="icell-tag">${esc(label)}</span>` : ""}<span class="icell-th">#${it.index}</span></div>
    <div class="icell-foot"><span>${esc(shortAddr(it.owner))}</span><span class="icell-st">${label ? esc(label) : "minted"}</span></div></a>`;
}
