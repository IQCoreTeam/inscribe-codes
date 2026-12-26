// The wallet chooser every Connect button opens: one row per detected wallet,
// install links when there is none. A single detected wallet connects without
// the window. Chain modules stay UI-free; this is where the choice is made.
import { esc } from "./fmt.js";

const INSTALL = {
  Solana: [["Phantom", "https://phantom.com/download"], ["Backpack", "https://backpack.app/download"], ["Solflare", "https://solflare.com/download"], ["Jupiter", "https://jup.ag/mobile"]],
  "Robinhood Chain": [["MetaMask", "https://metamask.io/download"], ["Phantom", "https://phantom.com/download"], ["Rabby", "https://rabby.io"]],
  "BNB Smart Chain": [["MetaMask", "https://metamask.io/download"], ["Trust Wallet", "https://trustwallet.com/download"], ["Rabby", "https://rabby.io"], ["Phantom", "https://phantom.com/download"]],
};

// Resolves to the chosen wallet's id, or null when the window is closed.
function pickWallet(list, chain) {
  if (list.length === 1) return Promise.resolve(list[0].id);
  return new Promise((resolve) => {
    const el = document.createElement("div");
    el.className = "nf-overlay wp";
    el.innerHTML = `
<div class="win wp-win" role="dialog" aria-label="Choose a wallet">
  <div class="wh"><span>wallet.exe</span><span>${esc(chain)}</span><span class="wh-right wh-x" role="button" aria-label="Close">x</span></div>
  <div class="wp-body">
    <div class="big">${list.length ? "Choose a wallet" : "No wallet found"}</div>
    <p class="sm">${list.length ? "detected in this browser. the site only asks it to sign." : "install one of these, then reload this page."}</p>
    ${list.map((w, i) => `<button type="button" class="wp-row" data-i="${i}">
      <span class="wp-ico">${w.icon ? `<img src="${esc(w.icon)}" alt="">` : esc(w.name.slice(0, 2))}</span>
      <span class="wp-name">${esc(w.name)}</span><span class="sm">connect &rarr;</span></button>`).join("")}
    ${list.length ? "" : INSTALL[chain].map(([name, href]) => `<a class="wp-row" href="${href}" target="_blank" rel="noopener">
      <span class="wp-ico">${esc(name.slice(0, 2))}</span><span class="wp-name">${esc(name)}</span><span class="sm">install &nearr;</span></a>`).join("")}
  </div>
</div>`;
    const done = (id) => { el.remove(); document.removeEventListener("keydown", onKey); resolve(id); };
    const onKey = (e) => { if (e.key === "Escape") done(null); };
    document.addEventListener("keydown", onKey);
    el.onclick = (e) => {
      const row = e.target.closest("button.wp-row");
      if (row) done(list[row.dataset.i].id);
      else if (e.target === el || e.target.closest(".wh-x")) done(null);
    };
    document.body.appendChild(el);
  });
}

// Connect a Solana wallet of the user's choosing; null when they close the window.
export async function connectSolana() {
  const { wallets, connect } = await import("../chain/wallets.js");
  const id = await pickWallet(wallets(), "Solana");
  return id ? connect(id) : null;
}

// Same for an EVM chain ("robinhood", "bsc"); resolves to the address or null.
export async function connectEvmChain(network) {
  const { EVM_CHAINS, evmWallets, connectEvm } = await import("../chain/evm.js");
  const walletId = await pickWallet(evmWallets(), EVM_CHAINS[network].name);
  return walletId ? connectEvm({ network, walletId }) : null;
}
