// Library browsing, paging, remembered login, scrobbling, quality cap, scan.
import { createRequire } from "node:module";
import { startMockSubsonic } from "./mock-subsonic.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const executablePath = process.env.CHROMIUM_EXECUTABLE || undefined;

const PORT = 4176;
// 2 real + 128 padding albums = 130: three pages of 60.
const server = startMockSubsonic(PORT, { extraAlbums: 128 });
const browser = await chromium.launch({ headless: true, executablePath });
const results = [];
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) results.push({ name, status: "PASS" });
  else {
    failures += 1;
    results.push({ name, status: "FAIL", detail });
  }
}

const requests = (method) => server.requests.filter((r) => r.method === method);

async function newPage(context) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return { page, errors };
}

async function login(page, { remember = true } = {}) {
  await page.goto(`http://127.0.0.1:${PORT}`, { waitUntil: "networkidle" });
  await page.locator("#username").fill("demo");
  await page.locator("#password").fill("demo");
  await page.locator("#remember-login").setChecked(remember);
  await page.getByRole("button", { name: "进入音乐库" }).click();
  await page.locator("#app-view").waitFor({ state: "visible" });
}

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const { page, errors } = await newPage(context);

  // --- Remembered login
  await login(page);
  const session = await page.evaluate(() => JSON.parse(localStorage.getItem("qmp.session")));
  check(
    "保持登录只保存令牌，不保存密码",
    session?.token?.length === 32 &&
      session.salt &&
      session.password === undefined &&
      // "demo" is both username and password: only the username may match.
      Object.entries(session).every(([key, value]) => key === "username" || value !== "demo"),
    JSON.stringify(session)
  );
  server.requests.length = 0;
  await page.reload({ waitUntil: "networkidle" });
  await page.locator("#app-view").waitFor({ state: "visible", timeout: 5000 });
  check("刷新页面后自动登录", await page.locator("#login-view").isHidden());

  // --- Album paging (130 albums, pages of 60)
  await page.locator(".album-card").nth(59).waitFor();
  const firstPage = await page.locator(".album-card").count();
  await page.locator("#album-more").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelectorAll(".album-card").length >= 120);
  await page.locator("#album-more").scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelectorAll(".album-card").length === 130);
  await page.waitForTimeout(300);
  const offsets = requests("getAlbumList2").map((r) => r.offset);
  check(
    "专辑分页加载到底且不重复",
    firstPage === 60 &&
      (await page.locator(".album-card").count()) === 130 &&
      (await page.locator("#album-more").isHidden()) &&
      new Set(offsets).size === offsets.length,
    JSON.stringify({ firstPage, offsets })
  );

  await page.locator("#album-sort").selectOption("recent");
  await page.getByText("还没有播放记录").waitFor();
  check("切换排序为最近播放（空）显示提示", (await page.locator(".album-card").count()) === 0);
  await page.locator("#album-sort").selectOption("newest");
  await page.locator(".album-card").nth(59).waitFor();

  // --- Artists
  await page.locator(".mobile-nav .nav-item", { hasText: "艺术家" }).click();
  await page.locator(".artist-row").first().waitFor();
  check(
    "艺术家列表分批渲染",
    (await page.locator(".artist-row").count()) === 300 &&
      (await page.locator("#artist-more").isVisible()) &&
      (await page.locator("#artist-count").textContent()).includes("652"),
    await page.locator("#artist-count").textContent()
  );
  await page.locator("#artist-filter").fill("test");
  check("艺术家筛选", (await page.locator(".artist-row").count()) === 1);
  await page.locator(".artist-row", { hasText: "Test Artist" }).click();
  await page.locator("#artist-detail .album-card").first().waitFor();
  await page.locator("#artist-detail .album-card").first().click();
  await page.getByText("Lights").waitFor();
  await page.locator("#album-back").click();
  check("从艺术家进入专辑后返回艺术家页", await page.locator("#artist-page").isVisible());

  // --- Quality cap and scrobble
  await page.locator(".mobile-nav .nav-item", { hasText: "设置" }).click();
  await page.locator("#quality").selectOption("128");
  await page.locator(".mobile-nav .nav-item", { hasText: "艺术家" }).click();
  await page.locator(".artist-row", { hasText: "Test Artist" }).click();
  await page.locator("#play-artist").click();
  await page.waitForFunction(() => document.querySelector("#audio").currentTime > 0.6);
  await page.waitForTimeout(300);
  const lights = server.streamRequests.filter((r) => r.id === "song-1");
  check(
    "限制 128k 时 320k 歌曲请求转码",
    lights.length && lights.every((r) => r.format === "mp3" && r.maxBitRate === "128"),
    JSON.stringify(lights)
  );
  const scrobbles = requests("scrobble").filter((r) => r.id === "song-1");
  check(
    "播放上报：开始时 now playing，过半后计入播放次数",
    scrobbles.some((r) => r.submission === "false") &&
      scrobbles.filter((r) => r.submission === "true").length === 1,
    JSON.stringify(scrobbles)
  );
  await page.locator("#next-button").click();
  await page.waitForFunction(() => document.querySelector("#player-title").textContent === "Road");
  await page.waitForTimeout(300);
  const road = server.streamRequests.filter((r) => r.id === "song-2");
  check(
    "低于上限的 96k 歌曲直接播放原文件",
    road.length && road.every((r) => !r.format),
    JSON.stringify(road)
  );

  // --- Scan
  await page.locator(".mobile-nav .nav-item", { hasText: "设置" }).click();
  await page.locator("#library-status").filter({ hasText: "首歌曲" }).waitFor();
  await page.locator("#scan-button").click();
  await page.waitForFunction(() => document.querySelector("#library-status").textContent.includes("4 首"));
  check("设置页扫描曲库并刷新数量", requests("startScan").length === 1);

  // --- Logout clears the saved session
  await page.locator("#settings-logout").click();
  await page.reload({ waitUntil: "networkidle" });
  check(
    "断开后清除令牌，刷新需重新登录",
    (await page.locator("#login-view").isVisible()) &&
      (await page.evaluate(() => localStorage.getItem("qmp.session"))) === null
  );

  // --- A token that no longer works (password changed) is dropped
  await page.evaluate(() =>
    localStorage.setItem(
      "qmp.session",
      JSON.stringify({ server: location.origin, username: "demo", token: "0".repeat(32), salt: "x" })
    )
  );
  await page.reload({ waitUntil: "networkidle" });
  await page.locator("#login-error").waitFor({ state: "visible" });
  check(
    "失效令牌自动清除并提示",
    (await page.evaluate(() => localStorage.getItem("qmp.session"))) === null &&
      (await page.locator("#login-error").textContent()).includes("自动登录失败")
  );

  // --- Not remembering leaves nothing behind
  const second = await newPage(await browser.newContext());
  await login(second.page, { remember: false });
  check(
    "不勾选保持登录时不保存令牌",
    (await second.page.evaluate(() => localStorage.getItem("qmp.session"))) === null
  );

  check("没有页面脚本错误", !errors.length && !second.errors.length, errors.concat(second.errors).join("\n"));
} catch (error) {
  failures += 1;
  results.push({ name: "功能测试未完成", status: "FAIL", detail: error.stack || String(error) });
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

console.log(
  JSON.stringify(
    {
      result: failures ? "FEATURES_FAILED" : "FEATURES_OK",
      passed: results.filter((r) => r.status === "PASS").length,
      failed: failures,
      checks: results
    },
    null,
    2
  )
);
if (failures) process.exit(1);
