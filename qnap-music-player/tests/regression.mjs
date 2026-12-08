import { createRequire } from "node:module";
import { startMockSubsonic } from "./mock-subsonic.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require(
  process.env.PLAYWRIGHT_PACKAGE || "playwright"
);
const executablePath =
  process.env.CHROMIUM_EXECUTABLE || undefined;

const server = startMockSubsonic(4175);
const browser = await chromium.launch({ headless: true, executablePath });
const results = [];
let failures = 0;

function check(name, condition, detail = "") {
  if (condition) {
    results.push({ name, status: "PASS" });
  } else {
    failures += 1;
    results.push({ name, status: "FAIL", detail });
  }
}

async function createPage(viewport = { width: 390, height: 844 }) {
  const page = await browser.newPage({ viewport });
  const consoleErrors = [];
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  await page.goto("http://127.0.0.1:4175", { waitUntil: "networkidle" });
  return { page, consoleErrors };
}

async function login(page, username = "demo", password = "demo") {
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "进入音乐库" }).click();
}

try {
  const primary = await createPage();
  const page = primary.page;

  check(
    "未登录时不显示移动导航",
    !(await page.locator(".mobile-nav").isVisible())
  );
  check(
    "登录服务地址默认同源",
    (await page.locator("#server-url").inputValue()).endsWith(":4175")
  );

  await page.locator("#username").fill("wrong");
  await page.locator("#password").fill("wrong");
  await page.getByRole("button", { name: "进入音乐库" }).click();
  await page.locator("#login-error").waitFor({ state: "visible" });
  await page.waitForTimeout(250);
  const wrongLoginSnapshot = await page.evaluate(() => ({
    appHidden: document.querySelector("#app-view").hidden,
    loginVisible: !document.querySelector("#login-view").hidden,
    error: document.querySelector("#login-error").textContent,
    errorHidden: document.querySelector("#login-error").hidden,
    server: document.querySelector("#server-url").value,
    username: document.querySelector("#username").value
  }));
  check(
    "错误账号显示错误而不切换页面",
    wrongLoginSnapshot.appHidden &&
      wrongLoginSnapshot.loginVisible &&
      !wrongLoginSnapshot.errorHidden &&
      wrongLoginSnapshot.error.includes("Wrong"),
    JSON.stringify(wrongLoginSnapshot)
  );

  await page.locator("#server-url").fill("notaurl");
  await page.locator("#username").fill("demo");
  await page.locator("#password").fill("demo");
  await page.getByRole("button", { name: "进入音乐库" }).click();
  await page.locator("#login-error").waitFor({ state: "visible" });
  await page.waitForTimeout(250);
  check(
    "非法服务器地址不会崩溃",
    (await page.locator("#app-view").getAttribute("hidden")) !== null
  );

  await page.reload({ waitUntil: "networkidle" });
  const reloadSnapshot = await page.evaluate(() => ({
    server: document.querySelector("#server-url").value,
    username: document.querySelector("#username").value,
    password: document.querySelector("#password").value,
    storedServer: localStorage.getItem("qmp.server"),
    storedUsername: localStorage.getItem("qmp.username")
  }));
  check(
    "刷新后不持久化密码",
    reloadSnapshot.password === "",
    JSON.stringify(reloadSnapshot)
  );
  check(
    "刷新后保留服务器和用户名",
    reloadSnapshot.username === "wrong" &&
      reloadSnapshot.server.endsWith(":4175") &&
      reloadSnapshot.storedUsername === "wrong",
    JSON.stringify(reloadSnapshot)
  );

  await page.locator("#username").fill("demo");
  await page.locator("#password").fill("demo");
  await login(page);
  await page.getByText("Night Drive").waitFor();
  check("登录后隐藏登录页", await page.locator("#login-view").isHidden());
  check("最近专辑共 2 张", (await page.locator(".album-card").count()) === 2);
  check(
    "专辑封面加载",
    await page.locator(".album-cover img").first().evaluate(
      (image) => image.complete && image.naturalWidth > 0
    )
  );

  await page.getByText("Night Drive").click();
  await page.getByText("Lights").waitFor();
  check("专辑内歌曲数正确", (await page.locator(".song-row").count()) === 2);

  await page.getByRole("button", { name: "播放整张专辑" }).click();
  await page.waitForFunction(
    () => document.querySelector("#audio").currentTime > 0.05,
    null,
    { timeout: 5000 }
  );
  check(
    "专辑播放开始并显示当前歌曲",
    (await page.locator("#player-title").textContent()) === "Lights"
  );

  await page.locator("#play-button").click();
  await page.waitForFunction(
    () => document.querySelector("#audio").paused &&
      document.querySelector("#play-button").textContent === "▶"
  );
  check("暂停按钮更新为播放", (await page.locator("#play-button").textContent()) === "▶");
  await page.locator("#play-button").click();
  await page.waitForFunction(
    () => document.querySelector("#audio").currentTime > 0.05
  );

  await page.locator("#next-button").click();
  await page.waitForFunction(
    () => document.querySelector("#player-title").textContent === "Road"
  );
  check("下一首切换正确", true);

  await page.locator("#next-button").click();
  await page.waitForFunction(
    () => document.querySelector("#audio").paused && document.querySelector("#audio").currentTime === 0
  );
  check("队列末尾停止而不越界", true);

  const primaryViewportIsMobile = await page.evaluate(
    () => window.matchMedia("(max-width: 900px)").matches
  );
  if (primaryViewportIsMobile) {
    await page.locator(".mobile-nav .nav-item").filter({ hasText: "队列" }).click();
  } else {
    await page.locator("#queue-toggle").click();
  }
  check("队列面板打开", await page.locator("#queue-panel").isVisible());
  check("队列保留 2 首", (await page.locator(".queue-item").count()) === 2);
  await page.locator("#queue-close").click();
  check("队列面板关闭", await page.locator("#queue-panel").isHidden());

  await page.locator("#search-input").fill("Sunrise");
  await page.getByText("Sunrise").waitFor();
  check("搜索结果包含 Sunrise", true);

  await page.locator("#search-input").fill("nonexistent-track");
  await page.getByText("没有匹配结果").waitFor();
  check("无结果状态正确", true);

  const logoutSelector = (await page.locator("#mobile-logout").isVisible())
    ? "#mobile-logout"
    : "#logout-button";
  await page.locator(logoutSelector).click();
  check("断开后返回登录页", await page.locator("#login-view").isVisible());
  check(
    "断开后没有播放器或队列残留",
    (await page.locator("#player").isHidden()) &&
      (await page.locator("#queue-panel").isHidden())
  );

  const mobile = await createPage({ width: 360, height: 740 });
  check(
    "360px 手机布局无横向滚动",
    await mobile.page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
    )
  );
  await login(mobile.page);
  await mobile.page.getByText("Night Drive").waitFor();
  check(
    "手机登录后可浏览专辑",
    (await mobile.page.locator(".album-card").count()) === 2
  );

  const desktop = await createPage({ width: 1440, height: 900 });
  await login(desktop.page);
  await desktop.page.getByText("Night Drive").waitFor();
  check(
    "桌面布局显示侧栏",
    await desktop.page.locator(".sidebar").isVisible()
  );
  check(
    "桌面布局无横向滚动",
    await desktop.page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
    )
  );

  check(
    "PWA 已受 Service Worker 控制",
    await mobile.page.evaluate(
      () => navigator.serviceWorker?.controller != null
    )
  );

  await mobile.page.context().setOffline(true);
  try {
    await mobile.page.reload({ waitUntil: "domcontentloaded" });
    await mobile.page.locator("#login-view").waitFor({ state: "visible" });
    check("断网时 PWA 壳仍可启动", true);
  } finally {
    await mobile.page.context().setOffline(false);
  }

  // Formats the browser cannot decode are transcoded by the server.
  const formats = await createPage();
  await login(formats.page);
  await formats.page.locator(".album-card").first().waitFor();
  async function playFromSearch(title) {
    const page = formats.page;
    server.streamRequests.length = 0;
    await page.locator("#search-input").fill(title);
    await page.locator("#search-results .song-row", { hasText: title }).click();
    return page
      .waitForFunction(() => document.querySelector("#audio").currentTime > 0.1, null, { timeout: 5000 })
      .then(() => true, () => false);
  }
  const apePlays = await playFromSearch("Lossless Ape");
  check(
    "浏览器不支持的格式直接请求转码",
    apePlays &&
      server.streamRequests.length >= 1 &&
      server.streamRequests.every((r) => r.format === "mp3"),
    JSON.stringify(server.streamRequests)
  );

  await formats.page.locator("#seek").evaluate((el) => {
    el.value = "500";
    el.dispatchEvent(new Event("change"));
  });
  await formats.page.waitForTimeout(400);
  check(
    "转码流拖动进度按 timeOffset 重新请求",
    server.streamRequests.some((r) => r.format === "mp3" && r.timeOffset === "30") &&
      (await formats.page.locator("#elapsed").textContent()).startsWith("0:3"),
    JSON.stringify(server.streamRequests)
  );

  const brokenPlays = await playFromSearch("Broken Original");
  check(
    "原始文件解码失败时自动改用转码重试",
    brokenPlays &&
      !server.streamRequests[0]?.format &&
      server.streamRequests.some((r) => r.format === "mp3") &&
      (await formats.page.locator("#toast").isHidden()) &&
      formats.consoleErrors.filter((m) => !m.includes("Failed to load resource")).length === 0,
    JSON.stringify(server.streamRequests) + formats.consoleErrors.join("\n")
  );
  await formats.page.close();

  check(
    "主流程没有非预期浏览器脚本错误",
    primary.consoleErrors.filter(
      (message) =>
        !message.includes("401") &&
        !message.includes("Failed to load resource")
    ).length === 0,
    primary.consoleErrors.join("\n")
  );

  await desktop.page.close();
  await mobile.page.close();
  await page.close();
} catch (error) {
  failures += 1;
  results.push({
    name: "回归测试未完成",
    status: "FAIL",
    detail: error.stack || String(error)
  });
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

console.log(
  JSON.stringify(
    {
      result: failures ? "REGRESSION_FAILED" : "REGRESSION_OK",
      passed: results.filter((result) => result.status === "PASS").length,
      failed: failures,
      checks: results
    },
    null,
    2
  )
);

if (failures) process.exit(1);
