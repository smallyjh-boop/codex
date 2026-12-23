// Checks the whole server (deploy/docker-compose.yml) in a browser: first account,
// music folders, CUE albums, and every song in the library: each must play, and
// play on after a jump. Needs a NEW server without an account, with test files:
//   SERVER_URL=http://localhost:18290 node server.mjs
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PACKAGE || "playwright");
const server = process.env.SERVER_URL;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  args: ["--autoplay-policy=no-user-gesture-required"]
});
const page = await browser.newPage();
page.setDefaultTimeout(20_000);
let failed = 0;
const check = (name, passed, detail = "") => {
  failed += passed ? 0 : 1;
  console.log(passed ? "PASS" : "FAIL", name, detail);
};

await page.goto(server);
await page.locator("#first-time").waitFor();
check("第一次打开时创建账号", (await page.textContent("#login-submit")) === "创建账号");
await page.fill("#username", "tester");
await page.fill("#password", "tester-pass");
await page.click("#login-submit");
await page.locator("#app-view").waitFor();
check("建好后直接进入", true);
const second = await page.request.post(`${server}/server/setup`, { data: { username: "other", password: "other-pass" } });
check("不能再建第二个管理员", second.status() === 403, second.status());

await page.click('[data-view="songs"]');
await page.evaluate(() => localStorage.setItem("qmp.endless", "off"));
const idle = () => page.waitForFunction(() => !document.querySelector("#refresh").disabled);
let count = "";
for (let i = 0, same = 0; i < 25 && same < 3; i += 1) {
  await page.waitForTimeout(1500);
  await page.click("#open-menu");
  await idle();
  await page.click("#refresh");
  await idle();
  if (await page.locator("#menu").isVisible()) await page.click("#menu .primary");
  const now = await page.textContent("#count");
  same = now === count && /^[1-9][\d,]* 首$/.test(now) ? same + 1 : 0;
  count = now;
}
console.log("曲库", count, "|", await page.locator("#folder-list").innerText().then((t) => t.replace(/\s+/g, " ")));

check("曲库整理完成", !(await page.locator("#tidy-status").getAttribute("hidden").then((v) => v !== null)), await page.textContent("#tidy-status"));
for (const path of ["/app/", "/api/user", "/auth/login"]) {
  const inside = await page.request.get(server + path);
  check(`内核的 ${path} 不对外`, inside.status() === 404, inside.status());
}
await page.click("#open-menu");
await page.click('[data-tab="people"]');
await page.fill("#new-user", "family");
await page.fill("#new-user-password", "family-pass");
await page.click("#account-add button");
await page.locator('[data-act="remove-user"][data-value="family"]').waitFor();
const as = (name, password, path = "rest/search3?query=&songCount=500&albumCount=0&artistCount=0&") =>
  page.request.get(`${server}/${path}${path.includes("?") ? "" : "?"}u=${name}&p=${password}&v=1.16.1&c=test&f=json`);
const admin = async (name, password, form = {}) =>
  (await (await page.request.post(`${server}/rest/qnapAdmin`, { form: { u: name, p: password, v: "1.16.1", c: "test", f: "json", ...form } })).json())["subsonic-response"];
const familySongs = (await (await as("family", "family-pass")).json())["subsonic-response"].searchResult3.song?.length;
check("给家人加账号，所有目录都能听", familySongs >= Number.parseInt(count, 10), `家人 ${familySongs} 首，管理员 ${count}`);
check("家人不是管理员，看不到账号", (await admin("family", "family-pass")).qnapAdmin.users === undefined);
const sneaky = await admin("family", "family-pass", { do: "user-remove", name: "tester" });
const change = await (await as("family", "family-pass", "rest/qnapEdit?id=x&style=民谣&")).json();
check("家人不能改歌曲信息", change["subsonic-response"].status === "failed", JSON.stringify(change["subsonic-response"].error));
check("家人不能管理别人", sneaky.error?.message === "只有管理员可以这样做。", JSON.stringify(sneaky.error));
await page.click('[data-act="reset"][data-value="family"]');
await page.fill("#account-list input", "family-new");
await page.click("#account-list form .primary");
await page.locator('[data-act="remove-user"][data-value="family"]').waitFor();
check("管理员可改家人的密码", (await (await as("family", "family-new", "rest/ping")).text()).includes('"ok"'));
await page.click('[data-act="remove-user"][data-value="family"]');
await page.click('[data-act="remove-user"][data-value="family"]');
await page.locator('[data-act="remove-user"][data-value="family"]').waitFor({ state: "detached" });
check("删除后不能再登录", !(await (await as("family", "family-new", "rest/ping")).text()).includes('"ok"'));
await page.click("#menu-back");
await page.click('[data-tab="password"]');
await page.fill("#current-password", "wrong-pass");
await page.fill("#next-password", "tester-new");
await page.click("#own-password button");
await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("现在的密码不对"));
await page.fill("#current-password", "tester-pass");
await page.click("#own-password button");
await page.waitForFunction(() => document.querySelector("#toast").textContent.includes("密码已改"));
await page.reload();
await page.locator("#app-view").waitFor();
await page.waitForTimeout(800);
check("改自己的密码后不用重新登录", await page.locator("#app-view").isVisible());

const session = await page.evaluate(() => JSON.parse(localStorage.getItem("qmp.session")));
const auth = `u=${session.username}&t=${session.token}&s=${session.salt}&v=1.16.1&c=test&f=json`;
const ask = async (method) => (await (await page.request.get(`${server}/rest/${method}&${auth}`)).json())["subsonic-response"];
const { hidden, tracks } = (await ask("qnapStatus?x=1")).qnapStatus;
const songs = (await ask("search3?query=&songCount=500&albumCount=0&artistCount=0")).searchResult3.song.filter((song) => !hidden.includes(song.id));
check("整轨文件本身不再列出", hidden.length > 0, `${hidden.length} 个整轨，拆出和补上 ${tracks} 首`);
const refused = await page.request.get(`${server}/rest/stream?id=${songs.find((s) => s.suffix === "qmt")?.id}&u=tester&p=wrong&v=1.16.1&c=test&f=json`);
check("密码不对不能放", (await refused.text()).includes("Wrong username"), refused.status());

// Plays through the player's own code, several songs at a time.
const results = await page.evaluate(
  async ({ list, session }) => {
    const { SubsonicClient } = await import("./api.js");
    const { Player } = await import("./player.js");
    const { compact } = await import("./library.js");
    const one = async (song) => {
      const player = new Player(new Audio());
      player.client = new SubsonicClient({ baseUrl: location.origin, ...session });
      player.audio.muted = true;
      const until = async (test) => {
        const end = Date.now() + 9000;
        while (Date.now() < end) {
          if (test()) return true;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
      };
      player.play([compact(song)]);
      const short = !(song.duration >= 5);
      const plays = await until(() => player.audio.currentTime > (short ? 0.01 : 0.3) || player.audio.ended);
      let jumps = true;
      if (plays && !short) {
        player.seek(song.duration * 0.6);
        await new Promise((resolve) => setTimeout(resolve, 100));
        jumps = await until(() => player.position > song.duration * 0.6 + 0.2);
      }
      player.reset();
      return { name: song.path.split("/").pop(), title: song.title, album: song.album, seconds: song.duration, plays, jumps };
    };
    const out = [];
    const left = [...list];
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (left.length) out.push(await one(left.shift()));
    }));
    return out;
  },
  { list: songs, session }
);
for (const song of results.sort((a, b) => a.name.localeCompare(b.name))) {
  check(`${song.album} / ${song.title}`, song.plays && song.jumps, `${song.name} ${song.seconds} 秒${song.plays ? "" : " 放不了"}${song.jumps ? "" : " 不能拖动"}`);
}
console.log(failed ? `SERVER_FAILED ${failed}` : `SERVER_OK ${results.length} 首`);
await browser.close();
process.exit(failed ? 1 : 0);
