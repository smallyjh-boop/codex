// The pages made by tools/old-web.mjs in a real Chrome 61, as e-readers have it:
//   WEB_ROOT=<folder> OLD_CHROME=<chrome 61> node tests/old-browser.mjs [folder for pictures]
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockSubsonic } from "./mock-subsonic.mjs";

const pictures = process.argv[2];
const server = startMockSubsonic(4190, { extraSongs: 300, tidy: true });
const chrome = spawn(process.env.OLD_CHROME, ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=9361",
  `--user-data-dir=${mkdtempSync(join(tmpdir(), "old-"))}`, "about:blank"], { stdio: "ignore" });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = 0;
const problems = [];
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : detail || problems.join("\n"));
};
try {
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    await wait(250);
    target = await fetch("http://127.0.0.1:9361/json").then((r) => r.json()).then((all) => all.find((one) => one.type === "page")).catch(() => null);
  }
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => (socket.onopen = resolve));
  const waiting = new Map();

  let serial = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) waiting.get(message.id)?.(message);
    if (message.method === "Runtime.exceptionThrown") problems.push(JSON.stringify(message.params.exceptionDetails).slice(0, 400));
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    waiting.set(++serial, (message) => resolve(message.result || message));
    socket.send(JSON.stringify({ id: serial, method, params }));
  });
  const run = async (expression) => {
    const answer = await send("Runtime.evaluate", { expression, returnByValue: true });
    if (answer.exceptionDetails) throw new Error(`${expression}: ${answer.exceptionDetails.exception?.description}`);
    return answer.result?.value;
  };
  const until = async (expression) => {
    for (let i = 0; i < 20; i++) {
      if (await run(expression)) return true;
      await wait(150);
    }
    return false;
  };
  const picture = async (name) => {
    if (pictures) writeFileSync(join(pictures, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  };
  await send("Runtime.enable");
  await send("Page.enable");
  // inkPad X: 1200 x 1600 at 1.5 dots per pixel, and enlarged by 125 per cent.
  await send("Emulation.setDeviceMetricsOverride", { width: 640, height: 853, deviceScaleFactor: 1.875, mobile: false });
  await send("Page.addScriptToEvaluateOnLoad", { scriptSource: 'localStorage.setItem("qmp.eink", "on")' });
  await send("Page.navigate", { url: "http://127.0.0.1:4190/" });
  check("登录页打开", await until('document.querySelector("#login-view") && !document.querySelector("#login-view").hidden'));
  await run('document.querySelector("#username").value = document.querySelector("#password").value = "demo"; document.querySelector("#login-submit").click()');
  check("登录后进入", await until('!document.querySelector("#app-view").hidden'));
  await until('document.querySelectorAll(".cover").length > 2');
  await picture("old-home");
  await run(`document.querySelector('[data-view="lists"]').click()`);
  const sign = await run('(() => { const [box, mark] = [".cover.sign", ".cover.sign svg"].map((one) => document.querySelector(one).getBoundingClientRect()); return [box.height, mark.left + mark.width / 2 - box.left - box.width / 2, mark.top + mark.height / 2 - box.top - box.height / 2]; })()');
  check("固定歌单一行高，图标居中", sign[0] < 60 && Math.abs(sign[1]) < 2 && Math.abs(sign[2]) < 2, sign.join());
  await picture("old-lists");
  await run(`document.querySelector('[data-view="songs"]').click()`);
  check("歌曲列出来", await until('document.querySelectorAll("#song-list .row").length > 5'));
  await picture("old-songs");
  await run(`document.querySelector('#facet-tabs [data-facet="sorts"]').click()`);
  await run(`document.querySelector('#sort-bar [data-open="genre"]').click()`);
  const row = await run('(() => { const at = (one) => document.querySelector(one).getBoundingClientRect(); const all = [...document.querySelectorAll("#sort-bar > *")].map((one) => one.getBoundingClientRect()); return [all[1].left - all[0].right, all[1].top - all[0].top, at("#sort-more").top - all[0].bottom, at("#song-list").top - at("#sort-more").bottom]; })()');
  check("分类排成一行，选项在下面展开，不挡住歌", row[0] > 3 && Math.abs(row[1]) < 1 && row[2] >= 0 && row[3] >= 0, row.join());
  await picture("old-sorts");
  await run(`document.querySelector('#facet-tabs [data-facet="album"]').click()`);
  const tile = await run('(() => { const all = [...document.querySelectorAll("#tiles .tile")].slice(0, 2).map((one) => one.getBoundingClientRect()); const cover = document.querySelector("#tiles .cover").getBoundingClientRect(); return [all.length, all[1].left - all[0].right, cover.height / cover.width, document.querySelector("#tiles").clientHeight]; })()');
  check("专辑页铺成一格一格，封面是方的", tile[0] === 2 && tile[1] > 5 && Math.abs(tile[2] - 1) < 0.05 && tile[3] > 200, tile.join());
  await picture("old-albums");
  await run('document.querySelector("#tiles .title").click()');
  check("点开专辑", await until('!document.querySelector("#opened").hidden && document.querySelectorAll("#song-list .row").length > 0'));
  const head = await run('(() => { const one = document.querySelector("#opened .cover").getBoundingClientRect(); return [one.width, one.height]; })()');
  check("打开的专辑封面小而方", head[1] < 100 && Math.abs(head[0] - head[1]) < 2, head.join());
  await picture("old-album");
  await run(`document.querySelector('#facet-tabs [data-facet="sorts"]').click()`);
  await run('document.querySelector("#sort-bar [data-every]").click()');
  const top = await run('document.querySelector("#song-list").scrollTop');
  await run('document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }))');
  check("翻页键翻一页", (await run('document.querySelector("#song-list").scrollTop')) > top + 100);
  await run('document.querySelector("#song-list").scrollTop = 0; document.querySelector("#search").value = "lights"; document.querySelector("#search").dispatchEvent(new Event("input", { bubbles: true }))');
  await wait(500);
  await run('document.querySelector("#song-list .title").click()');
  const bar = await run('(() => { const at = (one) => document.querySelector(one).getBoundingClientRect(); return [at(".now").left, innerWidth - at(".extras").right, at(".controls").left - at(".now").right]; })()');
  check("播放条铺满，不挤在中间", bar[0] < 30 && bar[1] < 30 && bar[2] >= 0, bar.join());
  check("能开始播放", await until('document.querySelector("#player-title").textContent === "Lights"'), await run('document.querySelector("#player-title").textContent'));
  await run('document.querySelector("#player-open").click()');
  await wait(300);
  await picture("old-player");
  await run('document.querySelector("#lyrics-open").click()');
  check("歌词显示", await until('document.querySelectorAll("#lyrics-lines button").length === 30'));
  await picture("old-lyrics");
  await run('document.querySelector("#player-close").click(); document.querySelector("#open-menu").click()');
  check("设置打开", await run('document.querySelector("#menu").open'));
  await picture("old-settings");
  await run(`document.querySelector('[data-tab="system"]').click()`);
  await wait(200);
  await picture("old-system");
  check("不横向滚动", await run("document.documentElement.scrollWidth <= innerWidth"));
  check("没有脚本错误", !problems.length, problems.join("\n"));
} catch (error) {
  check("没有中断", false, error.stack);
}
chrome.kill();
server.close();
process.exit(failed ? 1 : 0);
