// Drives the real PC app against the mock NAS:
//   NODE_PATH=$(npm root -g) xvfb-run -a node test.cjs [path of a built app]
const { _electron } = require("playwright");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Network, findScreens, normalize, neighbours, isTailscaleIp } = require("./network.js");

const { pack, zipped } = require("./pack.js");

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

  check("只在家里的网段找 NAS", neighbours("192.168.1.10").length === 253 && !neighbours("100.64.0.1").length && !neighbours("8.8.8.8").length);

  const places = await findScreens(["8.8.8.8", "::1"], 100);
  check("只在家里的网段找电视和音箱", places.length === 0, places);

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
    // Music of this PC, before there is any NAS.
    const music = path.join(data, "我的 音乐");
    fs.mkdirSync(path.join(music, "粤语歌"), { recursive: true });
    const quiet = (file) => {
      const head = Buffer.from("524946460000000057415645666d74201000000001000100401f0000401f00000100080064617461", "hex");
      const size = Buffer.alloc(4);
      size.writeUInt32LE(320000);
      fs.writeFileSync(path.join(music, file), Buffer.concat([head, size, Buffer.alloc(320000, 128)]));
    };
    quiet("粤语歌/海阔天空-BEYOND.wav");
    quiet("012.体面-于文文#1.wav");
    fs.writeFileSync(path.join(data, "秘密.mp3"), "secret");
    fs.symlinkSync(path.join(data, "秘密.mp3"), path.join(music, "link.mp3"));
    await app.evaluate(({ dialog }, folder) => (dialog.showOpenDialog = async () => ({ filePaths: [folder] })), music);
    await page.click("#login-alone");
    await page.click("#local-folder");
    await toast(page, "加进来 2 首");
    await page.click("#menu [method=dialog] .primary");
    await page.click('button[data-view="songs"]');
    await page.waitForFunction(() => document.querySelector("#count").textContent === "2 首");
    check("不连 NAS：加文件夹，自动分类", (await text(page, "#sorts")).includes("粤语1"), await text(page, "#sorts"));
    await page.locator("#song-list .row", { hasText: "海阔天空" }).locator(".title").click();
    await playing(page, "海阔天空");
    await page.evaluate(() => (document.querySelector("#audio").currentTime = 30));
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 30.1);
    check("本机的歌能放、能拖动", true);
    const read = (file) => page.evaluate((id) => fetch(`/local/file?id=${encodeURIComponent(id)}`).then((answer) => answer.status), file);
    const codes = [await read(path.join(music, "粤语歌/海阔天空-BEYOND.wav")), await read(path.join(data, "秘密.mp3")), await read(path.join(music, "link.mp3")), await read(path.join(music, "../秘密.mp3")), await read("/etc/passwd")];
    check("只能读选中的文件夹", codes.join() === "200,404,404,404,404", codes);
    quiet("粤语歌/喜欢你-BEYOND.wav");
    fs.rmSync(path.join(music, "012.体面-于文文#1.wav"));
    await app.close();
    ({ app, page } = await launch());
    await page.waitForFunction(() => /喜欢你/.test(document.querySelector("#song-list").textContent) && !/体面/.test(document.querySelector("#song-list").textContent));
    check("重新打开会找到新歌，删掉的不再列出", true);
    await page.click("#open-menu");
    await page.click('[data-tab="local"]');
    await page.click("[data-root]");
    await page.locator("[data-root]").waitFor({ state: "detached" });
    await page.click("#menu [method=dialog] .primary");
    await page.waitForFunction(() => document.querySelector("#count").textContent === "0 首");
    check("移除文件夹，文件还在", fs.existsSync(path.join(music, "粤语歌/喜欢你-BEYOND.wav")));
    await page.click("#open-menu");
    await page.click("#logout");

    await page.fill("#username", "demo");
    await page.fill("#password", "demo");
    await page.fill("#address-home", "127.0.0.1:4191");
    await page.fill("#address-away", "127.0.0.1:4192");
    await page.click("#login-submit");
    await page.click('button[data-view="songs"]');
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

    // A new version from the NAS, see update.js
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const offer = (version, change, key = privateKey, shown = publicKey) => {
      const one = pack(version);
      change?.(one);
      const raw = zipped(one);
      home.pcUpdate = {
        raw,
        news: { version, key: shown.export({ format: "der", type: "spki" }).toString("base64"), sign: crypto.sign("sha256", raw, key).toString("base64") }
      };
    };
    const upgrade = () => page.evaluate((address) => window.QnapDesktop.upgrade(address), `/rest/qnapApp.view?kind=pc-update&u=demo&t=${crypto.createHash("md5").update("demoy").digest("hex")}&s=y&get=1`);
    const version = () => page.evaluate(() => window.QnapDesktop.version());
    const again = async (wait = 300) => {
      await page.waitForTimeout(wait);
      await app.close();
      ({ app, page } = await launch());
      await page.waitForFunction(() => window.QnapDesktop);
    };
    const mine = fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim();
    check("电脑版知道自己的版本", (await version()) === mine, await version());
    offer("0.0.1");
    check("旧版不装", (await upgrade()).status === "none");
    const other = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    offer("90.0.1", null, other.privateKey);
    check("签名不对的升级包不装", (await upgrade()).problem === "签名不对");
    offer("90.0.1", (one) => (one.files["../x.js"] = ""));
    check("升级包不能写到别处", (await upgrade()).status === "failed" && !fs.existsSync(path.join(data, "versions", "x.js")));
    offer("90.0.1");
    check("下载新版", (await upgrade()).status === "ready");
    await again();
    check("重新打开后是新版", (await version()) === "90.0.1", await version());
    await page.waitForTimeout(5600); // see start.js: settled
    offer("90.0.2", null, other.privateKey, other.publicKey);
    check("换了 NAS 的签名就不再信", (await upgrade()).status === "stranger");
    offer("90.0.2", (one) => (one.files["main.js"] = Buffer.from("throw new Error('broken')").toString("base64")));
    check("下载坏的新版", (await upgrade()).status === "ready");
    await app.close();
    await _electron.launch({ executablePath: built || require("electron"), args: [...(built ? [] : [__dirname]), "--no-sandbox"], env: { ...process.env, QNAP_MUSIC_DATA: data } }).then((one) => one.close(), () => {});
    await new Promise((resolve) => setTimeout(resolve, 1500));
    check("坏的新版不再用", JSON.parse(fs.readFileSync(path.join(data, "versions", "current.json"))).bad === "90.0.2");

    if (process.env.SHOT) {
      await page.fill("#search", "");
      await page.waitForTimeout(400);
      await page.screenshot({ path: process.env.SHOT });
    }
  } catch (error) {
    check("未完成", false, `${error.stack} ${await page.evaluate(() => [...document.querySelectorAll("#count, #toast, #login-error, #offline-text, #song-list b, #active-filters")].map((e) => e.textContent).join("; ")).catch(() => "")}`);
  }
  await app.close().catch(() => {});
  home.close();
  fs.rmSync(data, { recursive: true, force: true });
  const failed = results.filter((ok) => !ok).length;
  console.log(failed ? `DESKTOP_FAILED ${failed}` : `DESKTOP_OK ${results.length}`);
  process.exit(failed ? 1 : 0);
})();
