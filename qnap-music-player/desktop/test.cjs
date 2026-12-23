// Drives the real PC app against the mock NAS:
//   NODE_PATH=$(npm root -g) xvfb-run -a node test.cjs [path of a built app]
const { _electron } = require("playwright");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { normalize, isTailscaleIp } = require("./network.js");

const results = [];
const check = (name, ok, detail = "") => {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` ${detail}`}`);
};

(async () => {
  check("地址补全端口", normalize("192.168.1.10") === "http://192.168.1.10:18090", normalize("192.168.1.10"));
  check("保留写明的端口", normalize(" 100.81.34.58:80/ ") === "http://100.81.34.58", normalize("100.81.34.58:80"));
  check("ts.net 用 https", normalize("nas.tail1.ts.net") === "https://nas.tail1.ts.net");
  check("拒绝不像地址的内容", [normalize("ftp://x"), normalize("坏 地址"), normalize("http:")].every((v) => v === null));
  check("识别 Tailscale 地址", isTailscaleIp("100.64.0.1") && !isTailscaleIp("100.1.0.1"));

  const { startMockSubsonic } = await import("../tests/mock-subsonic.mjs");
  const start = (port) => startMockSubsonic(port);
  let home = start(4191);
  const away = start(4192);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "qnap-music-"));
  const built = process.argv[2];
  const launch = async () => {
    const app = await _electron.launch({
      executablePath: built || require("electron"),
      args: [...(built ? [] : [__dirname]), "--no-sandbox"],
      env: { ...process.env, QNAP_MUSIC_DATA: data }
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(8000);
    page.on("pageerror", (error) => check("没有脚本错误", false, error.message));
    return { app, page };
  };
  const text = (page, selector) => page.locator(selector).textContent();
  const playing = (page, title) =>
    page.waitForFunction(
      (value) =>
        document.querySelector("#player-title").textContent === value &&
        document.querySelector("#audio").currentTime > 0.05,
      title
    );
  const toast = (page, value) =>
    page.waitForFunction((v) => document.querySelector("#toast").textContent.includes(v), value);

  let { app, page } = await launch();
  try {
    await page.fill("#username", "demo");
    await page.fill("#password", "demo");
    await page.fill("#address-home", "127.0.0.1:4191");
    await page.fill("#address-away", "127.0.0.1:4192");
    await page.click("#login-submit");
    await page.click('[data-view="songs"]');
    await page.waitForFunction(() => document.querySelector("#count").textContent === "7 首");
    check("登录并列出歌曲", (await text(page, "#route")) === "在家", await text(page, "#route"));
    check("保存的登录信息不含密码", !(await page.evaluate(() => localStorage.getItem("qmp.session"))).includes('password'));
    await page.fill("#search", "night");
    await page.waitForTimeout(250);
    await page.click("#play-list");
    await playing(page, "Lights");
    await playing(page, "Road");
    check("播放并自动下一首", true);
    const answer = await page.evaluate(async () => {
      const response = await fetch("/rest/stream.view?id=x", { headers: { Range: "bytes=0-1" } });
      return response.status;
    });
    check("页面只能经由 App 访问 NAS", answer === 401, answer);
    check(
      "访问不了其他网站",
      await page.evaluate(() => fetch("https://example.com/").then((r) => r.status === 403, () => true))
    );

    await page.click("#select-mode");
    await page.click("#select-all");
    await page.click("#save-selection");
    await toast(page, "已缓存 2 首");
    check("缓存到电脑", true);

    home.closeAllConnections();
    home.close();
    await page.fill("#search", "sunrise");
    await page.waitForTimeout(250);
    await page.locator("#song-list .title").click();
    await playing(page, "Sunrise");
    await page.waitForFunction(() => document.querySelector("#route").textContent === "Tailscale");
    check("在家的地址断开后自动走 Tailscale，接着放", away.streamRequests.length > 0);

    const closed = await app.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows();
      window.close();
      return { exists: !window.isDestroyed(), visible: window.isVisible() };
    });
    check("关闭窗口只是收到托盘", closed.exists && !closed.visible, JSON.stringify(closed));
    await page.fill("#search", "night");
    await page.waitForTimeout(250);
    await page.evaluate(() => document.querySelector("#play-list").click());
    await playing(page, "Road");
    check("收到托盘后照常放下一首", true);
    await page.waitForTimeout(700);
    await app.close();

    away.closeAllConnections();
    away.close();
    ({ app, page } = await launch());
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Road", null, { timeout: 20000 });
    await playing(page, "Road");
    check("NAS 关着时重新打开，自动接着放已缓存的歌", true);
    await page.locator("#offline").waitFor();
    check("并说明连不上", (await text(page, "#offline-text")).includes("连不上 NAS"));
    home = start(4191);
    await page.click("#offline-retry");
    await page.locator("#offline").waitFor({ state: "hidden" });
    check("NAS 恢复后重试即可", (await text(page, "#route")) === "在家", await text(page, "#route"));
    if (process.env.SHOT) {
      await page.fill("#search", "");
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.env.SHOT });
    }
  } catch (error) {
    check("未完成", false, error.stack);
  }
  await app.close().catch(() => {});
  home.close();
  fs.rmSync(data, { recursive: true, force: true });
  const failed = results.filter((ok) => !ok).length;
  console.log(failed ? `DESKTOP_FAILED ${failed}` : `DESKTOP_OK ${results.length}`);
  process.exit(failed ? 1 : 0);
})();
