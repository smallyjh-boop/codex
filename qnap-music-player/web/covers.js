// A cover for songs without one: the name on a colour of its own. The NAS says
// 404 for them (see "none" in api.js), and then the picture is replaced.

const escape = (text) => text.replace(/[&<>"]/g, (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[one]);

const wide = (letter) => letter > "\u2e7f";
// Up to three lines that fit; Chinese letters are twice as wide as Latin ones.
export function linesOf(title, width = 12, most = 3) {
  const lines = [""];
  let used = 0;
  for (const word of title.match(/[\u2e80-\uffff]|[^\s\u2e80-\uffff]+|\s+/g) || []) {
    const long = [...word].reduce((sum, letter) => sum + (wide(letter) ? 2 : 1.1), 0);
    if (used && used + long > width) {
      if (!word.trim()) continue;
      if (lines.length === most) {
        lines[most - 1] = `${lines[most - 1].trimEnd()}…`;
        return lines;
      }
      lines.push("");
      used = 0;
    }
    lines[lines.length - 1] += long > width ? `${word.slice(0, width - 2)}…` : word;
    used += Math.min(long, width);
  }
  return lines.map((line) => line.trim()).filter(Boolean);
}

// small: only the first letter, for pictures too small to read a name on.
export function drawnCover(title, singer = "", small = false) {
  const name = title.replace(/^[\s([【《<“"']+/, "") || "♪";
  let sum = 7;
  for (const letter of singer || name) sum = (sum * 31 + letter.codePointAt(0)) % 9973;
  const hue = (sum * 47) % 360;
  const [first] = name;
  const lines = small ? [first.toUpperCase()] : linesOf(name);
  const size = small ? 230 : lines.length > 2 || lines.some((line) => line.length > 5) ? 64 : 84;
  const step = size * 1.25;
  const top = small ? 256 + size * 0.36 : 256 - ((lines.length - 1) * step) / 2 + size * 0.36 - (singer ? 24 : 0);
  const [author = ""] = linesOf(singer, 22, 1);
  const text = lines.map((line, i) => `<text x="256" y="${Math.round(top + i * step)}" font-size="${size}" font-weight="600">${escape(line)}</text>`).join("");
  const under = small || !author ? "" : `<text x="256" y="452" font-size="36" opacity=".8">${escape(author)}</text>`;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="hsl(${hue},45%,46%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},50%,24%)"/></linearGradient></defs><rect width="512" height="512" fill="url(#g)"/><g fill="#fff" text-anchor="middle" font-family="system-ui,sans-serif">${text}${under}</g></svg>`
  )}`;
}

// What to write on a picture, as attributes of the <img>.
export const coverNames = (title, singer, escapeHtml) => `data-title="${escapeHtml(title || "")}" data-singer="${escapeHtml(singer || "")}"`;

// Pictures that fail anywhere in the page are drawn instead.
export function drawMissing(root) {
  root.addEventListener(
    "error",
    ({ target }) => {
      if (target.tagName !== "IMG" || target.dataset.title === undefined || target.src.startsWith("data:")) return;
      target.src = drawnCover(target.dataset.title, target.dataset.singer, target.closest(".thumb, .mosaic, .player:not(.full)") !== null);
    },
    true
  );
}
