// Browser tests of the player against a mock Subsonic server (no NAS needed).
import { findSongs } from "../web/import.js";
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

// Each group has its own server and browser context, so groups run in parallel,
// but only a few at a time: the pages also play music, which needs its moment.
let running = 0;
const waiting = [];
async function group(name, port, { mock, ...contextOptions }, run) {
  if (process.env.ONLY && !process.env.ONLY.split(",").includes(name)) return; // a few groups, while working on them
  if (running >= 5) await new Promise((resolve) => waiting.push(resolve));
  else running += 1;
  // Songs long enough not to end while a check is still looking; see t.finish.
  const server = startMockSubsonic(port, { extraSongs: EXTRA, seconds: 20, ...mock });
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
    // Opens a page of the settings, from wherever it is.
    menu: async (name) => {
      if (!(await page.locator("#menu").isVisible())) await page.click("#open-menu");
      if (await page.locator("#menu-back").isVisible()) await page.click("#menu-back");
      if (name) await page.click(`[data-tab="${name}"]`);
    },
    more: async (button) => {
      await page.click("#more-actions summary");
      await page.click(button);
    },
    picking: async () => {
      if (!(await page.locator(".songs.picking").count())) await page.click("#select-mode");
    },
    all: async () => {
      await t.picking();
      await page.click("#select-all");
    },
    pick: async (i) => {
      await t.picking();
      await page.locator("#song-list .tick").nth(i).click();
    },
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
      if (user === "demo" && password === "demo") {
        await page.locator('[data-view="songs"]').click({ timeout: 3000 }).catch(() => {}); // rejected addresses stay on the login page
      }
    },
    view: (name) => page.click(`[data-view="${name}"]`),
    finish: () => page.evaluate(() => {
      const audio = document.querySelector("#audio");
      audio.currentTime = audio.duration - 0.3;
    }),
    toast: (value) =>
      page.waitForFunction((text) => document.querySelector("#toast").textContent.includes(text), value),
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
  if (waiting.length) waiting.shift()();
  else running -= 1;
}

// A quiet WAV file of 40 seconds, with names in it.
function sound(name, names = {}) {
  const chunk = (id, body) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, "latin1");
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
  };
  const format = Buffer.alloc(16);
  [1, 1].forEach((value, i) => format.writeUInt16LE(value, i * 2));
  [8000, 8000].forEach((value, i) => format.writeUInt32LE(value, 4 + i * 4));
  [1, 8].forEach((value, i) => format.writeUInt16LE(value, 12 + i * 2));
  const list = Buffer.concat([Buffer.from("INFO"), ...Object.entries(names).map(([key, value]) => chunk(key, Buffer.from(`${value}\0`)))]);
  const body = Buffer.concat([Buffer.from("WAVE"), chunk("fmt ", format), chunk("LIST", list), chunk("data", Buffer.alloc(320000, 128))]);
  return { name, mimeType: "audio/wav", buffer: chunk("RIFF", body) };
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
    await page.waitForFunction(() => document.querySelector('#song-list [data-i="99"]'));
    check("能滚动到这一页的最后一首", true);

    const facet = (name) => page.locator("#tiles .title").filter({ hasText: name });
    const chip = (name) => page.locator("#sorts button").filter({ hasText: name });
    await page.click('#facet-tabs [data-facet="artist"]');
    check("歌手是一页头像，侧栏收起", (await page.locator("#song-list").isHidden()) && (await page.locator("#facet-panel").isHidden()) && (await page.locator("#tiles .round").count()) > 5);
    await page.fill("#wall-search", "Test Artist");
    await facet("Test Artist").first().click();
    await t.count("3 首");
    check("点开写着歌手名和专辑数", (await t.text("#opened")).includes("Test Artist") && (await t.text("#opened")).includes("专辑 2"), await t.text("#opened"));
    await page.click('#opened [data-act="albums"]');
    check("能看歌手的专辑", (await page.locator("#tiles .title b").allTextContents()).join() === "Night Drive,Morning Light", await page.locator("#tiles .title b").allTextContents());
    await facet("Night Drive").click();
    await t.count("2 首");
    check("点专辑按曲目顺序列出，写着歌手", (await t.titles()).join() === "Lights,Road" && (await t.text("#opened p")).startsWith("Test Artist"), await t.text("#opened"));
    await page.click('#opened [data-act="back"]');
    check("返回到歌手的专辑", (await page.locator("#tiles .tile").count()) === 2);
    await page.click('#opened [data-act="back"]');
    check("再返回到找歌手的那一页", (await page.inputValue("#wall-search")) === "Test Artist" && (await page.locator("#tiles").isVisible()));
    await facet("Test Artist").first().click();
    await t.count("3 首");
    check("点歌手直接显示该歌手的歌（含合唱）", (await t.titles()).join() === "Sunrise,Lights,Road", await t.titles());
    await page.click('#facet-tabs [data-facet="sorts"]');
    check("换一类重新选：别的分类照总数列", (await t.text("#sorts")).includes("Rock"));
    await page.click("#facet-stack");
    await page.click('#facet-tabs [data-facet="artist"]');
    await page.fill("#wall-search", "Test Artist");
    await facet("Test Artist").first().click();
    await t.count("3 首");
    await page.click('#facet-tabs [data-facet="sorts"]');
    check(
      "叠加条件时只列出剩余的选项和数量",
      (await page.locator('#sorts [data-facet="genre"]').allInnerTexts()).map((s) => s.replace(/\s+/g, "")).join() === "Pop2,Rock1"
    );
    await chip("Rock").click();
    await t.count("1 首");
    check("歌手和类型可以叠加", (await t.titles()).join() === "Sunrise");
    await chip("Pop").click();
    await t.count("3 首");
    check("同一分类可以多选", (await page.locator("#active-filters button").count()) === 3 && (await page.locator("#opened").isVisible()));
    await page.click("#facet-stack");
    await page.click("[data-clear]");
    await t.ready();
    check("清除筛选后恢复全部", await page.locator("#active-filters").isHidden());
    await chip("1990").click();
    await t.count("1 首");
    check("按年代筛选", (await t.titles()).join() === "Sunrise");
    await chip("Rock").click();
    check("不叠加时换一类就重新选", (await page.locator("#active-filters button").count()) === 2 && (await t.text("#active-filters")).includes("Rock"));
    const some = Number((await t.text("#count")).match(/\d+/)[0]);
    await chip("Pop").click();
    await page.waitForFunction((n) => Number(document.querySelector("#count").textContent.replace(/\D/g, "")) > n, some);
    check("同类再选一个，歌变多", (await page.locator("#active-filters button").count()) === 3);
    await page.click('#facet-tabs [data-facet="artist"]');
    await page.fill("#wall-search", "Artist");
    await page.click("#wall-many");
    await page.locator("#tiles .title").nth(0).click();
    await page.locator("#tiles .title").nth(1).click();
    await page.click("#wall-go");
    check("可以选几位歌手一起看", (await page.locator("#active-filters button").count()) === 3);
    await page.click('#facet-tabs [data-facet="album"]');
    await page.selectOption("#wall-sort", "name");
    const names = await page.locator("#tiles .title b").allTextContents();
    check("专辑可以按名字排", names[0] === [...names].sort((a, b) => new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" }).compare(a, b))[0], names.slice(0, 4));
    await page.click('#facet-tabs [data-facet="sorts"]');
    await t.ready();
    const every = () => page.getAttribute("#show-all", "aria-pressed");
    check("回到“分类”：不带歌手，第一项“全部”亮着", (await page.locator("#sorts button").first().getAttribute("id")) === "show-all" && (await every()) === "true" && (await page.getAttribute('#facet-tabs [data-facet="artist"]', "aria-pressed")) === "false");
    await chip("Rock").click();
    await t.count("1 首");
    check("选了分类，“全部”就不亮", (await every()) === "false");
    await page.click("#show-all");
    await t.ready();
    check("点“全部”清掉条件", (await every()) === "true" && (await page.locator("#sorts [aria-pressed=true]").count()) === 1);

    await t.search("night test", "2 首");
    check("搜索同时匹配歌手和专辑", (await t.titles()).join() === "Lights,Road");
    await t.row("Lights").locator('[data-facet="album"]').click();
    check("点歌曲行里的专辑名即可筛选", (await t.text("#opened h2")) === "Night Drive");
    await page.keyboard.press("Escape");
    check("返回到刚才的搜索结果", (await page.inputValue("#search")) === "night test" && (await t.titles()).join() === "Lights,Road");
    await t.search("没有这首歌", "0 首");
    check("无结果时有提示且按钮停用", await page.locator("#play-list").isDisabled());
    await t.search("<img", "1 首");
    check("歌名里的特殊字符按文字显示", (await page.locator('#song-list img[src="x"]').count()) === 0);
    await t.search("bulk", "3,000 首");
    await page.click('.columns [data-sort="title"]');
    const up = (await t.titles())[0];
    await page.click('.columns [data-sort="title"]');
    check("点列标题排序，再点反向", up === "Bulk 0" && (await t.titles())[0] === "Bulk 2999", up);
  }),

  group("整理", 4184, { mock: { tidy: true } }, async (t) => {
    const { page } = t;
    await t.login();
    await t.count("3,010 首");
    const chip = (name) => page.locator("#sorts button").filter({ hasText: name });
    t.server.version = "1.0.1";
    const look = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await look();
    await page.locator("#upgrade-bar").waitFor();
    await page.waitForTimeout(300);
    check("开着的网页发现升级，正在用时只提示", (await t.text("#count")) === "3,010 首" && (await t.text("#upgrade-text")).includes("播放器升级了"));
    await page.click("#upgrade-later");
    await look();
    await page.waitForTimeout(300);
    check("“以后再说”一天内不再提示", await page.locator("#upgrade-bar").isHidden());
    await page.evaluate(() => { const now = Date.now.bind(Date); Date.now = () => now() + 600_000; window.before = true; });
    await look();
    await page.waitForFunction(() => !window.before);
    await t.count("3,010 首");
    check("没人用时自己刷新，不用重新登录", true);
    check("“全部”是“内容”里的第一项", await page.evaluate(() => document.querySelector("#sorts h3").textContent === "内容" && document.querySelector("#sorts h3 + div").firstElementChild.id === "show-all"));
    check("一打开就停在“分类”里的“全部”", (await page.getAttribute("#show-all", "aria-pressed")) === "true" && (await page.getAttribute('#facet-tabs [data-facet="sorts"]', "aria-pressed")) === "true");
    check("串烧和重复的歌平时不列出", (await t.text("#sorts")).includes("串烧1"));
    await chip("串烧").click();
    await t.count("1 首");
    check("点“串烧”就能看到", (await t.titles()).join() === "劲爆串烧");
    await page.click("#show-all");
    await t.count("3,010 首");
    await page.click("#facet-stack");
    await chip("华语").click();
    await chip("民谣").click();
    await t.count("1 首");
    check("语种和风格可以叠加", (await t.titles()).join() === "成都");
    await page.click("#facet-stack");
    await page.click("[data-clear]");
    await t.search("劲爆串烧", "1 首");
    check("搜索不受内容分类限制", true);
    await t.search("晴天", "1 首");
    await t.menu("folders");
    await t.menu("info");
    check("设置里说明整理结果", (await t.text("#tidy-status")).includes("认出 3 首的歌手"));
    await t.menu("look");
    await page.selectOption("#copies", "all");
    await page.click("#menu [method=dialog] .primary");
    await t.count("2 首");
    check("可以显示重复的歌", true);

    await t.menu("folders");
    check("设置里列出音乐目录", (await t.text("#folder-list")).includes("/share/Music · 3,012 首"));
    check("音乐目录里也列出回收文件夹", (await t.text("#folder-bin")).includes("/share/Music/重复歌曲回收"));
    await page.click("#folder-add");
    await page.click('[data-go="Download"]');
    await page.locator("#folder-browser", { hasText: "这一层有 4 首歌" }).waitFor();
    check("点选后地址跟着变", (await page.inputValue("#folder-browser input")) === "/share/Download");
    await page.click("#folder-browser [type=submit]");
    const added = page.locator("#folder-list .setting", { hasText: "Download" });
    await added.waitFor();
    check("可以点选添加目录", (await added.locator("button").allInnerTexts()).join() === "改名,停用,移除");
    await page.click("#folder-add");
    await page.fill("#folder-browser input", "/share/Books");
    await page.press("#folder-browser input", "Enter");
    const byHand = page.locator("#folder-list .setting", { hasText: "Books" });
    await byHand.waitFor();
    check("可以输入地址添加目录", await page.locator("#folder-browser").isHidden());
    await byHand.locator('[data-act="remove-folder"]').click();
    await byHand.locator('[data-act="remove-folder"]').click();
    await byHand.waitFor({ state: "detached" });
    await added.locator("button", { hasText: "改名" }).click();
    await page.fill("#folder-list input", "下载的歌");
    await page.click("#folder-list form .primary");
    await page.locator("#folder-list .setting", { hasText: "下载的歌" }).waitFor();
    check("目录可以改名", true);
    await page.click('[data-act="off"][data-value="/host/Download"]');
    await page.click('[data-act="on"][data-value="/host/Download"]');
    await page.click('[data-act="remove-folder"]');
    check("移除目录要点两次", await page.locator("#folder-list .setting", { hasText: "下载的歌" }).isVisible());
    await page.setViewportSize({ width: 360, height: 740 });
    check("手机上目录设置不超宽", await t.fits());

    // 清理重复
    await t.menu("clean");
    await page.locator("#clean-auto").waitFor();
    check("自动清理默认开着，写着上次的结果", (await page.isChecked("#clean-auto")) && (await t.text("#clean-auto-text")).includes("移走了 3 首"));
    check("要自己挑的先收着", await page.locator("#clean-list").isHidden());
    await page.click("#clean-now");
    await page.waitForFunction(() => /移走了 1 首/.test(document.querySelector("#clean-said").textContent));
    check("可以马上自动清理一次", true);
    await page.uncheck("#clean-auto");
    await t.toast("已关掉");
    await t.menu("clean");
    await page.waitForFunction(() => !document.querySelector("#clean-auto").checked);
    check("关掉后记在 NAS 上", t.server.requests.some((r) => r.do === "copies-auto-off"));
    await page.click("#clean-by-hand summary");
    await page.click('#clean-find [data-act="find"]');
    await page.locator('#clean-find [data-act="stop"]').waitFor();
    const same = page.locator('#clean-find [data-act="same"]');
    await same.waitFor();
    check("找完全一样的文件有进度和结果", (await t.text("#clean-same")).startsWith("2 个文件"));
    await same.click();
    check("清理要点两次", (await same.innerText()) === "确定清理" && !t.server.requests.some((r) => r.do === "copies-same"));
    const groups = page.locator("#clean-list .copies");
    check("不同版本并排列出，建议的先勾好", (await groups.count()) === 20 && (await groups.first().locator("input:checked").count()) === 1 && (await groups.first().innerText()).includes("无损 FLAC 900k · 4:29"));
    check("不能动的说明原因", (await groups.nth(2).innerText()).includes("不能动：整轨里的歌"));
    check("手机上清理重复不超宽", await t.fits());
    await groups.first().locator('[data-act="hear"]').first().click();
    check("可以试听", (await groups.first().locator('[data-act="hear"]').first().innerText()) === "停");
    const boxes = groups.first().locator("input");
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    const go = page.locator('#clean-do [data-act="clear"]');
    await go.click();
    await t.toast("至少要留一个");
    await boxes.nth(0).uncheck();
    await page.click('[data-act="on"]:not([data-value])');
    await page.waitForFunction(() => document.querySelector("#clean-page").textContent.startsWith("第 2"));
    await page.click("#clean-back");
    await page.waitForFunction(() => document.querySelectorAll("#clean-list .copies").length === 20);
    check("翻页后记得选了什么", (await boxes.nth(1).isChecked()) && !(await boxes.nth(0).isChecked()));
    await groups.nth(1).locator('[data-act="apart"]').click();
    await page.locator("#clean-list legend", { hasText: "后来" }).waitFor({ state: "detached" });
    check("“不是同一首”以后不再列出", true);
    await go.click();
    await go.click();
    await page.locator("#clean-bin-open").waitFor();
    await page.waitForFunction(() => /清理了/.test(document.querySelector("#clean-said").textContent));
    const cleared = t.server.requests.find((r) => r.do === "copies-clear");
    check("只清理勾选的", (await t.text("#clean-bin-text")).includes("个文件") && Boolean(cleared), JSON.stringify(cleared));
    await page.click("#clean-bin-open");
    await page.locator('#clean-list [data-act="restore"]').first().waitFor();
    const inBin = await page.locator('#clean-list [data-act="restore"]').count();
    await page.locator('#clean-list [data-act="restore"]').first().click();
    await page.waitForFunction((n) => document.querySelectorAll('#clean-list [data-act="restore"]').length === n - 1, inBin);
    check("可以从回收站放回", true);
    await page.click('#clean-do [data-act="empty"]');
    await page.click('#clean-do [data-act="empty"]');
    await page.locator("#clean-list .doubt").waitFor();
    check("清空回收站要点两次；没通过核实的不删，写明原因", (await t.text("#clean-list .doubt")).includes("时长对不上"));
    await page.click('#clean-do [data-act="force"]');
    await page.click('#clean-do [data-act="force"]');
    await page.waitForFunction(() => document.querySelector("#clean-bin-text").textContent === "空的");
    check("看过后可以一起删", true);
    check("默认放满 30 天再核实删除", (await page.inputValue("#clean-days")) === "30");
    await page.selectOption("#clean-days", "0");
    await t.toast("已改好");
    check("可以改天数或关掉", t.server.requests.some((r) => r.do === "bin-days" && r.days === "0"));

    // 放不出来的歌
    await t.menu("failed");
    await page.locator("#failed-list .setting").first().waitFor();
    const lost = await t.text("#failed-list");
    check("放不出来的歌写明原因、设备和处理办法", /只有 25%，已自动改放/.test(lost) && /iPhone跳过 2 次/.test(lost) && /加密的下载/.test(lost) && (await t.fits()), lost);
    const issue = decodeURIComponent((await page.getAttribute("#failed-send", "href")).replace(/\+/g, " "));
    check("发给开发者的内容不带歌名、文件名和地址", /1 首：flac \| cut/.test(issue) && !/半首|锁住|某人|Music\/|nas\.example/.test(issue), issue);
    await page.locator('#failed-list [data-act="failed-forget"]').first().click();
    await page.waitForFunction(() => document.querySelectorAll("#failed-list .setting").length === 1);

    // 自动改文件名
    await t.menu("names");
    await page.locator("#names-now").waitFor();
    check("自动改名默认开着，清单先收着", (await page.isChecked("#names-auto")) && (await page.locator("#names-list").isHidden()) && (await page.locator("#names-undo").isHidden()));
    check("手机上自动改名不超宽", await t.fits());
    await page.click("#names-now");
    await page.waitForFunction(() => /改了 23 首/.test(document.querySelector("#names-said").textContent));
    check("改完写明结果，不用一首首确认", (await t.text("#names-done")) === "已改 23 首");
    await page.click("#names summary");
    const lines = page.locator("#names-list .setting");
    check("详情里能看到原名和新名", (await lines.count()) === 20 && (await lines.first().innerText()).includes("01.歌曲0-周杰伦[320k].mp3") && (await lines.first().innerText()).includes("周杰伦 - 歌曲0.mp3") && (await t.fits()));
    await page.fill("#names-find", "歌曲7");
    await page.waitForFunction(() => document.querySelectorAll("#names-list .setting").length === 1);
    await lines.first().locator('[data-act="back"]').click();
    await page.waitForFunction(() => /1 首改回了/.test(document.querySelector("#names-said").textContent));
    check("改错的能找出来单独改回", (await t.text("#names-done")) === "已改 22 首");
    await page.fill("#names-find", "");
    await page.locator("#names-which button").nth(2).click();
    await page.waitForFunction(() => /红豆/.test(document.querySelector("#names-list").textContent));
    check("保留原名的写明原因", (await t.text("#names-list")).includes("不知道歌手") && (await lines.filter({ hasText: "红豆" }).innerText()).includes("就这样改"));
    await page.click("#names-undo");
    check("全部改回要点两次", !t.server.requests.some((r) => r.do === "names-back-all"));
    await page.click("#names-undo");
    await page.waitForFunction(() => /22 首改回了/.test(document.querySelector("#names-said").textContent));
    check("全部改回后自动改名关掉", !(await page.isChecked("#names-auto")) && (await t.text("#names-done")) === "还没有改过");

    await t.menu("people");
    await page.click('[data-act="limit"]');
    await page.locator("#account-list form input").last().uncheck();
    await page.click("#account-list form .primary");
    await page.locator("#account-list", { hasText: "能听 1 个目录" }).waitFor();
    check("可以限制家人能听的目录", true);
    check("手机上账号设置不超宽", await t.fits());
    await t.menu("backup");
    let posted;
    page.on("request", (r) => r.url().includes("qnapAdmin") && (posted = r));
    await page.click("#backup-now");
    await page.locator("#backup-list .setting").nth(1).waitFor();
    check("可以现在备份", (await t.text("#system-state")).includes("版本 0.6.0"));
    check("设置不写进地址", posted && !posted.url().includes("?"));
    await page.click("#menu [method=dialog] .primary");
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.fill("#search", "");
    await t.count("3,011 首");
    await page.click('#facet-tabs [data-facet="artist"]');
    await page.click('[data-letter="Z"]');
    check("歌手按拼音首字母跳", (await page.locator("#tiles .title b").allTextContents()).sort().join() === "周杰伦,赵雷", await page.locator("#tiles .title b").allTextContents());

    await t.search("无名", "1 首");
    await t.pick(0);
    await t.more("#edit-selection");
    await page.fill("#edit-artist", "许巍");
    await page.selectOption("#edit-style", "民谣");
    await page.click("#edit-save");
    await t.toast("已改好");
    await t.search("许巍", "1 首");
    const sent = t.server.requests.find((r) => r.method === "qnapEdit");
    check("改歌曲信息只发改过的几项", sent.artist === "许巍" && sent.style === "民谣" && !sent.title && !sent.kind, JSON.stringify(sent));
  }),

  group("歌词和核对", 4185, { mock: { tidy: true, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    await t.login();
    await page.waitForFunction(() => document.querySelectorAll("#song-list .row").length > 3);
    // --- lyrics
    const now = () => page.locator("#lyrics-lines [aria-current]").textContent();
    await t.row("Lights").locator(".title").click();
    await t.playing("Lights");
    await page.click("#player-open");
    check("歌词默认收着", await page.locator("#lyrics").isHidden());
    await page.click("#lyrics-open");
    await page.locator("#lyrics-lines button").first().waitFor();
    check("歌词显示出来", (await page.locator("#lyrics-lines button").count()) === 30, await t.text("#lyrics-lines"));
    await page.evaluate(() => document.querySelector("#audio").pause());
    await page.locator('[data-line="2"]').click();
    await page.waitForFunction(() => document.querySelector("#lyrics-lines [aria-current]")?.textContent === "第 3 句");
    const at = await page.evaluate(() => document.querySelector("#audio").currentTime);
    check("点一句就跳到那一句", at >= 0.4 && at < 0.75, at);
    await page.click('[data-shift="0.5"]');
    await page.waitForFunction(() => document.querySelector("#lyrics-lines [aria-current]")?.textContent === "第 1 句");
    check("歌词快慢可以调", (await t.text("#lyrics-shifted")) === "晚 0.5 秒", `${await now()} ${await t.text("#lyrics-shifted")}`);
    check("歌词页无横向滚动", await t.fits());
    await page.reload();
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Lights");
    await page.click("#player-open");
    await page.locator("#lyrics-lines button").first().waitFor();
    check("记得歌词开着和调过的快慢", (await t.text("#lyrics-shifted")) === "晚 0.5 秒");
    await page.click("#player-close");
    // --- sound
    await page.click("#player-open");
    await page.click("#eq-open");
    check("音效从播放页打开", await page.locator("#eq-bands input").first().isVisible());
    await page.click('[data-preset="低音加强"]');
    check("选一个预设就打开", (await page.isChecked("#eq-on")) && (await page.locator('[data-band="0"]').inputValue()) === "6");
    await page.locator('[data-band="9"]').fill("-3");
    check("可以自己调", (await t.text("#now-sound")) === "自己调的" || (await page.evaluate(() => JSON.parse(localStorage.getItem("qmp.eq")).gains[9])) === -3);
    await page.click("#menu [method=dialog] .primary");
    await page.click("#play");
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 0.05);
    check("开着音效能播放", true);
    if (await page.locator(".player.full").count()) await page.click("#player-close");
    await t.view("songs");
    await page.locator("#sorts button").filter({ hasText: "无损" }).click();
    await page.waitForFunction(() => document.querySelectorAll("#song-list .row").length === document.querySelectorAll("#song-list .mark").length);
    check("无损可以单独列出并有标记", (await page.locator("#song-list .mark").count()) > 0);
    await page.click("[data-clear]");
    // --- settings
    const changes = () => server.requests.filter((r) => r.method === "qnapAdmin").length;
    await t.menu("info");
    check("显示核对进度", /120 \/ 3,000/.test(await t.text("#online-state")), await t.text("#online-state"));
    await page.locator("#ask-list button").first().waitFor();
    check("列出等确认的歌", (await t.text("#ask-list")).includes("晚风 — 陈婧霏"));
    await page.uncheck("#source-qq");
    await page.waitForTimeout(200);
    check("来源可以单独关", !(await page.isChecked("#source-qq")) && (await page.isChecked("#source-itunes")));
    await page.locator('#ask-list [data-act="yes"]').click();
    await page.waitForFunction(() => document.querySelector("#online-ask").hidden);
    check("确认后从清单里去掉", true);
    await t.menu("ai");
    check("没填接口时不能让 AI 归类", await page.locator("#ai-actions").isHidden());
    await page.click("#ai-settings summary");
    await page.selectOption("#ai-kind", "https://api.deepseek.com");
    check("选服务商就填好地址", (await page.inputValue("#ai-url")) === "https://api.deepseek.com");
    await page.fill("#ai-key", "secret-key");
    await page.fill("#ai-model", "m");
    await page.click('#ai-form [type="submit"]');
    await page.locator("#ai-try").waitFor();
    check("密钥存好后不再显示", (await page.inputValue("#ai-key")) === "" && (await page.getAttribute("#ai-key", "placeholder")).includes("已填"));
    await page.fill("#ai-limit", "80000");
    await page.selectOption("#ai-retry", "3");
    await page.click('#ai-tune [type="submit"]');
    await t.toast("已改好");
    const tuned = server.requests.find((r) => r.do === "ai-limit");
    check("每月上限按万算，可以设很高，重问几次也能选", tuned.limit === "800000" && tuned.retry === "3" && (await page.inputValue("#ai-limit")) === "80000", JSON.stringify(tuned));
    await page.click("#ai-try");
    await page.waitForFunction(() => document.querySelector("#ai-state").textContent.includes("31 位歌手"));
    check("可以先试一批", true);
    await page.check("#ai-picks");
    await page.waitForTimeout(200);
    check("推荐用不用 AI 可以单独选", server.requests.some((r) => r.do === "ai-picks-on") && (await page.isChecked("#ai-picks")));
    await t.menu("upgrade");
    await page.click("#update-check");
    await page.waitForFunction(() => document.querySelector("#update-check").textContent === "现在升级");
    check("看得到有新版", (await t.text("#update-state")).includes("0.9.1"));
    check("设置页没有横向滚动", await t.fits());
    await page.keyboard.press("Escape");
    check("Esc 先回到设置首页", await page.locator('[data-panel="start"]').isVisible());
    await page.keyboard.press("Escape");
    // --- a sentence only the model understands
    await t.view("home");
    const asked = () => server.requests.filter((r) => r.method === "qnapWish").length;
    await page.fill("#ask", "民谣");
    await page.press("#ask", "Enter");
    await page.waitForTimeout(300);
    check("规则听得懂的话不问 AI", asked() === 0);
    await t.view("home");
    await page.fill("#ask", "像雾一样的歌");
    await page.press("#ask", "Enter");
    await page.waitForTimeout(400);
    check("规则听不懂才问 AI", asked() === 1);
  }),

  group("本机音乐", 4187, {}, async (t) => {
    const { page } = t;
    const add = (...files) => page.setInputFiles("#local-input", files);
    const close = () => page.click("#menu [method=dialog] .primary");
    // No NAS at all: the login page leads straight to the music of this device.
    t.server.closeAllConnections();
    await page.click("#login-alone");
    await page.locator("#local-files").waitFor();
    check("不登录也能用，先请你加歌", (await t.text("#local-hint")).includes("自动认歌手"));
    await add(
      sound("海阔天空-BEYOND.wav"),
      sound("012.喜欢你-BEYOND.wav"),
      sound("a.wav", { INAM: "晴天", IART: "周杰伦", IPRD: "叶惠美", IGNR: "Pop", ICRD: "2003" }),
      sound("DJ舞曲 串烧_www.abc.com.wav"),
      { name: "a.lrc", mimeType: "text/plain", buffer: Buffer.from("[00:00.10]故事的小黄花\n[00:20.00]从出生那年就飘着") },
      { name: "b.ape", mimeType: "", buffer: Buffer.from("MAC ") }
    );
    await t.toast("加进来 4 首");
    check("说明放不了的格式", (await t.text("#toast")).includes("1 首 APE"));
    await close();
    await t.view("songs");
    await t.count("4 首");
    const facts = await page.evaluate(() => new Promise((resolve) => {
      indexedDB.open("qmp-local").onsuccess = ({ target }) => {
        target.result.transaction("songs").objectStore("songs").getAll().onsuccess = (event) => resolve(event.target.result.length);
      };
    }));
    check("本机歌曲存下来了", facts === 4, facts);
    check("从文件名认出歌名", (await t.titles()).sort().join() === ["DJ舞曲 串烧", "喜欢你", "晴天", "海阔天空"].sort().join(), await t.titles());
    const sorts = await t.text("#sorts");
    check("自动分类", sorts.includes("粤语2") && sorts.includes("摇滚2") && sorts.includes("流行1") && sorts.includes("电子舞曲1"), sorts);
    await t.row("晴天").locator(".title").click();
    await t.playing("晴天");
    await page.click("#player-open");
    await page.click("#lyrics-open");
    await page.locator("#lyrics-lines", { hasText: "故事的小黄花" }).waitFor();
    check("歌曲旁边的歌词文件能用", true);
    await page.click("#player-close");
    await t.row("晴天").locator(".star").click();
    await t.pick(0);
    await t.pick(1);
    await page.click("#add-to-list");
    await page.fill("#list-name", "车上听");
    await page.keyboard.press("Enter");
    await t.toast("已存成歌单");
    await t.search("喜欢你", "1 首");
    await t.pick(0);
    await t.more("#edit-selection");
    await page.selectOption("#edit-style", "民谣");
    await page.click("#edit-form [type=submit]");
    await t.toast("已改好");
    await page.context().setOffline(true); // nothing may need the network from here on
    await page.context().setOffline(false);
    await page.reload();
    await t.count("4 首");
    check("重新打开还在，不用登录", await page.locator("#login-view").isHidden());
    check("改过的和收藏都留着", (await t.text("#sorts")).includes("民谣1") && (await t.row("晴天").locator(".star").getAttribute("aria-pressed")) === "true");
    await t.view("lists");
    check("本机歌单留着", (await t.text("#lists")).includes("车上听") && (await t.text("#lists")).includes("2 首"), await t.text("#lists"));
    await t.view("home");
    check("本机的歌也有推荐", await page.locator("#today").isVisible());

    // Signing in later puts both together.
    await page.click("#open-menu");
    check("没有 NAS 时说清楚", (await t.text("#account")).includes("只听本机") && (await t.text("#logout")) === "连接 NAS");
    await page.click("#logout");
    await t.login();
    await t.count("3,011 首");
    check("登录后和 NAS 的歌合在一起", (await t.text("#sorts")) !== "");
    await page.click("#only-saved");
    await t.count("4 首");
    check("能只看本机的", true);
    await page.click("#only-saved");
    await t.search("lights", "1 首");
    await t.pick(0);
    await page.click("#add-to-list");
    await page.locator("#pick-lists button", { hasText: "车上听" }).click();
    await t.toast("已加到“车上听” 1 首");
    check("一个歌单能放两边的歌", true);
    await t.search("海阔天空", "1 首");
    await t.pick(0);
    await page.click("#save-selection");
    await t.toast("已删除浏览器里的 1 首");
    await page.fill("#search", "");
    await t.count("3,010 首");
    check("能从本机移除", true);
    const asked = t.server.requests.filter((r) => JSON.stringify(r).includes("local:"));
    check("本机的歌不会发给 NAS", !asked.length, JSON.stringify(asked.slice(0, 2)));
  }),

  group("只读有变化的歌、画出来的封面", 4195, { mock: { extraSongs: 5000, folders: 2, seconds: 60 } }, async (t) => {
    const { page, server } = t;
    await t.login();
    await t.count("5,007 首");
    await page.waitForTimeout(300);
    const refresh = async (expected) => {
      const from = server.songsSent.length;
      await page.click("#open-menu");
      await page.click("#refresh");
      await t.count(expected);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector("#refresh").disabled);
      return server.songsSent.slice(from);
    };
    const first = await refresh("5,008 首");
    check("头一次分几份全部读来", first.length >= 3 && Math.max(...first) < 2100 && first.reduce((a, b) => a + b, 0) === 5008, first);
    Object.assign(server.songs.find((song) => song.id === "song-1"), { title: "Lights Again", playCount: 5 });
    server.songs.find((song) => song.id === "song-2").title = "Road Again";
    const searches = server.requests.filter((r) => r.method === "search3").length;
    const next = await refresh("5,009 首"); // the mock adds a song at each scan
    check("之后只送有变化的歌", next.reduce((a, b) => a + b, 0) < 60 && server.requests.filter((r) => r.method === "search3").length === searches, next);
    await t.search("again", "2 首");
    check("改了的歌换成新的", (await t.titles()).sort().join() === "Lights Again,Road Again", await t.titles());
    await page.reload();
    await t.count("5,009 首");
    await page.waitForTimeout(300);
    server.old = true;
    await refresh("5,010 首");
    check("NAS 还是旧版时照旧全部读", server.requests.filter((r) => r.method === "search3").length > searches);

    // Covers
    await t.search("lights", "1 首");
    const thumb = page.locator("#song-list .thumb img").first();
    await page.waitForFunction(() => document.querySelector("#song-list .thumb img")?.src.startsWith("data:image/svg+xml"));
    check("没封面的歌画一张带歌名的", decodeURIComponent(await thumb.getAttribute("src")).includes(">L</text>"));
    await page.locator("#song-list .title").first().click();
    await t.playing("Lights Again");
    await page.click("#player-open");
    await page.waitForFunction(() => decodeURIComponent(document.querySelector("#player-cover").src).includes("Again</text>"));
    check("播放页的封面写着歌名和歌手", decodeURIComponent(await page.getAttribute("#player-cover", "src")).includes("Test Artist"));
    check("画出来的图浏览器能显示", await page.evaluate(() => document.querySelector("#player-cover").naturalWidth > 0));
  }),

  group("淡入淡出", 4201, { mock: { seconds: 20, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    for (const song of server.songs) song.duration = 20;
    await page.evaluate(() => {
      window.sounding = []; // every element that plays, with its volume
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        if (!window.sounding.includes(this)) window.sounding.push(this);
        return play.call(this);
      };
    });
    const sounds = () => page.evaluate(() => window.sounding.filter((audio) => !audio.paused).map((audio) => ({ at: audio.currentTime, volume: audio.volume })));
    const nearEnd = (before) => page.evaluate((seconds) => {
      const audio = window.sounding.find((one) => !one.paused);
      audio.currentTime = audio.duration - seconds;
    }, before);
    await t.login();
    await t.count("7 首");
    await t.menu("play");
    await page.selectOption("#fade", "3");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await t.row("Sunrise").locator(".title").click();
    await t.playing("Sunrise");
    await nearEnd(3.2);
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Lights");
    await page.waitForFunction(() => window.sounding.filter((audio) => !audio.paused && audio.currentTime > 0.6).length === 2);
    const both = await sounds();
    const [old, fresh] = both.sort((a, b) => b.at - a.at);
    check("快放完时下一首渐渐进来，两首一起响", old.at > 16 && fresh.at < 3 && old.volume > 0.05 && fresh.volume > 0.05 && old.volume < 0.8, both);
    await page.waitForFunction(() => window.sounding.filter((audio) => !audio.paused).length === 1);
    const [one] = await sounds();
    check("之后只剩新的一首，音量恢复", one.at > 1 && Math.abs(one.volume - 0.8 * 10 ** (-8 / 20)) < 0.01, one);
    await page.click("#play");
    check("暂停管用", (await sounds()).length === 0);
    await page.click("#play");
    await nearEnd(1.5);
    await page.waitForTimeout(600);
    check("同一张专辑里不混在一起", (await sounds()).length === 1 && (await t.text("#player-title")) === "Lights", await sounds());
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Road");
    await t.row("Sunrise").locator(".title").click();
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Sunrise" && window.sounding.some((audio) => !audio.paused && audio.currentTime > 0.05 && audio.duration > 1));
    await nearEnd(2.5);
    await page.waitForFunction(() => window.sounding.filter((audio) => !audio.paused).length === 2);
    await page.click("#play");
    await page.waitForTimeout(300);
    check("过渡中按暂停，两首都停", (await sounds()).length === 0);
  }),

  group("投屏", 4202, { mock: { seconds: 60, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    const { cast } = server;
    const silent = () => page.evaluate(() => document.querySelector("#audio").paused);
    const orders = () => cast.orders.map(([name]) => name).filter((name) => name !== "find").join();
    await t.login();
    await t.count("7 首");
    await t.row("Sunrise").locator(".title").click();
    await t.playing("Sunrise");
    await page.click("#cast-button");
    await page.waitForSelector("#cast-list button");
    const picker = await page.locator("#cast-airplay").isVisible();
    await page.click("#cast-close");
    await page.evaluate(() => (HTMLMediaElement.prototype.webkitShowPlaybackTargetPicker = function () { window.picked = this.id; }));
    await page.click("#cast-button");
    await page.click("#cast-airplay");
    check("只有苹果浏览器能用自己的隔空播放", !picker && (await page.evaluate(() => window.picked)) === "audio");
    await page.click("#cast-button");
    await page.waitForSelector("#cast-list button");
    check("列出家里的设备", (await t.text("#cast-list")).includes("客厅电视") && (await t.fits()), await t.text("#cast-list"));
    await page.click("#cast-list button");
    await page.waitForFunction(() => document.querySelector("#cast-text").textContent === "客厅电视");
    const [, first] = cast.orders.find(([name]) => name === "start");
    check("整个队列交给 NAS，本机不响", first.songs.split(",")[first.index] === "song-3" && first.songs.split(",").length === 7 && (await silent()), first);
    cast.now.position = 30;
    await page.waitForFunction(() => /^0:3\d/.test(document.querySelector("#time").textContent));
    cast.now.index += 1;
    cast.now.position = 0;
    await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Lights");
    check("电视放到下一首，页面跟着变", await silent());
    await page.click("#next");
    await page.waitForTimeout(300);
    await page.click("#play");
    await page.waitForTimeout(300);
    check("下一首和暂停由 NAS 执行", orders() === "start,jump,pause" && !cast.now.playing && (await silent()), orders());
    await page.click("#play");
    await page.click("#cast-button");
    await page.fill("#cast-volume", "45");
    await page.locator("#cast-volume").dispatchEvent("change");
    await page.click("#cast-close");
    await page.waitForTimeout(300);
    check("能调电视的音量", cast.now.volume === 45);
    await page.click("#shuffle");
    await page.waitForTimeout(300);
    check("随机后新的顺序也送过去，不重放这首", cast.orders.at(-1)[0] === "queue" && !("position" in cast.orders.at(-1)[1]), cast.orders.at(-1));
    const title = await t.text("#player-title");
    await page.reload();
    await page.waitForFunction((name) => document.querySelector("#cast-text").textContent === "客厅电视" && document.querySelector("#player-title").textContent === name, title);
    check("重新打开页面，接着遥控", !/start.*start/.test(orders()) && (await silent()), orders());
    cast.now.position = 41;
    await page.waitForFunction(() => /^0:4\d/.test(document.querySelector("#time").textContent));
    cast.now = null;
    cast.problem = "客厅电视 在放别的了";
    await t.toast("在放别的了");
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 40);
    check("电视被别人用了，回到本机，停在原处", (await silent()) && (await t.text("#cast-text")) === "" && (await t.text("#player-title")) === title);
    await page.click("#play");
    await page.waitForFunction(() => !document.querySelector("#audio").paused);
    check("之后本机照常播放", true);
  }),

  group("各设备的跳过合起来", 4203, { mock: { seconds: 60, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    server.heard = [["song-2", 9, 1]];
    await page.evaluate(() => localStorage.setItem("qmp.history", JSON.stringify([["song-1", 8, 0]])));
    await t.login();
    await t.count("7 首");
    const history = () => page.evaluate(async () => (await import("./recommend.js")).history.read());
    await page.waitForFunction(async () => (await import("./recommend.js")).history.read().length === 2);
    check("以前的记录送到 NAS，别的设备的拿回来", server.heard.length === 2 && JSON.stringify((await history()).map(([id]) => id).sort()) === '["song-1","song-2"]', await history());
    await t.row("Sunrise").locator(".title").click();
    await t.playing("Sunrise");
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 1.3);
    await page.click("#next");
    await page.waitForTimeout(300);
    check("跳过的马上算数", (await history()).some(([id, , skipped]) => id === "song-3" && skipped === 1), await history());
    await page.reload();
    await t.count("7 首");
    await page.waitForTimeout(500);
    check("只送一次，不重复算", server.heard.length === 3 && (await history()).length === 3, server.heard);
  }),

  group("换设备接着听", 4196, { mock: { seconds: 60, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    const place = (extra) => ({
      device: "phone-1", name: "小米 14", song: { id: "song-2", title: "Road" }, ids: ["song-3", "gone", "song-2", "song-1"],
      index: 2, position: 20, playing: false, ago: 60, at: 1000000, ...extra
    });
    await t.login();
    await t.count("7 首");
    await page.waitForTimeout(200);
    check("别处没放过就不打扰", !(await page.locator("#follow").isVisible()));
    server.other = place();
    await page.reload();
    await page.waitForSelector("#follow:not([hidden])");
    check("提示写明设备、歌名、位置", (await t.text("#follow-text")) === "小米 14 听到《Road》 0:20" && await t.fits(), await t.text("#follow-text"));
    await page.click("#follow-go");
    await t.playing("Road");
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 20);
    check("从同一处接着放，删掉的歌跳过", !(await page.locator("#follow").isVisible()) && /^0:2\d/.test(await t.text("#time")), await t.text("#time"));
    check("刚接过来先不报", server.places.length === 0);
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 30.5, null, { timeout: 15000 });
    await page.waitForTimeout(300);
    const [told] = server.places;
    check("放了十秒后告诉 NAS 听到哪", server.places.length === 1 && told.songs === "song-3,song-2,song-1" && told.index === "1" && told.playing === "true" && Number(told.position) >= 29 && told.name === "电脑网页", told);
    await page.click("#play");
    await page.waitForTimeout(300);
    const paused = server.places.at(-1);
    check("暂停也说一声，不重发整个队列", server.places.length === 2 && paused.playing === "false" && !("songs" in paused) && paused.device === told.device, paused);

    await page.reload();
    await page.waitForSelector("#follow:not([hidden])");
    await page.click("#follow-no");
    await page.reload();
    await t.count("7 首");
    await page.waitForTimeout(400);
    check("说了不用就不再提示", !(await page.locator("#follow").isVisible()));
    server.other = place({ at: 1000000 + 4 * 3600, playing: true });
    await page.reload();
    await page.waitForSelector("#follow:not([hidden])");
    check("那边又听了别的，再提示", (await t.text("#follow-text")).startsWith("小米 14 正在放《Road》"));
    await t.search("sunrise", "1 首");
    await page.locator("#song-list .title").first().click();
    await t.playing("Sunrise");
    check("自己点了别的歌，提示收起", !(await page.locator("#follow").isVisible()));
    await t.menu("play");
    await page.locator("#follow-on").uncheck();
    await page.reload();
    await t.count("7 首");
    await page.waitForTimeout(400);
    check("可以关掉提示", !(await page.locator("#follow").isVisible()));
  }),

  group("每首歌一样响", 4197, { mock: { seconds: 60, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    const volume = () => page.evaluate(() => Number(document.querySelector("#audio").volume.toFixed(2)));
    const settles = (value) => page.waitForFunction((v) => Math.abs(document.querySelector("#audio").volume - v) < 0.01, value);
    await t.login();
    await t.count("7 首");
    server.measuring = 600;
    await t.search("test artist", "3 首");
    await t.row("Lights").locator(".title").click();
    await t.playing("Lights");
    check("量好之前先照原样放", (await volume()) === 0.8, await volume());
    await settles(0.8 * 10 ** (-8 / 20));
    check("响的歌调小", true);
    await page.waitForTimeout(800);
    check("提前量好后面几首", server.measured.length === 2 && server.measured[1].includes("song-2"), server.measured);
    await page.click("#next");
    await t.playing("Road");
    check("轻的歌不动，换歌时立刻到位", (await volume()) === 0.8, await volume());
    await page.locator("#volume").evaluate((input) => { input.value = "0.5"; input.dispatchEvent(new Event("input", { bubbles: true })); });
    await page.click("#previous");
    await t.playing("Lights");
    check("音量条照常管用", (await volume()) === Number((0.5 * 10 ** (-8 / 20)).toFixed(2)), await volume());
    await page.waitForTimeout(200);
    check("量过的不再问", server.measured.length === 2, server.measured);
    await t.menu("sound");
    check("设置页无横向滚动", await t.fits());
    await page.locator("#even").uncheck();
    check("关掉就恢复原样", (await volume()) === 0.5);
    await page.reload();
    await t.count("7 首");
    check("记得已关掉", !(await page.locator("#even").isChecked()));
  }),

  group("歌名清单", 4194, {}, async () => {
    const song = (title, artist, suffix = "mp3") => ({ title, artist, artists: [artist], suffix, rate: 320 });
    const songs = [song("后来", "别人"), song("后来", "刘若英"), song("倩女幽魂 (Live)", "张国荣"), song("7-11", "某某"), song("K歌之王", "陈奕迅"), song("K歌之王", "陈奕迅", "flac"), song("愛", "劉德華")];
    const cases = {
      "后来 - 刘若英": 1, "刘若英-后来": 1, "01. 后来\t刘若英\t专辑": 1, "《后来》 刘若英": 1, "倩女幽魂（Live） - 張國榮": 2, "倩女幽魂 - 张国荣": 2,
      "7-11": 3, "K歌之王 – 陈奕迅": 5, "爱 - 刘德华": 6, "D:\\music\\陈奕迅 - K歌之王.mp3": 5, "后来 - 无此人": -1, "2002年的第一场雪 - 刀郎": -1
    };
    const wrong = Object.entries(cases).filter(([line, i]) => findSongs(line, songs).songs[0] !== songs[i]).map(([line]) => line);
    check("各种写法的歌名清单都能配上", !wrong.length, wrong);
  }),

  group("单曲菜单、队列、定时", 4193, { mock: { extraSongs: 0, seconds: 60 }, viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page } = t;
    await t.login();
    await page.locator("#song-list .row").first().waitFor();
    await page.evaluate(() => localStorage.setItem("qmp.endless", "off"));
    const menu = async (title, action) => {
      await t.row(title).locator(".menu").tap();
      if (action) await page.locator("#song-actions button").filter({ hasText: action }).tap();
    };
    const queue = () => page.locator("#queue-list .title b").allTextContents();
    await t.row("Lights").locator(".title").tap();
    await t.playing("Lights");
    const before = await t.titles();
    await menu("Sunrise");
    check("菜单写着歌手和时长", (await t.text("#song-about")).includes("Test Artist") && (await t.fits()));
    await page.locator("#song-actions button").filter({ hasText: "下一首播放" }).tap();
    await t.toast("接下来播放");
    await page.locator("#player:not(.full) #player-star").tap();
    check("小播放条上的爱心收藏当前歌曲", (await page.getAttribute("#player-star", "aria-pressed")) === "true" && (await t.row("Lights").locator(".star").getAttribute("aria-pressed")) === "true" && (await t.fits()));
    check("五个按钮都在，歌名还看得见", (await page.locator("#player:not(.full) #open-queue").isVisible()) && (await page.locator("#player-title").evaluate((title) => title.parentElement.clientWidth >= 70)), await page.locator("#player-title").evaluate((title) => title.parentElement.clientWidth));
    await page.locator("#player-star").tap();
    check("再点一下取消收藏", (await page.getAttribute("#player-star", "aria-pressed")) === "false");
    await page.locator("#player-title").tap();
    await page.locator("#open-queue").tap();
    let now = await queue();
    check("从菜单点下一首播放", now[now.indexOf("Lights") + 1] === "Sunrise" && now.length === before.length + 1, now);
    // Drag the first song below the third.
    const drag = async (from, to) => {
      const grip = async (i) => {
        // Rows are drawn anew at times, and one just replaced has no place.
        const box = await page.waitForFunction((n) => {
          const { x, y, width, height } = document.querySelectorAll("#queue-list .grip")[n].getBoundingClientRect();
          return width && { x, y, width, height };
        }, i).then((found) => found.jsonValue());
        return [box.x + box.width / 2, box.y + box.height / 2];
      };
      const [a, b] = [await grip(from), await grip(to)];
      await page.mouse.move(...a);
      await page.mouse.down();
      await page.mouse.move(b[0], (a[1] + b[1]) / 2);
      await page.mouse.move(...b);
      await page.mouse.up();
    };
    now = await queue();
    await drag(0, 2);
    const after = await queue();
    check("队列拖动后换了位置", after[2] === now[0] && after[0] === now[1] && after.length === now.length, [now, after]);
    check("正在放的还是那首，没有重新开始", (await page.locator("#queue-list .current b").textContent()) === "Lights" && (await t.text("#player-title")) === "Lights");
    await page.locator("#queue-list .grip").nth(1).press("ArrowUp");
    check("键盘也能调顺序", (await queue())[0] === after[1]);
    await page.locator("#queue-save").tap();
    await page.fill("#list-name", "队列存的");
    await page.locator("#name-form .primary").tap();
    await t.toast("已存成歌单");
    check("队列能存成歌单", t.server.playlists?.some?.((list) => list.name === "队列存的") ?? true);
    await page.locator("#queue-close").tap();
    check("关掉队列回到播放页", await page.locator("#player.full").isVisible());
    await page.locator("#player-close").tap();

    // Swiping
    const swipe = (dx) => page.evaluate((by) => {
      const element = document.querySelector("#player-title");
      const touch = (x) => new Touch({ identifier: 1, target: element, clientX: x, clientY: 600 });
      element.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(200)], changedTouches: [touch(200)] }));
      element.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [touch(200 + by)] }));
    }, dx);
    await swipe(-120);
    await t.playing("Sunrise");
    await swipe(120);
    await t.playing("Lights");
    check("左右滑动切歌", true);

    // Sleep timer
    await page.locator("#player-title").tap();
    await page.locator("#sleep-open").tap();
    await page.locator('#sleep-choices [data-minutes="30"]').tap();
    await t.toast("30 分钟后停");
    check("按钮上写着还有多久", (await t.text("#sleep-text")) === "30 分钟" && (await t.fits()));
    await page.evaluate(() => {
      const real = Date.now;
      Date.now = () => real() + 31 * 60_000;
    });
    await t.toast("定时到了");
    check("时间到就停", (await page.evaluate(() => document.querySelector("#audio").paused)) && (await t.text("#sleep-text")) === "定时");
    await page.locator("#play").tap();
    await page.locator("#sleep-open").tap();
    await page.locator("#sleep-choices [data-song]").tap();
    await t.finish();
    await t.toast("定时到了");
    check("放完这首就停，下一首准备好", (await page.evaluate(() => document.querySelector("#audio").paused)) && (await t.text("#player-title")) === "Sunrise");
    await page.locator("#sleep-open").tap();
    await page.locator('#sleep-choices [data-minutes="15"]').tap();
    await page.locator("#sleep-open").tap();
    await page.locator("#sleep-off").tap();
    check("定时能取消", (await t.text("#sleep-text")) === "定时");

    await page.locator(".more .drop summary").tap();
    await page.locator("#go-artist").tap();
    await page.locator("#opened").waitFor();
    check("播放页能去歌手", (await t.text("#opened")).includes("Second Artist") && !(await page.locator("#player.full").count()));
    await menu("Sunrise", "这张专辑");
    check("菜单能去专辑", (await page.locator("#opened").isVisible()) && (await t.titles()).includes("Sunrise"));

    // Listened to, newest first
    await t.view("lists");
    await page.locator("#fixed-lists .list-row").filter({ hasText: "最近听过" }).locator(".title").tap();
    check("最近听过的排在最前", ["Lights", "Sunrise"].includes((await t.titles())[0]), await t.titles());

    // A list from another app
    await t.view("lists");
    await page.locator("#import-open").tap();
    await page.fill("#import-text", "1. Sunrise - Test Artist\nTest Artist - Lights\n没有的歌 - 某人\n#EXTM3U\n#EXTINF:200,Test Artist - Lights\n/music/a/02 xx.flac");
    await page.locator("#import-go").tap();
    check("导入时写明找到几首、缺哪些", (await t.text("#import-found")).includes("找到 2 首，曲库里没有 1 首") && (await page.locator("#import-missing pre").textContent()) === "没有的歌 - 某人", await t.text("#import-found"));
    await page.locator("#import-go").tap();
    await page.fill("#list-name", "搬来的");
    await page.locator("#name-form .primary").tap();
    await t.toast("已存成歌单“搬来的”，2 首");
    check("导入后成了歌单", (await t.text("#lists")).includes("搬来的"));
  }),

  group("墨水屏", 4186, { viewport: { width: 800, height: 1067 }, screen: { width: 800, height: 1067 }, isMobile: true, hasTouch: true, userAgent: "Mozilla/5.0 (Linux; Android 8.1.0; MOAAN inkPad X) Chrome/143.0" }, async (t) => {
    const { page } = t;
    await t.login();
    await t.ready();
    check("认出电纸书就用墨水屏模式", await page.evaluate(() => document.documentElement.classList.contains("eink")));
    check("整个界面放大", (await page.evaluate(() => innerWidth)) === 640, await page.evaluate(() => innerWidth));
    const flick = (from, to, ms) => page.evaluate(async ([a, b, time]) => {
      const list = document.querySelector("#song-list");
      const row = list.querySelector(".title");
      const send = (type, y) => {
        const touch = new Touch({ identifier: 1, target: row, clientX: 200, clientY: y });
        row.dispatchEvent(new TouchEvent(type, { touches: type === "touchend" ? [] : [touch], changedTouches: [touch], bubbles: true, cancelable: true }));
      };
      const before = list.scrollTop;
      send("touchstart", a);
      send("touchmove", (a + b) / 2);
      await new Promise((r) => setTimeout(r, time));
      send("touchmove", b);
      send("touchend", b);
      return [list.scrollTop - before, list.clientHeight];
    }, [from, to, ms]);
    const [page1, height] = await flick(700, 500, 60);
    check("快速一划正好翻一页", Math.abs(page1 - height * 0.88) < 3, `${page1} / ${height}`);
    const [slow] = await flick(700, 600, 700);
    check("慢慢拖就跟着手指", Math.abs(slow - 100) < 3, slow);
    // The list draws its rows anew on the way, also the one under the finger.
    const long = await page.evaluate(async () => {
      const list = document.querySelector("#song-list");
      const row = [...list.querySelectorAll(".title")].find((one) => one.getBoundingClientRect().top > list.getBoundingClientRect().top);
      const send = (type, y) => {
        const touch = new Touch({ identifier: 1, target: row, clientX: 200, clientY: y });
        row.dispatchEvent(new TouchEvent(type, { touches: type === "touchend" ? [] : [touch], changedTouches: [touch], bubbles: true, cancelable: true }));
      };
      const before = list.scrollTop;
      send("touchstart", 800);
      for (let y = 780; y >= 200; y -= 20) {
        send("touchmove", y);
        await new Promise((r) => setTimeout(r, 40));
      }
      send("touchend", 200);
      return [list.scrollTop - before, row.isConnected];
    });
    check("拖很远也不断", Math.abs(long[0] - 600) < 3, long);
    await page.click("#wipe");
    await page.locator(".wipe").waitFor();
    await page.locator(".wipe").waitFor({ state: "detached" });
    check("可以刷新屏幕", true);
    await t.menu("look");
    await page.selectOption("#eink", "off");
    check("可以关掉", !(await page.evaluate(() => document.documentElement.classList.contains("eink"))));
  }),

  group("批量", 4177, {}, async (t) => {
    const { page } = t;
    await t.login();
    await t.ready();
    const boxes = () => page.locator("#song-list .tick").evaluateAll((all) => all.filter((e) => getComputedStyle(e).visibility === "visible").length);
    check("平时没有选择框", (await boxes()) === 0);
    const left = (selector) => page.locator(selector).first().evaluate((e) => Math.round(e.getBoundingClientRect().left));
    check(
      "表头和内容对齐",
      (await left('.columns [data-sort="artist"]')) === (await left("#song-list .song .wide")) &&
        (await left('.columns [data-sort="title"]')) === (await left("#song-list .song .title"))
    );
    check("每页 100 首", (await t.text("#page-numbers")) === "12…31" && (await page.locator("#song-list .rows").evaluate((e) => e.offsetHeight / 44)) === 100);
    const before = (await t.titles())[0];
    await page.click("#page-on");
    check("翻到第 2 页", (await t.titles())[0] !== before && (await t.text('#page-numbers [aria-current]')) === "2");
    await page.click('[data-page="30"]');
    check("最后一页只有剩下的歌", (await page.locator("#song-list .song").count()) === 7 && (await page.isDisabled("#page-on")));
    const lastTitle = (await t.titles())[6];
    await page.locator("#song-list .title").nth(6).click();
    await t.playing(lastTitle);
    check("翻页后点歌放的是这一首", true);
    await page.click('[data-page="0"]');
    await t.all();
    await t.count("已选 3,007 / 3,007 首");
    check("全选选中列表里的所有歌", (await t.text("#play-list")).trim() === "播放所选");
    await t.all();
    await t.ready();
    check("再点一次取消全选", true);

    await t.search("bulk", "3,000 首");
    const box = (i) => page.locator("#song-list .tick").nth(i);
    await t.picking();
    await box(1).click();
    await box(5).click({ modifiers: ["Shift"] });
    await t.count("已选 5 / 3,000 首");
    check("Shift 点击连选", true);
    await t.search("night", "已选 5 / 2 首");
    await t.all();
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
    await page.waitForFunction(() => document.querySelector("#audio").duration > 6);
    const at = await page.evaluate(() => document.querySelector("#audio").currentTime);
    await page.keyboard.press("ArrowRight");
    check("右箭头快进 5 秒", (await page.evaluate(() => document.querySelector("#audio").currentTime)) >= at + 4.9);
    await page.click("#open-queue");
    check("点一首歌播放并把列表作为队列", (await t.text("#queue-count")) === "2 首");
    await page.click("#queue-close");
    await t.search("sunrise", "1 首");
    await t.pick(0);
    await t.more("#play-next");
    await page.click("#next");
    await t.playing("Sunrise");
    check("下一首播放插到当前歌曲之后", true);
    await t.search("lossless", "1 首");
    await t.pick(0);
    await t.more("#add-queue");
    await page.click("#open-queue");
    const queue = await page.locator("#queue-list b").allTextContents();
    check("加入队列放在末尾", queue.join() === "Lights,Sunrise,Road,Lossless Ape", queue);
    await page.keyboard.press("Control+ArrowLeft");
    await t.playing("Lights");
    await page.keyboard.press("Control+ArrowRight");
    await t.playing("Sunrise");
    check("Ctrl 加箭头换歌", true);
    await page.click("#queue-clear");
    check("清空队列后关闭播放器", await page.locator("#player").isHidden());

    await t.search("night", "2 首");
    await t.all();
    await t.more("#star-selection");
    await page.fill("#search", "");
    await page.evaluate(() => {
      document.querySelector("#search").dispatchEvent(new Event("input"));
      document.querySelector('[data-view="lists"]').click();
    });
    await page.waitForTimeout(300);
    check("打完字马上换页，不会被拉回来", await page.locator("#fixed-lists").isVisible());
    await page.locator('#fixed-lists [data-act="open"].title').first().click();
    await t.count("2 首");
    check("批量收藏并按收藏筛选", t.server.starred.size === 2);
    await t.row("Road").locator('[data-act="star"]').click();
    await t.count("1 首");
    for (let i = 0; i < 30 && t.server.starred.has("song-2"); i += 1) await page.waitForTimeout(100); // shown before the NAS knows
    check("取消单首收藏", !t.server.starred.has("song-2"));
    await page.click("#show-all");
    await t.count("3,007 首");
    check("“全部”回到所有歌", true);
    await page.click("#shuffle-list");
    await page.click("#open-queue");
    const mixed = await page.locator("#queue-list b").allTextContents();
    check(
      "随机播放打乱全部歌曲",
      (await t.text("#queue-count")) === "3,007 首" && mixed.join() !== (await t.titles()).join()
    );
  }),

  group("收藏和设置", 4188, { mock: { extraSongs: 0 }, viewport: { width: 390, height: 800 } }, async (t) => {
    const { page, server } = t;
    const heart = (title) => t.row(title).locator('[data-act="star"]').click();
    const lists = async () => (await t.text("#fixed-lists")).replace(/\s+/g, " ");
    await t.login();
    await t.row("Lights").locator(".title").click();
    await t.playing("Lights");
    // 从播放条改标记，歌单页马上跟着变
    await t.view("lists");
    await page.evaluate(() => document.querySelector("#player-star").click());
    await page.waitForFunction(() => /我的收藏\s*1 首/.test(document.querySelector("#fixed-lists").textContent));
    await page.locator("#fixed-lists .title").first().click();
    await t.count("1 首");
    check("在歌单页收藏后马上能打开", (await t.titles()).join() === "Lights");
    // 别的设备加的收藏，同步后出现在打开着的列表里
    const known = server.songs.filter((song) => ["Road", "Lossless Ape"].includes(song.title));
    for (const song of known) server.starred.add(song.id);
    await page.evaluate(() => document.querySelector("#offline-retry").click());
    await t.count("3 首");
    check("打开着的收藏跟着同步更新", true);
    await page.click('[data-facet="artist"]');
    await page.locator("#tiles .title", { hasText: "Test Artist" }).first().click();
    await t.count("2 首");
    await heart("Road");
    await t.count("1 首");
    check("取消收藏不清掉歌手筛选", /Test Artist/.test(await t.text("#opened")), await t.text("#opened"));
    await t.view("lists");
    check("收藏数量对得上", /我的收藏\s*2 首/.test(await lists()), await lists());

    // 返回时先关“更多”
    await page.click("#player-open");
    await page.click(".more .drop summary");
    await page.keyboard.press("Escape");
    const full = () => page.locator(".player.full").count();
    check("先关“更多”，播放页还在", (await full()) === 1 && !(await page.locator(".more .drop[open]").count()));
    await page.keyboard.press("Escape");
    check("再按才收起播放页", (await full()) === 0);

    // 设置首页写着现在的状态
    await t.menu("play");
    await page.selectOption("#quality", "128");
    await page.click("#menu-back");
    check("改了音质，首页跟着变", (await t.text("#now-play")).includes("128"), await t.text("#now-play"));
    await t.menu("look");
    await page.selectOption("#eink", "on");
    await page.click("#menu-back");
    check("改了显示，首页跟着变", (await t.text("#now-look")) === "墨水屏");
    await t.menu("look");
    await page.selectOption("#eink", "off");
    await t.menu("sound");
    const out = await page.locator("#eq-presets button").evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().right > document.querySelector("#menu").getBoundingClientRect().right).length);
    check("音效预设都看得到", out === 0, out);
    await t.menu("local");
    await page.evaluate(() => document.querySelector("#local-input").dispatchEvent(new Event("cancel", { bubbles: true })));
    check("没选文件时留在本机音乐", (await t.text("#menu-title")) === "本机音乐");
  }),

  group("播放", 4178, {}, async (t) => {
    const { page, server } = t;
    await t.login();
    await t.ready();
    await t.menu("play");
    await page.selectOption("#quality", "128");
    await page.click("#menu [method=dialog] .primary");
    await t.menu("play");
    await page.uncheck("#endless");
    await page.click("#menu [method=dialog] .primary");
    await t.search("night", "2 首");
    await page.click("#play-list");
    await t.playing("Lights");
    await t.finish();
    await t.playing("Road");
    check("播完自动放下一首", true);
    const streams = (id) => server.streamRequests.filter((r) => r.id === id);
    check(
      "限制 128k：高码率转码，低码率放原文件",
      streams("song-1").every((r) => r.format === "mp3" && r.maxBitRate === "128") &&
        streams("song-2").every((r) => !r.format),
      JSON.stringify(server.streamRequests)
    );
    await t.finish();
    await page.waitForFunction(() => document.querySelector("#play").getAttribute("aria-label") === "播放");
    check("队列放完后停止", (await t.text("#player-title")) === "Road");
    const plays = server.requests.filter((r) => r.method === "scrobble" && r.id === "song-1");
    check(
      "上报正在播放，过半后只计一次播放",
      plays.some((r) => r.submission === "false") && plays.filter((r) => r.submission === "true").length === 1
    );
    await page.click("#repeat");
    await page.click("#play");
    await t.playing("Road");
    await t.finish();
    await t.playing("Lights");
    check("列表循环回到第一首", true);

    await t.menu("play");
    await page.selectOption("#quality", "0");
    await page.click("#menu [method=dialog] .primary");
    server.streamRequests.length = 0;
    await t.search("lossless", "1 首");
    await page.click("#play-list");
    await t.playing("Lossless Ape");
    const cards = await page.evaluate(async () => {
      const { turns } = await import("./recommend.js");
      const names = Array.from({ length: 12 }, (_, i) => `歌手${i}`);
      const days = [0, 1, 2].map((day) => turns(names, 4, 30 + day, "me"));
      return { all: new Set(days.flat()).size, same: turns([...names].reverse(), 4, 30, "me").join() === days[0].join(), few: turns(["甲"], 4, 7, "me").length };
    });
    check("推荐页的歌手每天换，轮完一遍才重来", cards.all === 12 && cards.same && cards.few === 1, JSON.stringify(cards));
    check("浏览器不支持的格式直接请求无损转换", streams("song-ape").every((r) => r.format === "lossless"));
    await page.locator("#seek").evaluate((el) => {
      el.value = "500";
      el.dispatchEvent(new Event("input"));
      el.dispatchEvent(new Event("change"));
    });
    await page.waitForFunction(() => document.querySelector("#time").textContent.startsWith("0:3"));
    // The time on screen changes at once; the request follows.
    for (let i = 0; i < 30 && !streams("song-ape").some((r) => r.timeOffset); i += 1) await page.waitForTimeout(100);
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

    check("平时不要求双声道", server.streamRequests.every((r) => !r.stereo));
    await t.menu("play");
    await page.check("#stereo");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    server.streamRequests.length = 0;
    await t.search("broken", "1 首");
    await page.click("#play-list");
    await t.playing("Broken Original");
    check("打开开关后，向 NAS 要双声道", server.streamRequests.length > 0 && server.streamRequests.every((r) => r.stereo === "1"));
    check(
      "原文件解码失败时改用转码",
      !streams("song-broken")[0].format && streams("song-broken")[1].format === "lossless"
    );
    await t.search("dead", "1 首");
    await t.pick(0);
    await t.search("sunrise", "已选 1 / 1 首");
    await t.pick(0);
    await page.click('.columns [data-sort="artist"]'); // Format Artist first, then Second
    await page.fill("#search", "");
    await t.count("已选 2 / 3,007 首");
    await page.click("#play-list");
    await t.playing("Sunrise");
    check("坏文件提示并跳到下一首", (await t.text("#toast")).includes("Dead File"));
    check("先试原文件，再试无损转换，最后试 mp3", streams("song-dead").map((r) => r.format || "raw").join() === "raw,lossless,mp3", streams("song-dead").map((r) => r.format));
    check("放不出来的歌告诉 NAS", t.server.requests.some((r) => r.method === "qnapFailed" && r.id === "song-dead" && r.device));
  }),

  group("手机", 4179, { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page } = t;
    check("登录页无横向滚动", await t.fits());
    await t.login();
    await t.ready();
    const bar = page.locator("#sort-bar");
    check("手机上“全部”和各类排成一行", (await bar.locator("button").first().innerText()) === "全部" && (await bar.locator("[data-every]").getAttribute("aria-pressed")) === "true" && (await t.fits()));
    await bar.locator('[data-open="genre"]').tap();
    await page.locator("#sort-more button").filter({ hasText: "Pop" }).tap();
    await t.count("2 首");
    check("点一下歌单就变，选项还开着", (await page.locator("#sort-more").isVisible()) && (await bar.locator(".chosen").innerText()).trim() === "Pop" && (await t.text("#play-list")).includes("播放 2 首"));
    await page.locator("#sort-more button").filter({ hasText: "Rock" }).tap();
    await t.count("3 首");
    check("同类多选歌变多，按钮上写着选了什么", (await bar.locator(".chosen").innerText()).trim() === "Pop、Rock" && (await t.fits()));
    await bar.locator('[data-open="quality"]').tap();
    check("换一类时问要不要同时满足", (await page.locator("#sort-more .both").innerText()).includes("Pop"));
    check("返回键先收起选项", (await page.evaluate(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))) && (await page.locator("#sort-more").isHidden()));
    await bar.locator("[data-off]").tap();
    await t.count("3,007 首");
    await page.locator('#facet-tabs [data-facet="artist"]').tap();
    check("歌手页无横向滚动，一排三位", (await t.fits()) && (await page.locator("#tiles .tiles").first().locator(".tile").count()) === 3);
    await page.fill("#wall-search", "Test Artist");
    await page.locator("#tiles .title").first().tap();
    await t.count("3 首");
    check("点歌手就列出歌曲", !(await page.locator("#facet-panel.open").count()));
    const row = await page.evaluate(() => {
      const count = document.getElementById("count");
      const before = [count.className, count.textContent];
      count.classList.remove("said");
      count.textContent = "正在扫描 31,754 首…";
      const top = (id) => document.getElementById(id).getBoundingClientRect();
      const same = Math.abs(top("sort").top + top("sort").height / 2 - top("select-mode").top - top("select-mode").height / 2) < 4;
      [count.className, count.textContent] = before;
      return same;
    });
    check("读取曲库时排序按钮不掉到下一行", row);
    await t.all();
    check("选择状态无横向滚动", await t.fits());
    await page.locator("#play-list").tap();
    await t.playing("Sunrise");
    await page.locator("#next").tap();
    await t.playing("Lights");
    check("播放条无横向滚动", await t.fits());
    await page.locator("#player:not(.full) #previous").tap();
    await t.playing("Sunrise");
    check("手机底部播放条能点上一首", (await t.fits()) && (await page.locator("#player-title").evaluate((title) => title.clientWidth >= 70)));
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

  group("缓存", 4181, { mock: { seconds: 4 }, viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page, server } = t;
    const toast = (text) =>
      page.waitForFunction((value) => document.querySelector("#toast").textContent.includes(value), text);
    await page.evaluate(() => localStorage.setItem("qmp.endless", "off"));
    await t.login();
    await t.ready();
    await t.search("format artist", "3 首");
    await t.all();
    check("选中后可以缓存，按钮不撑宽页面", (await page.locator("#save-selection").isVisible()) && (await t.fits()));
    await page.locator("#save-selection").tap();
    await toast("已缓存 2 首。1 首没有成功。");
    check(
      "缓存音质是 320 时，放不了的格式缓存成 mp3",
      server.streamRequests.filter((r) => r.id === "song-ape").every((r) => r.format === "mp3" && r.maxBitRate === "320" && !r.whole)
    );
    await t.search("night", "2 首");
    await t.all();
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
    await t.finish();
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

    // The NAS has renamed a file: the song is there with another id, the saved copy is of the old one.
    const [lights] = await page.evaluate(async () => {
      const db = await new Promise((resolve) => (indexedDB.open("qmp-saved").onsuccess = ({ target }) => resolve(target.result)));
      const keys = await new Promise((resolve) => (db.transaction("sizes").objectStore("sizes").getAllKeys().onsuccess = ({ target }) => resolve(target.result)));
      const id = keys.find((key) => /^song-\d+$/.test(key));
      const stores = db.transaction(["files", "sizes"], "readwrite");
      for (const name of ["files", "sizes"]) {
        const store = stores.objectStore(name);
        store.get(id).onsuccess = ({ target }) => (store.put(target.result, "from-before"), store.delete(id));
      }
      await new Promise((resolve) => (stores.oncomplete = resolve));
      return [id];
    });
    server.moved = { "from-before": lights };
    await page.reload({ waitUntil: "domcontentloaded" });
    await t.ready();
    await page.waitForTimeout(600);
    const keys = await page.evaluate(() => new Promise((resolve) => (indexedDB.open("qmp-saved").onsuccess = ({ target }) => (target.result.transaction("files").objectStore("files").getAllKeys().onsuccess = (event) => resolve(event.target.result)))));
    check("NAS 上改了文件名，缓存过的歌不用重新下载", keys.includes(lights) && !keys.includes("from-before"), JSON.stringify(keys));

    await t.search("lights", "1 首");
    await t.all();
    check("选中的都已缓存时按钮变成删除", (await t.text("#save-selection")) === "删除缓存");
    await page.locator("#save-selection").tap();
    await toast("已删除 1 首");
    check("删除后标记消失", (await page.locator("#song-list .saved").count()) === 0);

    // 3,000 songs without a known bitrate look like lossless files.
    server.streamDelay = 300;
    await t.search("bulk", "3,000 首");
    await t.all();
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
    await t.all();
    await page.locator("#save-selection").tap();
    await page.locator("#saving").waitFor();
    await page.waitForTimeout(400);
    await page.reload();
    await page.locator("#saving").waitFor();
    check("中途关掉页面，下次接着缓存", /\/ 2,9\d\d 首/.test(await t.text("#saving-text")), await t.text("#saving-text"));

    await t.menu("saved");
    check("设置里显示缓存了多少", /已缓存 \d+ 首 · \d+ MB/.test(await t.text("#saved-status")), await t.text("#saved-status"));
    await page.locator("#saved-clear").tap();
    await page.waitForTimeout(600); // songs are still being saved meanwhile
    check("一边缓存一边删除，确认不会自己取消", (await t.text("#saved-clear")) === "确定删除");
    await page.locator("#saved-clear").tap();
    await toast("本机缓存已删除");
    await page.locator("#menu [method=dialog] .primary").tap();
    check("删除缓存要点两次确认，删完清零", (await t.text("#saved-status")).includes("还没有") );
    check("设置页无横向滚动（缓存）", await t.fits());
  }),

  group("推荐", 4182, { mock: { extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    // 60 songs by 12 artists; the listener likes 民谣 by 歌手1 and never skips it.
    for (let i = 0; i < 60; i += 1) {
      const liked = i % 12 === 1;
      server.songs.push({
        ...server.songs[0], id: `r-${i}`, title: `推荐歌 ${i}`, artist: `歌手${i % 12}`, artists: [{ name: `歌手${i % 12}` }],
        album: `辑${i % 12}`, albumId: `r-album-${i % 12}`, genres: [{ name: i % 12 < 4 ? "民谣" : "电子" }], year: i % 2 ? 1994 : 2015, duration: 200,
        playCount: liked && i < 30 ? 9 : 0, played: liked && i < 30 ? "2026-10-01T00:00:00Z" : undefined, created: "2025-01-01T00:00:00Z"
      });
    }
    await page.fill("#username", "demo");
    await page.fill("#password", "demo");
    await page.click("#login-submit");
    await page.locator("#today").waitFor();
    check("登录后先看到今日推荐，并说明理由", (await t.text("#today p")).includes("歌手1"), await t.text("#today p"));
    const shelves = await page.locator("#shelves .title b").allTextContents();
    check("有“你可能喜欢”等推荐，和四位歌手", shelves.includes("你可能喜欢") && shelves.filter((name) => name.startsWith("歌手")).length === 4, shelves);
    await page.waitForTimeout(500);
    const shared = [...server.playlists.values()].find((list) => list.name === "今日推荐");
    check("今日推荐存到 NAS，各设备一致", shared?.ids.length >= 40 && /^qnap-music \d{4}-\d\d-\d\d$/.test(shared.comment), JSON.stringify(shared));
    await page.locator('#today [data-act="open"]').click();
    const listed = await t.titles();
    check("打开后是普通歌曲列表，按推荐的顺序", listed.length > 10 && listed[0] === server.songs.find((s) => s.id === shared.ids[0]).title, listed);
    await page.reload();
    await t.view("home");
    await page.locator('#today [data-act="open"]').click();
    check("同一天重开，推荐不变", (await t.titles()).join() === listed.join());

    await t.view("home");
    await page.fill("#ask", "90年代 民谣 5首 没听过的");
    await page.press("#ask", "Enter");
    const asked = (await t.titles()).map((title) => server.songs.find((s) => s.title === title));
    check(
      "一句话生成：年代、类型、数量、没听过",
      asked.length === 5 && asked.every((s) => s.year === 1994 && s.genres[0].name === "民谣" && !s.playCount),
      JSON.stringify(asked.map((s) => s.title))
    );
    await page.click("#save-as-list");
    await page.fill("#list-name", "老民谣");
    await page.press("#list-name", "Enter");
    await t.toast("已存成歌单");
    check("推荐结果可存成歌单", [...server.playlists.values()].some((list) => list.name === "老民谣" && list.ids.length === 5));
    await t.view("home");
    await page.fill("#ask", "半小时 像歌手1");
    await page.press("#ask", "Enter");
    const half = await page.locator("#song-list .number:not(.wide)").allTextContents();
    check("按时长生成", half.length >= 8 && half.length <= 10, half.length);
    await t.view("home");
    await page.fill("#ask", "喀秋莎");
    await page.press("#ask", "Enter");
    await t.toast("没找到");
    check("曲库里没有时说清楚", true);

    await t.search("推荐歌 13", "1 首");
    await page.locator("#song-list .title").click();
    await t.playing("推荐歌 13");
    await page.click("#open-queue");
    check("放完前自动接上相近的歌", Number((await t.text("#queue-count")).match(/\d+/)[0]) > 5, await t.text("#queue-count"));
    await page.click("#queue-close");
    await page.click("#player-open");
    check("播放页可展开", await page.locator("#player-add").isVisible());
    await page.click(".more .drop summary");
    await page.click("#dislike");
    await page.waitForFunction(() => document.querySelector("#player-title").textContent !== "推荐歌 13");
    const rated = () => server.songs.find((s) => s.title === "推荐歌 13").userRating === 1;
    for (let i = 0; i < 40 && !rated(); i += 1) await page.waitForTimeout(50); // sent after the next song has started
    check("“不想听”记到 NAS 并跳过", rated());
    const now = await t.text("#player-title");
    await page.click(".more .drop summary");
    await page.click("#similar");
    check("相似歌曲", (await t.text("#active-filters")).includes(now) && !(await t.titles()).includes("推荐歌 13"));
  }),

  group("AI 推荐", 4199, { mock: { tidy: true, extraSongs: 0 } }, async (t) => {
    const { page, server } = t;
    for (let i = 0; i < 60; i += 1) {
      server.songs.push({
        ...server.songs[0], id: `r-${i}`, title: `推荐歌 ${i}`, artist: `歌手${i % 12}`, artists: [{ name: `歌手${i % 12}` }], album: `辑${i % 12}`, albumId: `r-album-${i % 12}`,
        genres: [{ name: "民谣" }], year: 1994, duration: 200, playCount: i % 12 === 1 ? 9 : 0, played: i % 12 === 1 ? "2026-10-01T00:00:00Z" : undefined, created: "2025-01-01T00:00:00Z"
      });
    }
    const picks = (kind) => server.requests.filter((r) => r.method === "qnapPick" && r.kind === kind);
    const title = (id) => server.songs.find((s) => s.id === id).title;
    await t.login();
    await t.view("home");
    await page.waitForFunction(() => document.querySelector("#today p").textContent === "今天的理由");
    check("AI 排今日推荐，并说明理由", picks("day").length === 1 && /爱听的歌手：歌手1/.test(picks("day")[0].about), picks("day"));
    check("AI 的主题歌单也在首页", (await page.locator("#shelves .title b").allTextContents())[0] === "雪夜慢歌");
    await page.waitForTimeout(400);
    const shared = [...server.playlists.values()].filter((list) => list.name === "今日推荐");
    check("AI 选的存到 NAS，不够的按规则补满", shared.length === 1 && shared[0].ids.length >= 40, JSON.stringify(shared));
    for (const song of server.songs.filter((s) => s.playCount)) server.starred.add(song.id);
    for (const song of server.songs.filter((s) => /^r-[1-3]\d$/.test(s.id))) server.starred.add(song.id);
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await t.login();
    const mixes = () => [...server.playlists.values()].filter((list) => /^qnap-music mix/.test(list.comment));
    for (let i = 0; i < 60 && mixes().length < 3; i += 1) await page.waitForTimeout(50);
    check("收藏和常听的自动整理成歌单，AI 按感觉分", mixes().map((list) => list.name).join() === "我爱听的,夜里慢慢听,路上提神", JSON.stringify(mixes()));
    await t.view("lists");
    await page.locator("#mixes .list-row").nth(2).waitFor();
    await page.locator('#mixes [data-act="edit"]').nth(1).click();
    await page.fill("#list-name", "我的夜晚");
    await page.press("#list-name", "Enter");
    await t.toast("以后不再自动更换");
    await page.locator("#lists .title", { hasText: "我的夜晚" }).waitFor();
    check("改过名的归自己", (await page.locator("#mixes .list-row").count()) === 2);
    await page.click("#mixes-again");
    await t.toast("整理好了");
    check("重新整理不动改过名的", mixes().length === 3 && [...server.playlists.values()].some((list) => list.name === "我的夜晚"));
    await page.uncheck("#mixes-on");
    await t.toast("已关掉");
    check("关掉就撤走自动的", !mixes().length && server.mixes === false && [...server.playlists.values()].some((list) => list.name === "我的夜晚"));
    await t.view("home");
    await page.fill("#ask", "像雾一样的民谣");
    await page.press("#ask", "Enter");
    await page.waitForFunction(() => document.querySelector("#active-filters").textContent.includes("AI 选的"));
    check("一句话选歌：AI 从候选里挑并起名", (await t.titles()).length === 6 && picks("wish")[0].text === "像雾一样的民谣");
    await page.locator("#song-list .title").last().click();
    await page.waitForFunction(() => Number(document.querySelector("#queue-count")?.textContent.match(/\d+/)?.[0]) === 15);
    check("放完前先按规则接 3 首，再接 AI 挑的", picks("next").length === 1);
    const now = await t.text("#player-title");
    await page.click("#player-open");
    await page.click(".more .drop summary");
    await page.click("#similar");
    await page.waitForFunction(() => document.querySelector("#active-filters").textContent.includes("相似"));
    check("相似的歌由 AI 挑", (await t.titles())[0] === now && title(picks("like")[0].seed) === now && (await t.titles()).length === 7, await t.titles());
    server.dumb = true;
    await page.click("#player-open");
    await page.click(".more .drop summary");
    await page.click("#similar");
    await page.waitForFunction(() => document.querySelectorAll("#song-list .row").length > 8);
    check("AI 出错时照样按规则推荐", true);
    await t.view("home");
    await page.fill("#ask", "像风一样的民谣");
    await page.press("#ask", "Enter");
    await page.waitForFunction(() => document.querySelector("#active-filters").textContent.includes("民谣"));
    check("AI 选不了时，一句话选歌还按条件挑", (await t.titles()).length > 6);
  }),

  group("歌单", 4183, { mock: { folders: 2, extraSongs: 5 } }, async (t) => {
    const { page, server } = t;
    await t.login();
    await t.count("12 首");
    await page.click('[data-facet="folder"]');
    check("多个目录时可按目录筛选", (await page.locator("#facet-list b").allTextContents()).sort().join() === "目录 1,目录 2");
    await page.locator("#facet-list .title").filter({ hasText: "目录 2" }).click();
    await t.count("6 首");
    await page.click("[data-clear]");
    await t.search("test artist", "3 首");
    await t.all();
    await page.click("#add-to-list");
    await page.fill("#list-name", "跑步");
    await page.press("#list-name", "Enter");
    await t.toast("已存成歌单");
    const list = () => [...server.playlists.values()].find((item) => item.name !== "今日推荐");
    check("选中的歌可以新建歌单", list().name === "跑步" && list().ids.length === 3);
    await t.search("format", "3 首");
    await t.pick(0);
    await page.click("#add-to-list");
    await page.locator("#pick-lists button").click();
    await t.toast("已加到“跑步” 1 首");
    await t.search("lights", "1 首");
    await t.all();
    await page.click("#add-to-list");
    await page.locator("#pick-lists button").click();
    await t.toast("里已经有了");
    check("加到已有歌单，重复的不加", list().ids.length === 4);

    await t.view("lists");
    check("歌单页列出名字和数量", /跑步.*4 首/.test((await page.locator("#lists .list-row").allInnerTexts()).join().replace(/\s+/g, " ")));
    await page.locator("#lists .list-row .title").click();
    await t.count("4 首");
    await t.pick(1);
    const gone = (await t.titles())[1];
    await t.more("#take-from-list");
    await t.count("3 首");
    check("从歌单移出", list().ids.length === 3 && !(await t.titles()).includes(gone));
    await page.click("#play-list");
    await page.waitForFunction(() => document.querySelector("#audio").currentTime > 0.05);
    check("歌单可整张播放", true);

    // Another device adds a song.
    list().ids.push("bulk-1");
    list().changed = "elsewhere";
    await page.reload();
    await t.view("lists");
    await page.waitForFunction(() => document.querySelector("#lists .list-row")?.innerText.includes("4 首"));
    check("别的设备改了歌单会同步过来", true);
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    await t.context.setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#lists .list-row .title").waitFor();
    check("断网也能打开歌单", true);
    await t.context.setOffline(false);
    await page.reload();
    await page.locator('[data-act="edit"]').click();
    await page.fill("#list-name", "晨跑");
    await page.press("#list-name", "Enter");
    await t.toast("已改名");
    check("改名", list().name === "晨跑");
    await page.locator('[data-act="edit"]').click();
    await page.click("#list-delete");
    await page.click("#list-delete");
    await t.toast("歌单已删除");
    check("删除歌单要确认，歌还在", !list() && server.songs.length === 12);
  }),

  group("安卓 App", 4180, { viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true }, async (t) => {
    const { page, server } = t;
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
    await page.evaluate(() => localStorage.setItem("qmp.endless", "off"));
    await page.waitForFunction(() => document.querySelector("#login-found").textContent.includes("没找到"));
    check("App 打开登录页就自动找 NAS", (await calls("find")).length === 1);
    await page.evaluate(() => (window.fakeNas = ["http://192.168.1.10:18090"]));
    await page.locator("#login-find").tap();
    await page.waitForFunction(() => document.querySelector("#login-found").textContent.includes("找到了"));
    check("找到后填好地址", (await page.inputValue("#address-home")) === "192.168.1.10");
    await page.evaluate(() => (window.fakeNas = ["http://192.168.1.10:18090", "http://192.168.1.20:18090"]));
    await page.locator("#login-find").tap();
    await page.locator("#login-found [data-address='192.168.1.20']").tap();
    check("找到几台时由人选", (await page.inputValue("#address-home")) === "192.168.1.20");
    await page.fill("#address-home", "");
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
    const before = (await calls("setQueue")).length;
    await page.evaluate(() => window.fakePhone.car());
    await shows("Road", "暂停");
    check("车机上点歌后手机界面跟着换队列，不再发回去", (await calls("setQueue")).length === before);
    check("切歌不重复发送队列", (await calls("setQueue")).length === 1);
    await page.locator("#play").tap();
    await shows("Road", "播放");
    check("界面可以暂停手机播放", (await calls("pause")).length === 1);

    await page.locator("#player-open").tap();
    check("手机播放页无横向滚动", await t.fits());
    await page.locator("#sleep-open").tap();
    await page.locator('#sleep-choices [data-minutes="45"]').tap();
    await page.waitForTimeout(100);
    check("定时交给手机，熄屏也算数", JSON.stringify((await calls("setSleep")).at(-1)) === "[2700,false]" && (await t.text("#sleep-text")) === "45 分钟");
    await page.evaluate(() => window.fakePhone.asleep());
    await t.toast("定时到了");
    check("手机到时停下，界面跟着变", (await t.text("#sleep-text")) === "定时" && (await page.getAttribute("#play", "aria-label")) === "播放");
    await page.locator("#sleep-open").tap();
    await page.locator("#sleep-choices [data-song]").tap();
    await page.waitForTimeout(100);
    check("放完这首也交给手机", JSON.stringify((await calls("setSleep")).at(-1)) === "[0,true]" && (await t.text("#sleep-text")) === "放完这首");
    await page.locator("#shuffle").tap();
    check("返回键收起播放页", await page.evaluate(() => window.qnapBack()));
    await page.reload();
    await shows("Road", "暂停");
    check("重新打开 App 自动接着放", (await calls("play")).length === 1);
    check("重新打开 App 记得随机开关", (await page.getAttribute("#shuffle", "aria-pressed")) === "true");
    await page.evaluate(() => localStorage.setItem("fake.stopped", "12-24 09:57 java.lang.IllegalStateException: 样本"));
    await page.reload();
    await shows("Road", "播放");
    check("意外停止后写明原因，不自动播放", (await t.text("#stopped-text")).includes("样本") && !(await calls("play")).length && await t.fits());
    await page.locator("#stopped-dialog button").tap();
    await page.reload();
    await shows("Road", "暂停");
    check("原因只说一次，之后照常自动播放", !(await page.locator("#stopped-dialog").isVisible()));
    await t.menu("address");
    check("设置里显示两个地址的状态", /使用中 · 5 毫秒/.test(await t.text("#route-home")) && (await t.text("#route-away")) === "连不上");
    await t.menu("play");
    await page.locator("#autoplay").uncheck();
    check("设置页无横向滚动", await t.fits());
    await page.evaluate(() => window.qnapBack());
    check("返回键先回到设置首页", await page.locator('[data-panel="start"]').isVisible());
    check("再按才关闭设置", (await page.evaluate(() => window.qnapBack())) && !(await page.evaluate(() => window.qnapBack())));
    server.other = { device: "pc", name: "电脑", song: { id: "song-1", title: "Lights" }, ids: ["song-1", "song-2"], index: 0, position: 42, playing: false, at: 5 };
    await page.reload();
    await page.waitForSelector("#follow:not([hidden])");
    await page.locator("#follow-go").tap();
    await shows("Lights", "暂停");
    check("手机上接着电脑听", JSON.stringify((await calls("seek")).at(-1)) === "[42]" && JSON.parse((await calls("setQueue")).at(-1)[0]).length === 2 && !server.places.length);
    await page.evaluate(() => window.fakePhone.advance());
    await shows("Road", "暂停");
    server.other = undefined;
    await page.reload();
    await shows("Road", "播放");
    await page.waitForTimeout(200);
    check("关闭自动播放后只恢复不出声", !(await calls("play")).length);

    await t.search("night", "2 首");
    await t.all();
    await page.locator("#save-selection").tap();
    await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("已缓存 2 首"));
    const [[songs, rate]] = await calls("save");
    check("App 里由手机下载缓存", JSON.parse(songs).length === 2 && rate === 320);
    await t.all();
    check("App 选中后按钮不撑宽页面", await t.fits());
    await t.more("#save-on-watch");
    await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("已发给手表"));
    check("App 里可以把选中的歌发到手表", JSON.parse((await calls("saveOnWatch"))[0][0]).length === 2);
    await page.locator("#only-saved").tap();
    await t.count("2 首");
    check("App 里可只看已缓存", (await page.locator("#song-list .saved").count()) === 2);

    const long = await page.evaluate(async () => {
      const { NativePlayer } = await import("./native.js");
      const songs = Array.from({ length: 2500 }, (_, i) => ({ id: `n${i}`, title: `歌${i}`, artist: "", album: "", coverArt: "", duration: 1, contentType: "", bitRate: 1 }));
      const before = window.fakePhone.calls.length;
      const one = new NativePlayer();
      one.client = { alone: true };
      one.play(songs, 2400);
      const sent = window.fakePhone.calls.slice(before).map(([name, part]) => (/Queue/.test(name) ? `${name} ${JSON.parse(part).length}` : name));
      const two = new NativePlayer();
      two.client = one.client;
      two.resume({ autoplay: false });
      await new Promise((resolve) => two.addEventListener("track", resolve, { once: true }));
      return { sent: sent.join(), count: two.queue.length, last: two.queue[2499].title, now: two.current?.title };
    });
    check("很长的队列分批交给手机，再分批取回", long.sent.startsWith("addQueue 1000,addQueue 1000,setQueue 500") && long.count === 2500 && long.last === "歌2499" && long.now === "歌2400", JSON.stringify(long));
    await page.reload();
    await page.locator("#only-saved").waitFor();
    await page.locator("#song-list .row").first().waitFor();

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

const { repair, known, genre } = await import("../web/text.js");
check(
  "乱码还原，正常的外文名不动",
  repair("È«µ¯µçÒô2014-ÃÀÊ½ºäÕ¨Íê±¬ÒôÏì-DJ°¢ÌÍ") === "全弹电音2014-美式轰炸完爆音响-DJ阿掏" &&
    repair("ÖÜ½ÜÂ×Ò") === "周杰伦" &&
    ["Björk Guðmundsdóttir", "Sigur Rós – Ágætis byrjun", "Motörhead ÆØÅ", "Naïve Çà et là", "周深"].every((name) => repair(name) === name)
);
check("没有歌手、广告类型按未知处理", !known("[Unknown Artist]") && !genre("QQ:909780808") && !genre("www.yingwenge7.com") && genre("Pop") === "Pop");

await browser.close();
const failed = results.filter((r) => r.status === "FAIL");
console.log(JSON.stringify({ result: failed.length ? "PLAYER_FAILED" : "PLAYER_OK", passed: results.length - failed.length, failed }, null, 2));
if (failed.length) process.exit(1);
