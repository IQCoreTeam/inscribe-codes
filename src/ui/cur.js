// The ticker chip of a tokenized stock: a dot (or the token's own logo, when
// the backend has one) and the ticker in its colour, the issuer on hover.
// `side` flips where the hover label opens. u: { symbol, issuer, icon }.
import { esc } from "./fmt.js";
import { apiBase } from "../services/nft-backend.js";

export const tickerChip = (u, side = "dn") =>
  `<span class="cur ${side} t-${esc(u.symbol)}${u.icon ? " ic" : ""}"${u.icon ? ` style="--ic:url('${esc(/^https?:\/\//i.test(u.icon) ? u.icon : apiBase() + u.icon)}')"` : ""}>${esc(u.symbol)}${u.issuer ? `<i>${esc(u.issuer)}</i>` : ""}</span>`;
