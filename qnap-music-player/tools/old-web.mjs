// The same pages for the old browsers inside e-readers (Android 8 comes with
// Chrome 61): node tools/old-web.mjs <folder>. Needs "npm ci" in tools/ first.
import { build, transform } from "esbuild";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
const out = process.argv[2];
if (!out) throw new Error("which folder?");
mkdirSync(out, { recursive: true });

const missing = `
try { new EventTarget(); } catch (e) { window.EventTarget = class { constructor() { const all = document.createDocumentFragment(); for (const name of ["addEventListener", "removeEventListener", "dispatchEvent"]) this[name] = all[name].bind(all); } }; }
if (!Object.fromEntries) Object.fromEntries = (all) => { const o = {}; for (const [k, v] of all) o[k] = v; return o; };
if (!Array.prototype.flat) Array.prototype.flat = function (depth = 1) { return this.reduce((all, one) => all.concat(depth > 0 && Array.isArray(one) ? one.flat(depth - 1) : [one]), []); };
if (!Array.prototype.flatMap) Array.prototype.flatMap = function (f) { return this.map(f).flat(); };
if (!Array.prototype.at) Array.prototype.at = function (i) { return this[i < 0 ? this.length + i : i]; };
if (!String.prototype.matchAll) String.prototype.matchAll = function (rule) { const all = []; this.replace(rule, (...parts) => { all.push(parts.slice(0, parts.findIndex((p) => typeof p === "number"))); }); return all; };
if (!String.prototype.replaceAll) String.prototype.replaceAll = function (a, b) { return this.split(a).join(b); };
if (!Promise.prototype.finally) Promise.prototype.finally = function (f) { return this.then((v) => Promise.resolve(f()).then(() => v), (e) => Promise.resolve(f()).then(() => { throw e; })); };
if (!Promise.allSettled) Promise.allSettled = (all) => Promise.all([...all].map((one) => Promise.resolve(one).then((value) => ({ status: "fulfilled", value }), (reason) => ({ status: "rejected", reason }))));
if (!Element.prototype.replaceChildren) Element.prototype.replaceChildren = function (...all) { this.textContent = ""; this.append(...all); };
if (!Element.prototype.toggleAttribute) Element.prototype.toggleAttribute = function (name, on = !this.hasAttribute(name)) { if (on) this.setAttribute(name, ""); else this.removeAttribute(name); return on; };
if (!Element.prototype.scrollTo) Element.prototype.scrollTo = function (to, y) { if (typeof to === "object") { if (to.top != null) this.scrollTop = to.top; if (to.left != null) this.scrollLeft = to.left; } else { this.scrollLeft = to; this.scrollTop = y; } };
if (!window.ResizeObserver) window.ResizeObserver = class { constructor(f) { this.f = f; this.all = new Map(); setInterval(() => this.look(), 400); }
  observe(e) { this.all.set(e, ""); this.look(); } unobserve(e) { this.all.delete(e); } disconnect() { this.all.clear(); }
  look() { let news = false; for (const [e, old] of this.all) { const now = e.clientWidth + "x" + e.clientHeight; if (now !== old) { this.all.set(e, now); news = true; } } if (news) this.f([], this); } };
`;

await build({
  entryPoints: [join(web, "app.js")], bundle: true, format: "iife", target: "chrome61", charset: "utf8", outfile: join(out, "app.js"), banner: { js: missing }, logLevel: "warning"
});

// --- styles

const clean = (value) => value.replace(/env\([^)]*\)/g, "0px").replace(/(\d)dvh/g, "$1vh").replace(/max\(24px, calc\([^)]*\)\)/g, "24px");

function declarations(text) {
  const all = [];
  let from = 0;
  let depth = 0;
  for (let i = 0; i <= text.length; i++) {
    if (text[i] === "(") depth++;
    if (text[i] === ")") depth--;
    if (i < text.length && (text[i] !== ";" || depth)) continue;
    const one = text.slice(from, i).trim();
    from = i + 1;
    const at = one.indexOf(":");
    if (at > 0) all.push([one.slice(0, at).trim(), one.slice(at + 1).trim()]);
  }
  return all;
}

const flex = new Map(); // selector -> { column, wrap, gap }

function rule(selector, body) {
  const kept = [];
  const extra = [];
  const own = declarations(body).map(([name, value]) => [name, clean(value)]);
  for (const [name, value] of own) {
    const smaller = /^min\((.*)\)$/.exec(value);
    if (smaller && (name === "width" || name === "height")) {
      // The share of the screen, and never more than the fixed size.
      const sizes = smaller[1].split(",").map((part) => part.trim());
      const fixed = sizes.find((part) => part.endsWith("px"));
      kept.push([name, sizes.find((part) => part !== fixed)], [`max-${name}`, fixed]);
    } else if (name === "gap") {
      kept.push(["grid-gap", value.replace(/min\(\S+ (\S+)\)/, "$1")]);
    } else if (name === "overflow-wrap") {
      kept.push([name, "break-word"]);
    } else if (name === "aspect-ratio") {
      if (selector.includes(".cover")) {
        kept.push(["position", "relative"], ["height", "0"], ["padding-bottom", "100%"]);
        extra.push(`${selector} > * { position: absolute; top: 0; left: 0; width: 100%; height: 100%; }`);
      } else if (/img$/.test(selector)) kept.push(["height", "42vh"], ["max-height", "420px"], ["object-fit", "contain"]);
    } else if (name === "display" && value === "grid" && /icon|\.play(?!er)|#player-|tick/.test(selector)) {
      kept.push([name, "flex"], ["align-items", "center"], ["justify-content", "center"]); // buttons cannot be grids yet
    } else kept.push([name, value]);
  }
  // Flexible rows know no gap yet: margins between the children.
  for (const one of selector.split(",").map((part) => part.trim())) {
    const now = { ...(flex.get(one) || { is: false, column: false, wrap: false, gap: "" }) };
    let touched = false;
    for (const [name, value] of own) {
      if (name === "display") [now.is, touched] = [/flex/.test(value), true];
      if (name === "flex-direction") [now.column, touched] = [value === "column", true];
      if (name === "flex-wrap") [now.wrap, touched] = [value === "wrap", true];
      if (name === "gap") [now.gap, touched] = [value.replace(/min\(\S+ (\S+)\)/, "$1"), true];
    }
    if (!touched) continue;
    flex.set(one, now);
    if (!now.is || !now.gap) continue;
    const [down, across = down] = now.gap.split(" ");
    if (now.wrap) extra.push(`${one} > * { margin-right: ${across}; margin-bottom: ${down}; }`);
    else if (now.column) extra.push(`${one} > * + * { margin-top: ${down}; margin-left: 0; }`);
    else extra.push(`${one} > * + * { margin-left: ${across}; margin-top: 0; }`);
  }
  return `${extra.join("\n")}\n${selector} { ${kept.map(([name, value]) => `${name}: ${value};`).join(" ")} }`;
}

function sheet(text) {
  let made = "";
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const head = text.slice(i, open).trim();
    let depth = 1;
    let end = open + 1;
    while (depth) depth += { "{": 1, "}": -1 }[text[end++]] || 0;
    const body = text.slice(open + 1, end - 1);
    if (head.startsWith("@keyframes")) made += `${head} {${body}}\n`;
    else if (head.startsWith("@")) made += `${head} {\n${sheet(body)}}\n`;
    else made += `${rule(head, body)}\n`;
    i = end;
  }
  return made;
}

const plain = readFileSync(join(web, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
// :focus-visible is not known there, and a touch would leave a frame behind.
const touch = "@media (hover: none) { :focus { outline: 0; } }\n";
const styles = (await transform(sheet(plain) + touch, { loader: "css", target: "chrome61", charset: "utf8" })).code;
const left = styles.match(/[^-]\b(min|max|env|clamp)\([^)]*\)|aspect-ratio[^;]*|\binset:/g);
if (left) throw new Error(`Chrome 61 does not know: ${left.join("  ")}`);
writeFileSync(join(out, "styles.css"), styles);

// --- the page

const page = readFileSync(join(web, "index.html"), "utf8")
  .replace(/\s*<link rel="(modulepreload|manifest)"[^>]*>/g, "")
  .replace(/<script type="module" src="([^"]+)"><\/script>/, '<script defer src="$1"></script>');
if (page.includes('type="module"')) throw new Error("the script tag changed");
writeFileSync(join(out, "index.html"), page);
for (const name of ["icon.svg", "icon-180.png", "icon-512.png"]) cpSync(join(web, name), join(out, name));
