// Feishin against a real, running deployment (desktop and phone in parallel).
//   FEISHIN_URL=http://NAS-IP:18091 NAV_USER=.. NAV_PASS=.. ALBUM="album name" node feishin.mjs
// Plays the first 6 tracks of ALBUM and seeks in one. Optional: LYRIC (a line of
// the first track's lyrics to look for), SHOTS (folder for screenshots).
import { createRequire } from "node:module";
import crypto from "node:crypto";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const BASE = (process.env.FEISHIN_URL || "http://127.0.0.1:18091").replace(/\/$/, "");
const { NAV_USER: USER = "admin", NAV_PASS: PASS, ALBUM, LYRIC, SHOTS } = process.env;
if (!PASS || !ALBUM) throw new Error("Set NAV_PASS and ALBUM");

async function api(method, params = {}) {
  const s = crypto.randomBytes(6).toString("hex");
  const t = crypto.createHash("md5").update(PASS + s).digest("hex");
  const query = new URLSearchParams({ u: USER, t, s, v: "1.16.1", c: "feishin-test", f: "json", ...params });
  const body = (await (await fetch(`${BASE}/rest/${method}.view?${query}`)).json())["subsonic-response"];
  if (body.status !== "ok") throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body;
}

const found = (await api("search3", { query: ALBUM, albumCount: 50 })).searchResult3.album || [];
const album = found.find((entry) => entry.name === ALBUM);
if (!album) throw new Error(`Album not found: ${ALBUM}`);
const loadSongs = async () => (await api("getAlbum", { id: album.id })).album.song.slice(0, 6);
const songs = await loadSongs();

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  args: ["--autoplay-policy=no-user-gesture-required"]
});
const results = [];

async function run(device, viewport, isMobile) {
  const check = (name, ok, detail = "") =>
    results.push({ name: `${device} ${name}`, status: ok ? "PASS" : "FAIL", detail: String(detail) });
  const page = await (await browser.newContext({ viewport, isMobile, hasTouch: isMobile })).newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  const shot = (name) => SHOTS && page.screenshot({ path: `${SHOTS}/${device}-${name}.png` });
  page.on("pageerror", (error) => errors.push(error.message));
  const position = () =>
    page.evaluate(() => Math.max(0, ...[...document.querySelectorAll("audio")].filter((a) => !a.paused).map((a) => a.currentTime)));
  try {
    await page.goto(BASE);
    await page.locator("input:visible:not([type=password]):not([type=search])").last().waitFor();
    const password = page.locator("input[type=password]");
    await page.locator("form", { has: password }).locator("input:visible").first().fill(USER);
    await password.fill(PASS);
    await page.locator("button[type=submit]").click();
    await page.getByRole("button", { name: "忽略" }).click(); // release notes
    check("登录", true);

    await page.goto(`${BASE}/#/library/albums/${album.id}`);
    for (const [index, song] of songs.entries()) {
      await page.getByText(song.title, { exact: true }).first().dblclick();
      if (index === 1) {
        await page.getByText("不要再显示此内容").click();
        await page.getByRole("button", { name: "确认" }).click();
      }
      const playing = await page
        .waitForFunction(
          (title) =>
            document.title.includes(title) &&
            [...document.querySelectorAll("audio")].some((a) => !a.paused && a.currentTime > 0.5),
          song.title
        )
        .then(() => true, () => false);
      check(`播放 ${song.suffix}: ${song.title}`, playing, playing ? "" : await page.title());
    }

    check("播放位置推进", (await position()) > 0.5);

    // Player details on a transcoded song if there is one, plus lyrics.
    const wanted = [songs.find((song) => ["wma", "ape", "dsf"].includes(song.suffix)) || songs[0], LYRIC && songs[0]];
    for (const [index, song] of wanted.filter(Boolean).entries()) {
      await page.goto(`${BASE}/#/library/albums/${album.id}`);
      await page.getByText(song.title, { exact: true }).first().dblclick();
      await page.waitForFunction(
        (title) => document.title.includes(title) && [...document.querySelectorAll("audio")].some((a) => !a.paused),
        song.title
      );
      const bar = viewport.height - 40;
      if (isMobile) await page.mouse.click(46, bar); // cover opens the full player
      await page.waitForTimeout(700);
      if (index === 0) {
        const track = page.locator("[class*=playerbar-slider] [class*=track], [class*=playerbar-slider-module-track]").first();
        const box = await track.boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        const middle = song.duration / 2;
        const shown = await page
          .waitForFunction(
            (min) => [...document.querySelectorAll("[role=slider]")].some((s) => Number(s.getAttribute("aria-valuemax")) !== 100 && Number(s.getAttribute("aria-valuenow")) >= min),
            middle * 0.9
          )
          .then(() => true, () => false);
        await page.waitForTimeout(1500);
        check(`拖动到一半后继续播放 (${song.suffix})`, shown && (await position()) > 0.5, await position());
        await shot("seek");
        if (isMobile) {
          await page.mouse.click(32, 32); // collapse the full player
          await page.waitForTimeout(700);
        }
      } else {
        await (isMobile ? page.locator("button:visible:has(svg)").nth(-2) : page.locator("button:visible:has(svg)").nth(-4)).click();
        check("显示歌词", await page.getByText(LYRIC).first().waitFor().then(() => true, () => false));
        await page.waitForTimeout(600);
        await shot("lyrics");
      }
    }
  } catch (error) {
    check("流程完成", false, error.message.slice(0, 400));
    await shot("error");
  }
  check("没有页面脚本错误", !errors.length, errors.join("\n"));
  return page;
}

await Promise.all([
  run("电脑", { width: 1366, height: 850 }, false),
  run("手机", { width: 390, height: 844 }, true)
]);
await browser.close();

const failed = results.filter((result) => result.status === "FAIL").length;
console.log(JSON.stringify({ result: failed ? "FEISHIN_FAILED" : "FEISHIN_OK", passed: results.length - failed, failed, checks: results }, null, 2));
if (failed) process.exit(1);
