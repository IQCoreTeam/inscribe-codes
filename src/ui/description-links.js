// Render creator text with explicit web addresses. Keep prose punctuation
// outside the link, including a closing parenthesis around a URL.
export function descriptionLinks(text) {
  const content = document.createDocumentFragment();
  let offset = 0;
  for (const match of text.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/giu)) {
    let address = match[0].replace(/[.,;:!?]+$/u, "");
    for (const [open, close] of [["(", ")"], ["[", "]"]]) {
      const excess = address.split(close).length - address.split(open).length;
      for (let i = 0; i < excess && address.endsWith(close); i++) address = address.slice(0, -1);
    }
    let url;
    try { url = new URL(address); } catch { continue; }
    if (url.username || url.password) continue;
    const link = document.createElement("a");
    link.href = url.href;
    link.textContent = address;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    content.append(text.slice(offset, match.index), link);
    offset = match.index + address.length;
  }
  content.append(text.slice(offset));
  return content;
}
