// Sale phases (design/Phases A Launch, B Mint, C Manage): who can mint, when,
// at what price. One phase shape everywhere, the one the backend returns:
//   { id, name, gate: open|merkle|token|nft, gateInfo, priceLamports,
//     startAt, endAt, maxMints, perWallet, minted, status }
// A phase drafted here also carries walletText (a list that is not inscribed
// yet). The list + editor below serve both the launch wizard (edits stay in
// memory until deploy) and Manage phases (every save is one chain change).
import { PublicKey } from "@solana/web3.js";
import { esc, shortAddr } from "../../ui/fmt.js";
import * as nft from "../../services/nft-backend.js";
import { dataUrl } from "../../services/gateway.js";
import { connect as rpcConnect } from "../../chain/rpc.js";
import { parseWalletList, isSolanaPubkey } from "../../chain/merkle.js";

export const MAX_PHASES = 8;
const GATES = [["open", "Public"], ["merkle", "Wallet list"], ["token", "Token holders"], ["nft", "NFT holders"]];
const STATUS_COLOR = { live: "#8dffa0", upcoming: "#ffb347", ended: "#737f74", sold_out: "#737f74" };

// ── labels ──────────────────────────────────────────────────────────────────
const num = (n) => Number(n).toLocaleString("en-US");
const trimmed = (n, max = 6) => String(+Number(n).toFixed(max));
const pad = (n) => String(n).padStart(2, "0");
const shortTime = (unix) => { const d = new Date(unix * 1000); return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()); };
const span = (sec) => (sec >= 86400 ? Math.floor(sec / 86400) + "d " + Math.floor((sec % 86400) / 3600) + "h" : sec >= 3600 ? Math.floor(sec / 3600) + "h " + Math.floor((sec % 3600) / 60) + "m" : Math.max(1, Math.ceil(sec / 60)) + "m");

// cur: the collection's token { symbol, decimals } or null for SOL.
const unitOf = (cur) => (cur ? cur.symbol : "SOL");
const decimalsOf = (cur) => (cur ? cur.decimals : 9);
export const priceLabel = (p, cur) => (p.priceLamports > 0 ? trimmed(p.priceLamports / 10 ** decimalsOf(cur)) + " " + unitOf(cur) : "Free");
export const windowLabel = (p) => (p.startAt ? shortTime(p.startAt) : "now") + " → " + (p.endAt ? shortTime(p.endAt) : "no end");
export const limitLabel = (p) => (p.perWallet ? p.perWallet + " / wallet" : "unlimited");
export const statusLabel = (p) => (p.status === "live" ? "active" : p.status === "upcoming" ? "starts in " + span(p.startAt - Date.now() / 1000) : p.status === "ended" ? "ended" : "sold out");
export const statusColor = (p) => STATUS_COLOR[p.status];
export function gateLabel(p) {
  const g = p.gateInfo || {};
  if (p.gate === "open") return "Public";
  if (p.gate === "merkle") return "Wallet WL";
  if (p.gate === "token") return "Token WL: " + (g.decimals == null ? "" : num(Number(g.minAmount) / 10 ** g.decimals) + " ") + (g.symbol || shortAddr(g.mint)) + "+";
  return "NFT WL: " + (g.name || shortAddr(g.collection));
}
// Gated phases in start order, Public last.
export const inOrder = (phases) => [...phases.filter((p) => p.gate !== "open").sort((a, b) => a.startAt - b.startAt), ...phases.filter((p) => p.gate === "open")];

// ── what a gate points at ───────────────────────────────────────────────────
// A token gate needs the mint's decimals to read "1,000 held"; an NFT gate
// reads better with the collection's name. Both are looked up once.
const looked = new Map();
const once = (key, load) => { if (!looked.has(key)) looked.set(key, load().catch(() => null)); return looked.get(key); };
const tokenInfo = (mint) => once("t" + mint, async () => {
  const known = (await nft.currencies()).find((c) => c.mint === mint);
  if (known) return { symbol: known.symbol, decimals: known.decimals };
  const info = (await rpcConnect().getParsedAccountInfo(new PublicKey(mint))).value;
  const decimals = info?.data?.parsed?.type === "mint" ? info.data.parsed.info.decimals : null;
  return decimals == null ? null : { symbol: shortAddr(mint), decimals };
});
const collectionInfo = (address) => once("c" + address, async () => {
  const ours = (await nft.collections()).find((c) => c.collection === address);
  if (ours) return { name: ours.name };
  return (await rpcConnect().getAccountInfo(new PublicKey(address))) ? { name: shortAddr(address) } : null;
});
// Fill in the display fields of every gate (symbol, decimals, name).
export const describeGates = (phases) => Promise.all(phases.map(async (p) => {
  if (p.gate === "token") Object.assign(p.gateInfo, await tokenInfo(p.gateInfo.mint));
  if (p.gate === "nft") Object.assign(p.gateInfo, await collectionInfo(p.gateInfo.collection));
}));

// ── draft <-> phase ─────────────────────────────────────────────────────────
const toInput = (unix) => { if (!unix) return ""; const d = new Date(unix * 1000); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()); };
const fromInput = (v) => (v ? Math.floor(new Date(v).getTime() / 1000) : 0);

const draftOf = (p, cur) => ({
  name: p.name, gate: p.gate,
  price: trimmed(p.priceLamports / 10 ** decimalsOf(cur), decimalsOf(cur)),
  start: toInput(p.startAt), end: toInput(p.endAt), noEnd: !p.endAt,
  cap: p.maxMints ? String(p.maxMints) : "", noCap: !p.maxMints,
  limit: p.perWallet ? String(p.perWallet) : "", noLimit: !p.perWallet,
  listText: p.walletText || "",
  tokAddr: p.gate === "token" ? p.gateInfo.mint : "", tokMin: p.gate === "token" && p.gateInfo.decimals != null ? trimmed(Number(p.gateInfo.minAmount) / 10 ** p.gateInfo.decimals, p.gateInfo.decimals) : "1",
  nftAddr: p.gate === "nft" ? p.gateInfo.collection : "",
});

export const newPhase = (over = {}) => ({ name: "Public", gate: "open", gateInfo: null, priceLamports: 10_000_000, startAt: 0, endAt: 0, maxMints: 0, perWallet: 0, ...over });

// ── list + editor ───────────────────────────────────────────────────────────
// ctx: { phases, cur, head, slug?, apply?, reload? }
//   head    the line above the list (the phase count sits beside it)
//   phases  the array shown; without apply it is edited in place (wizard)
//   apply   Manage phases: async ({ mode: new|edit|replace|delete, phase, prev }, onStep)
//           makes the change on chain; reload() then shows the chain's phases.
export function mountPhases(el, ctx) {
  const manage = !!ctx.apply;
  // ed: { mode, prev, d, status: idle|busy|fail|ok, step, error, tok, col }
  const st = { ed: null, del: null, delBusy: false, delError: null };
  const q = (sel) => el.querySelector(sel);

  function cardHtml(p, i) {
    const list = manage && p.gate === "merkle";
    return `<div class="phcard">
      <div class="h"><span class="n">${esc(p.name)}</span><span class="g">${esc(gateLabel(p))}</span>${manage ? `<span class="st" style="color:${statusColor(p)}">${esc(statusLabel(p))}</span>` : ""}
        <span class="phacts"><span class="phact" data-edit="${i}">Edit</span>${list ? `<span class="phact" data-replace="${i}">Replace list</span>` : ""}<span class="phact ${ctx.phases.length <= 1 ? "off" : ""}" data-del="${i}">Delete</span></span></div>
      <div class="b"><span><b>${esc(priceLabel(p, ctx.cur))}</b></span><span>${esc(windowLabel(p))}</span><span>${p.maxMints ? num(p.maxMints) + " supply" : "no cap"}</span><span>${esc(limitLabel(p))}</span>${manage ? `<span><b>${num(p.minted)}${p.maxMints ? " / " + num(p.maxMints) : ""} minted</b></span>` : ""}</div>
      ${list ? `<div class="phlist"><span class="phlist-n" data-count="${esc(p.gateInfo.listSig)}">wallet list</span><a href="${esc(dataUrl(p.gateInfo.listSig))}" target="_blank" rel="noopener">view list ↗</a><input class="inp" placeholder="check a wallet address" data-find="${p.id}"><span data-found="${p.id}"></span></div>` : ""}
    </div>`;
  }

  function editorHtml() {
    const { mode, prev, d, status } = st.ed;
    const locked = mode === "edit" && manage; // who can mint is fixed once it is on chain
    const fields = mode !== "replace";
    const list = (d.gate === "merkle" && !locked) || mode === "replace";
    const unit = unitOf(ctx.cur);
    const toggle = (key, label) => `<div class="tg"><div class="phsw ${d[key] ? "on" : ""}" data-tog="${key}"><div></div></div><span>${label}</span></div>`;
    return `<div class="phed">
      <div class="phed-t">${mode === "new" ? "New phase" : mode === "replace" ? "Replace wallet list · " + esc(prev.name) : "Edit phase · " + esc(prev.name)}</div>
      ${fields ? `
      <div><div class="fl">Name</div><input class="inp" data-d="name" maxlength="32" value="${esc(d.name)}"></div>
      <div><div class="fl">Who can mint</div><div class="seg phgate ${locked ? "dis" : ""}">${GATES.map(([k, label]) => `<div class="${d.gate === k ? "on" : ""}" data-gate="${k}">${label}</div>`).join("")}</div>
        <div class="phnote">${locked ? "The gate cannot be changed. To use a new wallet list, replace this phase." : manage ? "Fixed once this phase is created." : "Fixed once the collection is deployed."}</div></div>` : ""}
      ${list ? `
      <div><div class="fl">Wallets · paste one per line, or separated by spaces or commas</div><textarea data-d="listText" placeholder="paste wallet addresses">${esc(d.listText)}</textarea>
        <div id="ph_listcheck"></div>
        <div class="phnote">The list is saved on chain as an inscription. Saving takes a few seconds to a few minutes, depending on its size.</div></div>` : ""}
      ${d.gate === "merkle" && locked ? `<div class="phlocked">Wallet list is fixed. Use "Replace list" to change it.</div>` : ""}
      ${d.gate === "token" && fields ? `
      <div class="g2"><div><div class="fl">Token address</div><input class="inp" data-d="tokAddr" placeholder="token mint address" value="${esc(d.tokAddr)}" ${locked ? "disabled" : ""}><div class="phlook" id="ph_tok"></div></div>
        <div><div class="fl">Minimum held</div><input class="inp" data-d="tokMin" value="${esc(d.tokMin)}" ${locked ? "disabled" : ""}><div class="phnote">Checked at the moment of mint. Nothing is locked or burned.</div></div></div>` : ""}
      ${d.gate === "nft" && fields ? `
      <div><div class="fl">Collection address</div><input class="inp" data-d="nftAddr" placeholder="collection address" value="${esc(d.nftAddr)}" ${locked ? "disabled" : ""}><div class="phlook" id="ph_col"></div></div>` : ""}
      ${fields ? `
      <div class="g2">
        <div><div class="fl">Price (${esc(unit)})</div><input class="inp" data-d="price" value="${esc(d.price)}"><div class="phnote" id="ph_free">${parseFloat(d.price) > 0 ? "" : "Free mint"}</div></div>
        <div><div class="fl">Start</div><input class="inp" type="datetime-local" data-d="start" value="${esc(d.start)}"><div class="phnote">${d.start ? "your local time" : "empty = open right away"}</div></div>
        <div><div class="fl">End</div><input class="inp" type="datetime-local" data-d="end" value="${d.noEnd ? "" : esc(d.end)}" ${d.noEnd ? "disabled" : ""}>${toggle("noEnd", "no end")}</div>
        <div><div class="fl">Phase supply</div><input class="inp" data-d="cap" value="${d.noCap ? "" : esc(d.cap)}" ${d.noCap ? "disabled" : ""}>${toggle("noCap", "no cap")}</div>
        <div><div class="fl">Max per wallet</div><input class="inp" data-d="limit" value="${d.noLimit ? "" : esc(d.limit)}" ${d.noLimit ? "disabled" : ""}>${toggle("noLimit", "unlimited")}</div>
      </div>` : ""}
      ${mode === "replace" ? '<div class="phwarn">This creates a new phase. Mint counts for this phase start from zero and wallets that already claimed must qualify again.</div>' : ""}
      ${status === "idle" ? `<div class="phed-row"><div class="btn2" id="ph_cancel">Cancel</div><div class="btn" id="ph_save">${mode === "replace" ? "Replace list" : mode === "new" ? "Add phase" : "Save changes"}</div></div>
        <div class="phnote" id="ph_invalid" style="color:#ffb347"></div>
        ${manage ? `<div class="phnote">${list ? "Two approvals in your wallet: one pays for the list upload, one changes the phase." : "One signature from your wallet."}</div>` : ""}` : ""}
      ${status === "busy" ? `<div><div class="ttyspin phbusy" id="ph_step">${esc(st.ed.step || "working…")}</div><div class="phnote">Keep this window open.</div></div>` : ""}
      ${status === "fail" ? `<div><div class="phfail"><div style="color:#ff7a7a">Save failed.</div><div>${esc(st.ed.error || "")}</div><div>Your edits are still here.</div></div><div class="phed-row" style="margin-top:10px"><div class="btn2" id="ph_cancel">Cancel</div><div class="btn" id="ph_save">Try again</div></div></div>` : ""}
      ${status === "ok" ? '<div class="phok">Saved ✓</div>' : ""}
    </div>`;
  }

  function paint() {
    if (!el.isConnected) return;
    const full = ctx.phases.length >= MAX_PHASES;
    el.innerHTML = `<div class="phhead"><span class="cm">${esc(ctx.head)}</span><span class="phnote">${ctx.phases.length} / ${MAX_PHASES} phases</span></div>` + (st.ed ? editorHtml() : `
      <div class="phcards">${inOrder(ctx.phases).map((p) => cardHtml(p, ctx.phases.indexOf(p))).join("")}
        <div class="phadd"><span class="${full ? "btn2" : "btn"}" id="ph_add">+ Add phase</span><span class="phnote">${full ? "up to 8 phases" : ""}</span></div>
      </div>
      ${st.del != null ? deleteHtml() : ""}`);
    if (st.ed) return wireEditor();
    q("#ph_add").onclick = () => { if (!full) openEditor("new", newPhase({ name: "", priceLamports: (ctx.phases.find((p) => p.gate === "open") || ctx.phases[0]).priceLamports })); };
    for (const b of el.querySelectorAll("[data-edit]")) b.onclick = () => openEditor("edit", ctx.phases[b.dataset.edit]);
    for (const b of el.querySelectorAll("[data-replace]")) b.onclick = () => openEditor("replace", ctx.phases[b.dataset.replace]);
    for (const b of el.querySelectorAll("[data-del]")) b.onclick = () => { st.del = Number(b.dataset.del); st.delError = null; paint(); };
    for (const n of el.querySelectorAll("[data-count]")) listCount(n.dataset.count).then((c) => { if (n.isConnected && c != null) n.textContent = num(c) + " wallets on the list"; });
    for (const inp of el.querySelectorAll("[data-find]")) inp.onchange = () => findWallet(inp);
    if (st.del != null) wireDelete();
  }

  // ── delete ──
  function deleteHtml() {
    const p = ctx.phases[st.del];
    return `<div class="nf-overlay phdel" id="ph_delov"><div class="win" style="width:440px;max-width:100%"><div class="wh"><span>Delete phase</span></div><div class="phdel-b">
      <div>Delete <span style="color:#e9eee8">${esc(p.name)}</span>?</div>
      ${manage && p.status === "live" ? '<div class="phwarn">This phase is active. Minting in it stops immediately.</div>' : ""}
      <div class="phnote">${manage ? "One signature. Items already minted in this phase stay minted." : "You can add it back before you deploy."}</div>
      ${st.delError ? `<div class="phnote" style="color:#ff7a7a">${esc(st.delError)}</div>` : ""}
      ${st.delBusy ? '<div class="ttyspin phbusy">Approve in your wallet…</div>' : '<div class="phed-row"><div class="btn2" id="ph_delno" style="flex:1">Keep</div><div class="btn" id="ph_delyes" style="flex:1">Delete phase</div></div>'}
    </div></div></div>`;
  }
  function wireDelete() {
    const close = () => { if (!st.delBusy) { st.del = null; paint(); } };
    q("#ph_delov").onclick = (e) => { if (e.target.id === "ph_delov") close(); };
    if (st.delBusy) return;
    q("#ph_delno").onclick = close;
    q("#ph_delyes").onclick = async () => {
      const prev = ctx.phases[st.del];
      if (!manage) { ctx.phases.splice(st.del, 1); st.del = null; return paint(); }
      st.delBusy = true; st.delError = null; paint();
      try { await ctx.apply({ mode: "delete", prev }, () => {}); ctx.reload(); }
      catch (e) { st.delBusy = false; st.delError = String((e && e.message) || e); paint(); }
    };
  }

  // ── wallet list tools (Manage) ──
  const listCount = (listSig) => once("l" + listSig, async () => {
    const res = await fetch(dataUrl(listSig));
    if (!res.ok) throw new Error("gateway " + res.status);
    const body = await res.text();
    let text = body;
    try { text = JSON.parse(body).data || body; } catch (e) {} // the gateway wraps the inscription body
    return parseWalletList(text).wallets.length;
  });
  async function findWallet(inp) {
    const out = q(`[data-found="${inp.dataset.find}"]`), wallet = inp.value.trim();
    if (!wallet) { out.textContent = ""; return; }
    if (!isSolanaPubkey(wallet)) { out.style.color = "#ffb347"; out.textContent = "not a wallet address"; return; }
    out.style.color = "#737f74"; out.textContent = "checking…";
    try {
      const p = (await nft.phases(ctx.slug, wallet)).phases.find((x) => String(x.id) === inp.dataset.find);
      const on = p.hasPass || p.eligible || /limit/.test(p.reason || "");
      out.style.color = on ? "#8dffa0" : "#ffb347";
      out.textContent = on ? "✓ on the list" + (p.walletMints ? " · minted " + p.walletMints : "") : "not on the list";
    } catch (e) { out.textContent = "could not check"; }
  }

  // ── editor ──
  function openEditor(mode, prev) {
    st.ed = { mode, prev, d: draftOf(mode === "replace" ? { ...prev, walletText: "" } : prev, ctx.cur), status: "idle", tok: null, col: null };
    paint();
  }

  function paintListCheck() {
    const box = q("#ph_listcheck");
    if (!box) return;
    const raw = st.ed.d.listText.split(/[\s,;]+/).filter(Boolean).length;
    const { wallets, invalid } = parseWalletList(st.ed.d.listText);
    const dup = raw - wallets.length - invalid.length;
    box.innerHTML = `<div class="phcheck"><span style="color:${wallets.length ? "#8dffa0" : "#737f74"}">${num(wallets.length)} wallet${wallets.length === 1 ? "" : "s"}</span>${dup > 0 ? `<span>${dup} duplicate${dup === 1 ? "" : "s"} removed</span>` : ""}${invalid.length ? `<span style="color:#ffb347">${invalid.length} invalid line${invalid.length === 1 ? "" : "s"}</span>` : ""}</div>
      ${invalid.length ? `<details><summary>show invalid lines ▸</summary><div class="phbad">${esc(invalid.join("\n"))}</div></details>` : ""}
      ${wallets.length ? "" : '<div class="phnote" style="color:#ffb347">Add at least one valid wallet to save this phase.</div>'}`;
  }
  async function lookup(kind) {
    const ed = st.ed, box = q(kind === "tok" ? "#ph_tok" : "#ph_col");
    if (!box) return;
    const address = (kind === "tok" ? ed.d.tokAddr : ed.d.nftAddr).trim();
    const say = (text, color) => { if (st.ed === ed && box.isConnected) { box.style.color = color; box.textContent = text; } };
    ed[kind] = null;
    if (!address) return say(kind === "tok" ? "Paste a token address to look it up." : "Paste a collection address to look it up.", "#737f74");
    if (!isSolanaPubkey(address)) return say("not an address", "#ffb347");
    say("looking it up…", "#737f74");
    const info = await (kind === "tok" ? tokenInfo(address) : collectionInfo(address));
    if (st.ed !== ed) return;
    ed[kind] = info;
    say(info ? (kind === "tok" ? info.symbol + " · " + info.decimals + " decimals" : info.name + " · found on chain") : kind === "tok" ? "no token at this address" : "nothing at this address", info ? "#8dffa0" : "#ffb347");
  }

  // The phase the draft describes, or a line saying what is missing.
  function build() {
    const { mode, prev, d, tok, col } = st.ed;
    if (mode === "replace") return parseWalletList(d.listText).wallets.length ? { ...prev, walletText: d.listText, minted: 0 } : "Add at least one valid wallet.";
    const price = parseFloat(d.price || "0"), cap = d.noCap ? 0 : parseInt(d.cap, 10), limit = d.noLimit ? 0 : parseInt(d.limit, 10);
    const startAt = fromInput(d.start), endAt = d.noEnd ? 0 : fromInput(d.end);
    if (!d.name.trim()) return "Give the phase a name.";
    if (!(price >= 0)) return "Price must be a number.";
    if (!d.noEnd && !endAt) return "Set an end time or switch on no end.";
    if (endAt && endAt <= startAt) return "The end must be after the start.";
    if (!d.noCap && !(cap > 0 && cap <= 65535)) return "Phase supply must be 1 to 65,535.";
    if (!d.noLimit && !(limit > 0 && limit <= 65535)) return "Max per wallet must be 1 to 65,535.";
    const p = { ...prev, name: d.name.trim(), gate: d.gate, priceLamports: Math.round(price * 10 ** decimalsOf(ctx.cur)), startAt, endAt, maxMints: cap, perWallet: limit };
    if (mode === "edit" && manage) return p; // the gate stays as it is on chain
    delete p.walletText;
    p.gateInfo = null;
    if (d.gate === "merkle") {
      if (!parseWalletList(d.listText).wallets.length) return "Add at least one valid wallet.";
      p.walletText = d.listText;
    } else if (d.gate === "token") {
      const min = parseFloat(d.tokMin);
      if (!tok) return "Enter a token address that exists.";
      if (!(min > 0)) return "Minimum held must be more than zero.";
      p.gateInfo = { mint: d.tokAddr.trim(), minAmount: String(BigInt(Math.round(min * 10 ** tok.decimals))), ...tok };
    } else if (d.gate === "nft") {
      if (!col) return "Enter a collection address that exists.";
      p.gateInfo = { collection: d.nftAddr.trim(), ...col };
    }
    return p;
  }

  function wireEditor() {
    const ed = st.ed;
    for (const inp of el.querySelectorAll("[data-d]")) inp.oninput = () => {
      ed.d[inp.dataset.d] = inp.value;
      if (inp.dataset.d === "listText") paintListCheck();
      if (inp.dataset.d === "price") q("#ph_free").textContent = parseFloat(inp.value) > 0 ? "" : "Free mint";
    };
    for (const k of ["tokAddr", "nftAddr"]) { const inp = q(`[data-d="${k}"]`); if (inp) inp.onchange = () => lookup(k === "tokAddr" ? "tok" : "col"); }
    for (const g of el.querySelectorAll("[data-gate]")) g.onclick = () => { if (!(ed.mode === "edit" && manage)) { ed.d.gate = g.dataset.gate; paint(); } };
    for (const t of el.querySelectorAll("[data-tog]")) t.onclick = () => { ed.d[t.dataset.tog] = !ed.d[t.dataset.tog]; paint(); };
    paintListCheck();
    lookup("tok"); lookup("col");
    const cancel = q("#ph_cancel"), save = q("#ph_save");
    if (cancel) cancel.onclick = () => { st.ed = null; paint(); };
    if (save) save.onclick = async () => {
      const phase = build();
      if (typeof phase === "string") { const m = q("#ph_invalid"); if (m) m.textContent = phase; return; }
      if (!manage) {
        if (ed.mode === "new") ctx.phases.push(phase); else ctx.phases[ctx.phases.indexOf(ed.prev)] = phase;
        st.ed = null;
        return paint();
      }
      ed.status = "busy"; ed.step = "Approve in your wallet…"; paint();
      try {
        await ctx.apply({ mode: ed.mode, phase, prev: ed.prev }, (step) => { ed.step = step; const s = q("#ph_step"); if (s) s.textContent = step; });
        ed.status = "ok"; paint();
        setTimeout(ctx.reload, 900);
      } catch (e) { ed.status = "fail"; ed.error = String((e && e.message) || e); paint(); }
    };
  }

  paint();
}
