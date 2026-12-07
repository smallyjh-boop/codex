import { startMockSubsonic } from "./mock-subsonic.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const playwrightPath =
  process.env.PLAYWRIGHT_PACKAGE ||
  "playwright";
const { chromium } = require(playwrightPath);
const executablePath =
  process.env.CHROMIUM_EXECUTABLE ||
  "C:\\Users\\Administrator\\AppData\\Local\\ms-playwright\\chromium-1255\\chrome-win64\\chrome.exe";

const server = startMockSubsonic();
const browser = await chromium.launch({ headless: true, executablePath });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
const failedRequests = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("requestfailed", (request) => {
  failedRequests.push(`${request.method()} ${request.url()} ${request.failure()?.errorText}`);
});

try {
  await page.goto("http://127.0.0.1:4174", { waitUntil: "networkidle" });
  await page.waitForFunction(
    () => navigator.serviceWorker?.controller != null,
    null,
    { timeout: 5000 }
  );
  await page.getByRole("button", { name: "进入音乐库" }).waitFor();
  if (await page.locator(".mobile-nav").isVisible()) {
    throw new Error("Mobile navigation is visible before login");
  }

  await page.locator("#username").fill("demo");
  await page.locator("#password").fill("demo");
  await page.getByRole("button", { name: "进入音乐库" }).click();
  await page.getByText("Night Drive").waitFor();

  const albumCount = await page.locator(".album-card").count();
  if (albumCount !== 2) throw new Error(`Expected 2 albums, got ${albumCount}`);

  await page.getByText("Night Drive").click();
  await page.getByText("Lights").waitFor();
  await page.getByRole("button", { name: "播放整张专辑" }).click();
  await page.waitForFunction(() => !document.querySelector("#player").hidden);
  await page.waitForFunction(() => document.querySelector("#audio").currentTime > 0.1, null, {
    timeout: 5000
  });

  const title = await page.locator("#player-title").textContent();
  if (title !== "Lights") throw new Error(`Unexpected now playing title: ${title}`);

  await page.locator("#search-input").fill("Sunrise");
  await page.getByText("Sunrise").waitFor();
  if (errors.length) throw new Error(errors.join("\n"));
  const relevantFailures = failedRequests.filter(
    (failure) => !failure.includes("favicon.ico")
  );
  if (relevantFailures.length) {
    throw new Error(relevantFailures.join("\n"));
  }

  console.log(JSON.stringify({
    result: "E2E_OK",
    albums: albumCount,
    playback: title,
    search: "Sunrise",
    pwa: "controlled"
  }));
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
