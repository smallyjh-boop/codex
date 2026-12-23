// Packs the real player from ../web and the stand-in NAS into one page:
// dist/index.html. No NAS, no login, nothing to install.
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const here = (path) => new URL(path, import.meta.url);
const read = (path) => readFile(here(path), "utf8");
const { outputFiles } = await build({
  entryPoints: [here("main.js").pathname],
  bundle: true,
  minify: true,
  format: "esm",
  target: ["safari15", "chrome84"],
  charset: "utf8",
  write: false
});
const icon = `data:image/svg+xml,${encodeURIComponent(await read("../web/icon.svg"))}`;
const script = outputFiles[0].text.replaceAll("</script", "<\\/script").replaceAll("\uFFFD", "\\uFFFD").replaceAll('"icon.svg"', () => JSON.stringify(icon));
const css = `${await read("../web/styles.css")}
.demo { display: flex; align-items: center; gap: 10px; height: 38px; padding: 0 12px; font-size: 13px; background: #2c381b; color: #fff; }
.demo span:first-child { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.demo label { display: flex; align-items: center; gap: 6px; white-space: nowrap; cursor: pointer; }
.app { height: calc(100vh - 38px); height: calc(100dvh - 38px); }
.queue { top: 94px; }
.page { padding-top: 20px; }
@media (max-width: 860px) { .queue { top: 38px; } }
.setting:has(#logout) { display: none; }`;
const strip = `<div class="demo"><span>演示：歌曲是虚构的，声音由电脑生成</span><label><input id="demo-network" type="checkbox" checked /><span id="demo-state">NAS 已连接</span></label></div>`;

let html = await read("../web/index.html");
html = html
  .replace("<title>QNAP Music</title>", '<title>QNAP Music 演示</title>\n    <meta name="claude:search" content="QNAP 私人音乐播放器的可操作演示：选歌、批量播放、缓存到本机、断网播放" />')
  .replace(/\s*<link rel="(icon|apple-touch-icon|manifest|modulepreload)"[^>]*>/g, "")
  .replace('<link rel="stylesheet" href="styles.css" />', () => `<style>${css}</style>`)
  .replace("<body>", `<body>\n    ${strip}`)
  .replace('<script type="module" src="app.js"></script>', () => `<script type="module">${script}</script>`)
  .replace(/(src=)"icon.svg"/g, (_, name) => `${name}"${icon}"`);
await mkdir(here("dist"), { recursive: true });
await writeFile(here("dist/index.html"), html);
console.log(`dist/index.html ${Math.round(html.length / 1024)} KB`);
