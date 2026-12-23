// Browser tests of the player against a mock Subsonic server (no NAS needed).
import { createRequire } from "node:module";
import { startMockSubsonic } from "./mock-subsonic.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  args: ["--autoplay-policy=no-user-gesture-required"]
});

const EXTRA = 3000; // several pages of 1000
const results = [];
const check = (name, ok, detail = "") =>
  results.push({ name, status: ok ? "PASS" : "FAIL", ...(ok ? {} : { detail: String(detail) }) });

// Each group has its own server and browser context, so groups run in parallel.
async function group(name, port, contextOptions, run) {
  const server = startMockSubsonic(port, { extraSongs: EXTRA });
  const context = await browser.newContext({ viewport: { width: 1366, height: 800 }, ...contextOptions });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const t = {
    server,
    context,
    page,
    text: (selector) => page.locator(selector).textContent(),
    titles: () => page.locator("#song-list .title b").allTextContents(),
    row: (title) => page.locator("#song-list .row").filter({ has: page.locator("b", { hasText: title }) }),
    count: (expected) =>
      page.waitForFunction((value) => document.querySelector("#count").textContent === value, expected),
    playing: (title) =>
      page.waitForFunction(
        (value) =>
          document.querySelector("#player-title").textContent === value &&
          document.querySelector("#audio").currentTime > 0.05,
        title
      ),
    search: async (value, expected) => {
      await page.fill("#search", value);
      await page.waitForTimeout(250); // typing delay before the list updates
      await t.count(expected);
    },
    login: async ({ user = "demo", password = "demo", remember = true } = {}) => {
      await page.fill("#username", user);
      await page.fill("#password", password);
      await page.setChecked("#remember-login", remember);
      await page.click("#login-submit");
    },
    ready: () => t.count("3,007 首"),
    fits: () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  };
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await run(t);
  } catch (error) {
    check(`${name}：未完成`, false, error.stack);
  }
  check(`${name}：没有脚本错误`, !errors.length, errors.join("\n"));
  await context.close();
  server.close();
}

const account = (t) => t.page.evaluate(() => JSON.parse(localStorage.getItem("qmp.session")));

await Promise.all([
  group("登录", 4175, {}, async (t) => {
    const { page } = t;
    check("服务器地址默认同源", (await page.inputValue("#server-url")).startsWith("http://127.0.0.1:4175"));
    await t.login({ password: "wrong" });
    await page.locator("#login-error").waitFor();
    check(
      "密码错误时提示并留在登录页",
      (await t.text("#login-error")).includes("密码错误") && (await page.locator("#app-view").isHidden())
    );
    await page.click("summary");
    await page.fill("#server-url", "notaurl");
    await t.login();
    await page.waitForTimeout(200);
    check("非法服务器地址不会进入", await page.locator("#app-view").isHidden());
    await page.fill("#server-url", "http://127.0.0.1:4175");
    await t.login({ remember: false });
    await t.ready();
    check("不勾选保持登录时不保存令牌", (await account(t)) === null);
    await page.reload();
    await page.locator("#login-view").waitFor();
    check(
      "刷新后保留用户名、不保留密码",
      (await page.inputValue("#username")) === "demo" && (await page.inputValue("#password")) === ""
    );
    await t.login();
    await t.ready();
    const saved = await account(t);
    check(
      "保持登录只保存令牌，不保存密码",
      saved.token.length === 32 &&
        Object.entries(saved).every(([key, value]) => key === "username" || value !== "demo"),
      JSON.stringify(saved)
    );

    await page.reload();
    await t.ready();
    const before = t.server.requests.filter((r) => r.method === "search3").length;
    await page.reload();
    await t.ready();
    await page.waitForTimeout(200);
    check(
      "再次打开时用缓存的列表，不重新下载",
      t.server.requests.filter((r) => r.method === "search3").length === before
    );

    await page.click("#open-menu");
    await page.click("#refresh");
    await t.count("3,008 首");
    check("更新曲库后新歌排在最前", (await t.titles())[0] === "Fresh Upload", await t.titles());

    await t.row("Fresh Upload").locator(".title").click();
    await t.playing("Fresh Upload");
    await page.click("#open-menu");
    await page.click("#logout");
    check(
      "退出后清除令牌、播放器和缓存",
      (await account(t)) === null &&
        (await page.locator("#player").isHidden()) &&
        (await page.evaluate(() => document.querySelector("#audio").paused))
    );
    await page.evaluate(() =>
      localStorage.setItem(
        "qmp.session",
        JSON.stringify({ server: location.origin, username: "demo", token: "0".repeat(32), salt: "x" })
      )
    );
    await page.reload();
    await page.locator("#login-error").waitFor();
    check(
      "失效令牌自动清除并提示",
      (await account(t)) === null && (await t.text("#login-error")).includes("自动登录失败")
    );
  }),

  group("列表", 4176, {}, async (t) => {
    const { page } = t;
    await t.login();
    await t.ready();
    check("登录后直接列出全部歌曲", (await t.titles()).length > 10);
    check("长列表只渲染可见的行", (await page.locator("#song-list .row").count()) < 60);
    await page.locator("#song-list").evaluate((list) => (list.scrollTop = list.scrollHeight));
    await page.waitForFunction(() => document.querySelector('#song-list [data-i="3006"]'));
    check("能滚动到最后一首", true);

    const facet = (name) => page.locator("#facet-list .title").filter({ hasText: name });
    await page.fill("#facet-search", "Test Artist");
    await facet("Test Artist").first().click();
    await t.count("3 首");
    check("点歌手直接显示该歌手的歌（含合唱）", (await t.titles()).join() === "Sunrise,Lights,Road", await t.titles());
    await page.click('[data-facet="genre"]');
    check(
      "其他分类只列出剩余的选项和数量",
      (await page.locator("#facet-list .row").allInnerTexts()).map((s) => s.replace(/\s+/g, "")).join() === "Pop2,Rock1"
    );
    await facet("Rock").click();
    await t.count("1 首");
    check("歌手和类型可以叠加", (await t.titles()).join() === "Sunrise");
    await page.locator("#facet-list input").first().click();
    await t.count("3 首");
    check("同一分类可以多选", (await page.locator("#active-filters button").count()) === 4);
    await page.click("[data-clear]");
    await t.ready();
    check("清除筛选后恢复全部", await page.locator("#active-filters").isHidden());
    await page.click('#facet-tabs [data-facet="year"]');
    await facet("1990").click();
    await t.count("1 首");
    check("按年代筛选", (await t.titles()).join() === "Sunrise");
    await facet("1990").click();
    await t.ready();

    await t.search("night test", "2 首");
    check("搜索同时匹配歌手和专辑", (await t.titles()).join() === "Lights,Road");
    await t.row("Lights").locator('[data-facet="album"]').click();
    check("点歌曲行里的专辑名即可筛选", (await t.text("#active-filters")).includes("Night Drive"));
    await page.click("[data-clear]");
    await t.search("没有这首歌", "0 首");
    check("无结果时有提示且按钮停用", await page.locator("#play-list").isDisabled());
    await t.search("<img", "1 首");
    check("歌名里的特殊字符按文字显示", (await page.locator("#song-list img").count()) === 0);
    await t.search("bulk", "3,000 首");
    await page.click('.columns [data-sort="title"]');
    const up = (await t.titles())[0];
    await page.click('.columns [data-sort="title"]');
    check("点列标题排序，再点反向", up === "Bulk 0" && (await t.titles())[0] === "Bulk 2999", up);
  }),

  group("批量", 4177, {}, async (t) => {
    const { page } = t;
    await t.login();
    await t.ready();
    await page.click("#select-all");
    await t.count("已选 3,007 / 3,007 首");
    check("全选选中列表里的所有歌", (await t.text("#play-list")).trim() === "播放所选");
    await page.click("#select-all");
    await t.ready();
    check("再点一次取消全选", true);

    await t.search("bulk", "3,000 首");
    const box = (i) => page.locator("#song-list .tick input").nth(i);
    await box(1).click();
    await box(5).click({ modifiers: ["Shift"] });
    await t.count("已选 5 / 3,000 首");
    check("Shift 点击连选", true);
    await t.search("night", "已选 5 / 2 首");
    await page.click("#select-all");
    await t.count("已选 7 / 2 首");
    check("换筛选条件后保留已选", true);
    await page.click("#play-list");
    await page.click("#open-queue");
    check("播放所选只放选中的歌", (await t.text("#queue-count")) === "7 首", await t.text("#queue-count"));
    await page.locator('#queue-list [data-act="remove"]').last().click();
    check("可从队列移除", (await t.text("#queue-count")) === "6 首");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await t.count("2 首");

    await t.row("Lights").locator(".title").click();
    await t.playing("Lights");
    await page.click("#open-queue");
    check("点一首歌播放并把列表作为队列", (await t.text("#queue-count")) === "2 首");
    await page.click("#queue-close");
    await t.search("sunrise", "1 首");
    await box(0).click();
    await page.click("#play-next");
    await page.click("#next");
    await t.playing("Sunrise");
    check("下一首播放插到当前歌曲之后", true);
    await t.search("lossless", "1 首");
    await box(0).click();
    await page.click("#add-queue");
    await page.click("#open-queue");
    const queue = await page.locator("#queue-list b").allTextContents();
    check("加入队列放在末尾", queue.join() === "Lights,Sunrise,Road,Lossless Ape", queue);
    await page.click("#queue-clear");
    check("清空队列后关闭播放器", await page.locator("#player").isHidden());

    await t.search("night", "2 首");
    await page.click("#select-all");
    await page.click("#star-selection");
    await page.fill("#search", "");
    await page.click("#only-starred");
    await t.count("2 首");
    check("批量收藏并按收藏筛选", t.server.starred.size === 2);
    await t.row("Road").locator('[data-act="star"]').click();
    await t.count("1 首");
    check("取消单首收藏", !t.server.starred.has("song-2"));
    await page.click("#only-starred");
    await page.click("#shuffle-list");
    await page.click("#open-queue");
    const mixed = await page.locator("#queue-list b").allTextContents();
    check(
      "随机播放打乱全部歌曲",
      (await t.text("#queue-count")) === "3,007 首" && mixed.join() !== (await t.titles()).join()
    );
  }),

  group("播放", 4178, {}, async (t) => {
    const { page, server } = t;
    await t.login();
    await t.ready();
    await page.click("#open-menu");
    await page.selectOption("#quality", "128");
    await page.click("#menu .primary");
    await t.search("night", "2 首");
    await page.click("#play-list");
    await t.playing("Lights");
    await t.playing("Road");
    check("播完自动放下一首", true);
    const streams = (id) => server.streamRequests.filter((r) => r.id === id);
    check(
      "限制 128k：高码率转码，低码率放原文件",
      streams("song-1").every((r) => r.format === "mp3" && r.maxBitRate === "128") &&
        streams("song-2").every((r) => !r.format),
      JSON.stringify(server.streamRequests)
    );
    await page.waitForFunction(() => document.querySelector("#play").getAttribute("aria-label") === "播放");
    check("队列放完后停止", (await t.text("#player-title")) === "Road");
    const plays = server.requests.filter((r) => r.method === "scrobble" && r.id === "song-1");
    check(
      "上报正在播放，过半后只计一次播放",
      plays.some((r) => r.submission === "false") && plays.filter((r) => r.submission === "true").length === 1
    );
    await page.click("#repeat");
    await page.click("#play");
    await t.playing("Lights");
    check("列表循环回到第一首", true);

    await page.click("#open-menu");
    await page.selectOption("#quality", "0");
    await page.click("#menu .primary");
    server.streamRequests.length = 0;
    await t.search("lossless", "1 首");
    await page.click("#play-list");
    await t.playing("Lossless Ape");
    check("浏览器不支持的格式直接请求转码", streams("song-ape").every((r) => r.format === "mp3"));
    await page.locator("#seek").evaluate((el) => {
      el.value = "500";
      el.dispatchEvent(new Event("input"));
      el.dispatchEvent(new Event("change"));
    });
    await page.waitForFunction(() => document.querySelector("#time").textContent.startsWith("0:3"));
    check("转码歌曲可拖动进度", streams("song-ape").some((r) => r.timeOffset === "30"));
    await page.click("#play");
    check("可以暂停", await page.evaluate(() => document.querySelector("#audio").paused));

    await page.waitForTimeout(700); // the queue is saved shortly after a change
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Lossless Ape");
    check(
      "再次打开时恢复上次的歌和位置，等待播放",
      /^0:3/.test(await t.text("#time")) && (await page.evaluate(() => document.querySelector("#audio").paused)),
      await t.text("#time")
    );

    await t.search("broken", "1 首");
    await page.click("#play-list");
    await t.playing("Broken Original");
    check(
      "原文件解码失败时改用转码",
      !streams("song-broken")[0].format && streams("song-broken").some((r) => r.format === "mp3")
    );
    await t.search("dead", "1 首");
    await page.locator("#song-list .tick input").click();
    await t.search("sunrise", "已选 1 / 1 首");
    await page.locator("#song-list .tick input").click();
    await page.click('.columns [data-sort="artist"]'); // Format Artist first, then Second
    await page.fill("#search", "");
    await t.count("已选 2 / 3,007 首");
    await page.click("#play-list");
    await t.playing("Sunrise");
    check("坏文件提示并跳到下一首", (await t.text("#toast")).includes("Dead File"));
  }),

  group("手机", 4179, { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page } = t;
    check("登录页无横向滚动", await t.fits());
    await t.login();
    await t.ready();
    await page.locator('#facet-tabs [data-facet="artist"]').tap();
    await page.fill("#facet-search", "Test Artist");
    await page.locator("#facet-list .title").first().tap();
    await t.count("3 首");
    check("选歌手后面板自动收起并显示歌曲", !(await page.locator("#facet-panel.open").count()));
    await page.locator("#select-all").tap();
    check("选择状态无横向滚动", await t.fits());
    await page.locator("#play-list").tap();
    await t.playing("Sunrise");
    await page.locator("#next").tap();
    await t.playing("Lights");
    check("播放条无横向滚动", await t.fits());
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await t.context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#offline").waitFor();
    check(
      "断网时仍能打开并浏览列表，且说明原因",
      (await t.text("#offline-text")).includes("Tailscale") && (await t.text("#count")) === "3,007 首"
    );
    check("提示条无横向滚动", await t.fits());
    await t.context.setOffline(false);
    await page.locator("#offline-retry").tap();
    await page.locator("#offline").waitFor({ state: "hidden" });
    check("恢复网络后重试即可", true);
  }),

  group("缓存", 4181, { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page, server } = t;
    const toast = (text) =>
      page.waitForFunction((value) => document.querySelector("#toast").textContent.includes(value), text);
    const downloads = (id) => server.streamRequests.filter((r) => r.id === id).length;
    await t.login();
    await t.ready();
    await t.search("format artist", "3 首");
    await page.locator("#select-all").tap();
    check("选中后可以缓存，按钮不撑宽页面", (await page.locator("#save-selection").isVisible()) && (await t.fits()));
    await page.locator("#save-selection").tap();
    await toast("已缓存 2 首。1 首没有成功。");
    check(
      "浏览器放不了的格式缓存成 mp3",
      server.streamRequests.filter((r) => r.id === "song-ape").every((r) => r.format === "mp3" && r.maxBitRate === "320")
    );
    await t.search("night", "2 首");
    await page.locator("#select-all").tap();
    await page.locator("#save-selection").tap();
    await toast("已缓存 2 首");
    await page.fill("#search", "");
    await page.locator("#only-saved").tap();
    await t.count("4 首");
    check("只看已缓存的歌，并有标记", (await page.locator("#song-list .saved").count()) === 4);

    await t.search("night", "2 首");
    server.streamRequests.length = 0;
    await page.locator("#play-list").tap();
    await t.playing("Lights");
    await t.playing("Road");
    check("已缓存的歌从本机播放，不再下载", server.streamRequests.length === 0, JSON.stringify(server.streamRequests));
    await page.fill("#search", "");
    await page.locator("#only-saved").tap();
    await t.ready();

    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await page.waitForTimeout(700);
    await t.context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#offline-saved").tap();
    await t.count("4 首");
    check("断网重开后能只看已缓存", await t.fits());
    await t.search("lights", "1 首");
    await page.locator("#song-list .title").tap();
    await t.playing("Lights");
    check("断网时能放已缓存的歌", true);
    await page.fill("#search", "");
    await page.locator("#only-saved").tap();
    await t.search("test artist", "3 首");
    await page.selectOption("#sort", "duration");
    await page.locator("#song-list .title").filter({ hasText: "Sunrise" }).tap();
    await page.waitForFunction(() => /先放已缓存|后面没有已缓存/.test(document.querySelector("#toast").textContent));
    check("断网时没缓存的歌会跳到已缓存的", true);
    await t.context.setOffline(false);
    await page.locator("#offline-retry").tap();
    await page.locator("#offline").waitFor({ state: "hidden" });

    await t.search("lights", "1 首");
    await page.locator("#select-all").tap();
    check("选中的都已缓存时按钮变成删除", (await t.text("#save-selection")) === "删除缓存");
    await page.locator("#save-selection").tap();
    await toast("已删除 1 首");
    check("删除后标记消失", (await page.locator("#song-list .saved").count()) === 0);

    // 3,000 songs without a known bitrate look like lossless files.
    server.streamDelay = 300;
    await t.search("bulk", "3,000 首");
    await page.locator("#select-all").tap();
    await page.locator("#save-selection").tap();
    await page.locator("#saving").waitFor();
    check("缓存时显示进度", (await t.text("#saving-text")).includes("/ 3,000 首") && (await t.fits()));
    await page.locator("#saving-stop").tap();
    await page.locator("#saving").waitFor({ state: "hidden" });
    await page.waitForTimeout(500);
    const after = server.streamRequests.length;
    await page.waitForTimeout(500);
    check("可以停止缓存", server.streamRequests.length === after);

    await t.search("bulk", "3,000 首");
    await page.locator("#select-all").tap();
    await page.locator("#save-selection").tap();
    await page.locator("#saving").waitFor();
    await page.waitForTimeout(400);
    await page.reload();
    await page.locator("#saving").waitFor();
    check("中途关掉页面，下次接着缓存", /\/ 2,9\d\d 首/.test(await t.text("#saving-text")), await t.text("#saving-text"));

    await page.locator("#open-menu").tap();
    check("设置里显示缓存了多少", /已缓存 \d+ 首 · \d+ MB/.test(await t.text("#saved-status")), await t.text("#saved-status"));
    await page.locator("#saved-clear").tap();
    await page.locator("#saved-clear").tap();
    await toast("本机缓存已删除");
    await page.locator("#menu .primary").tap();
    check("删除缓存要点两次确认，删完清零", (await t.text("#saved-status")).includes("还没有") );
    check("设置页无横向滚动（缓存）", await t.fits());
  }),

  group("安卓 App", 4180, { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page } = t;
    await t.context.addInitScript({ path: new URL("./fake-phone.js", import.meta.url).pathname });
    await page.reload();
    const calls = (name) =>
      page.evaluate((n) => window.fakePhone.calls.filter((c) => c[0] === n).map((c) => c.slice(1)), name);
    const shows = (title, button) =>
      page.waitForFunction(
        ([a, b]) =>
          document.querySelector("#player-title").textContent === a &&
          document.querySelector("#play").getAttribute("aria-label") === b,
        [title, button]
      );
    await t.login();
    await page.locator("#login-error").waitFor();
    check("App 登录要求填 NAS 地址", (await t.text("#login-error")).includes("至少填一个"));
    await page.fill("#address-home", "坏地址");
    await t.login();
    await page.waitForFunction(() => document.querySelector("#login-error").textContent.includes("在家的地址不对"));
    check("地址写错时说明是哪一个", true);
    await page.fill("#address-home", "192.168.1.10");
    await page.fill("#address-away", "100.81.34.58");
    check("App 登录页无横向滚动", await t.fits());
    await t.login();
    await t.ready();
    check("令牌交给手机，密码不交", !JSON.stringify(await calls("setAuth")).includes("demo\",\"demo"));

    await t.search("night", "2 首");
    await page.locator("#play-list").tap();
    await shows("Lights", "暂停");
    const [[queue, index]] = await calls("setQueue");
    check("播放时把整个队列交给手机", JSON.parse(queue).length === 2 && index === 0, queue);
    await page.evaluate(() => window.fakePhone.advance());
    await shows("Road", "暂停");
    check("手机在后台切歌后界面跟着变", true);
    await page.evaluate(() => window.fakePhone.stale());
    await page.waitForTimeout(100);
    check("过期的状态不会让界面跳回去", (await t.text("#player-title")) === "Road");
    check("切歌不重复发送队列", (await calls("setQueue")).length === 1);
    await page.locator("#play").tap();
    await shows("Road", "播放");
    check("界面可以暂停手机播放", (await calls("pause")).length === 1);

    await page.locator("#shuffle").tap();
    await page.reload();
    await shows("Road", "暂停");
    check("重新打开 App 自动接着放", (await calls("play")).length === 1);
    check("重新打开 App 记得随机开关", (await page.getAttribute("#shuffle", "aria-pressed")) === "true");
    await page.locator("#open-menu").tap();
    check("设置里显示两个地址的状态", /使用中 · 5 毫秒/.test(await t.text("#route-home")) && (await t.text("#route-away")) === "连不上");
    await page.locator("#autoplay").uncheck();
    check("设置页无横向滚动", await t.fits());
    check("返回键先关闭设置", (await page.evaluate(() => window.qnapBack())) && !(await page.evaluate(() => window.qnapBack())));
    await page.reload();
    await shows("Road", "播放");
    await page.waitForTimeout(200);
    check("关闭自动播放后只恢复不出声", !(await calls("play")).length);

    await t.search("night", "2 首");
    await page.locator("#select-all").tap();
    await page.locator("#save-selection").tap();
    await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("已缓存 2 首"));
    const [[songs, rate]] = await calls("save");
    check("App 里由手机下载缓存", JSON.parse(songs).length === 2 && rate === 320);
    await page.locator("#select-all").tap();
    check("App 选中后按钮不撑宽页面", await t.fits());
    await page.locator("#save-on-watch").tap();
    await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("已发给手表"));
    check("App 里可以把选中的歌发到手表", JSON.parse((await calls("saveOnWatch"))[0][0]).length === 2);
    await page.locator("#only-saved").tap();
    await t.count("2 首");
    check("App 里可只看已缓存", (await page.locator("#song-list .saved").count()) === 2);

    await page.evaluate(() => window.fakePhone.network({ active: "none" }));
    await page.locator("#offline-tailscale").tap();
    check("连不上时可一键打开 Tailscale", (await calls("openTailscale")).length === 1);
    await page.evaluate(() => window.fakePhone.network({ active: "away" }));
    await page.locator("#offline").waitFor({ state: "hidden" });
    check("换到 Tailscale 后提示自动消失", (await t.text("#route")) === "Tailscale");
    await page.locator("#open-menu").tap();
    await page.locator("#logout").tap();
    check("退出时手机也停止并清除账号", (await calls("logout")).length === 1 && (await calls("clearSaved")).length === 1);
  })
]);

await browser.close();
const failed = results.filter((r) => r.status === "FAIL");
console.log(JSON.stringify({ result: failed.length ? "PLAYER_FAILED" : "PLAYER_OK", passed: results.length - failed.length, failed }, null, 2));
if (failed.length) process.exit(1);
