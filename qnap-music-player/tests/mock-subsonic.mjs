import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { groupOf } from "../web/library.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), process.env.WEB_ROOT || "../web");
const song = (id, title, artist, album, extra = {}) => ({
  id, title, artist, album, albumId: `album-${album}`, artists: artist.split(" / ").map((name) => ({ name })),
  contentType: "audio/wav", duration: 1, created: "2026-01-01T00:00:00Z", ...extra
});
const baseSongs = [
  song("song-1", "Lights", "Test Artist", "Night Drive", { track: 1, year: 2016, genres: [{ name: "Pop" }], bitRate: 320 }),
  song("song-2", "Road", "Test Artist", "Night Drive", { track: 2, year: 2016, genres: [{ name: "Pop" }], bitRate: 96 }),
  song("song-3", "Sunrise", "Second Artist / Test Artist", "Morning Light", { track: 1, year: 1998, genres: [{ name: "Rock" }], bitRate: 96 }),
  // A format no browser decodes: must be requested as format=mp3 up front.
  song("song-ape", "Lossless Ape", "Format Artist", "Formats", { contentType: "audio/ape", suffix: "ape", bitDepth: 16, samplingRate: 44100, duration: 60 }),
  // Claims a playable type but the original bytes fail: must retry transcoded.
  song("song-broken", "Broken Original", "Format Artist", "Formats", { contentType: "audio/mpeg", duration: 60 }),
  // Every attempt fails: must be skipped with a message.
  song("song-dead", "Dead File", "Format Artist", "Formats", { contentType: "audio/mpeg", duration: 60 }),
  song("song-html", "<img src=x onerror=alert(1)>", "A & B", "\"Quotes\"")
];

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json"
};

function subsonic(res, body) {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ "subsonic-response": { status: "ok", version: "1.16.1", ...body } }));
}

function wav(seconds) {
  const sampleRate = 4000;
  const samples = sampleRate * seconds;
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(Math.round(Math.sin((index / sampleRate) * Math.PI * 2 * 220) * 600), 44 + index * 2);
  }
  return buffer;
}

const PASSWORD = "demo";
const md5 = (value) => crypto.createHash("md5").update(value).digest("hex");

// extraSongs: pad the library to exercise paging and long lists.
// The settings centre of our own server, in short.
function centre() {
  const view = {
    admin: true,
    me: "demo",
    share: "/share",
    scanHours: 1,
    folders: [{ id: 1, name: "Music", host: "/share/Music", path: "/music", off: false, fixed: true, songs: 3012 }],
    users: [{ name: "demo", admin: true }, { name: "mama", admin: false }],
    backups: [{ name: "2026-01-02_030405", size: 12_000_000 }],
    devices: [{ name: "x", client: "QnapMusicWeb", userName: "demo", lastSeen: "2026-01-02T03:04:05Z" }],
    bin: [{ host: "/share/Music/重复歌曲回收", count: 3, size: 12_000_000 }],
    online: {
      on: true, busy: true, done: 120, total: 3000, found: 100, near: 4, ask: 1, none: 16,
      sources: [{ key: "qq", name: "QQ 音乐", official: false, on: true, rests: "" }, { key: "itunes", name: "iTunes", official: true, on: true, rests: "" }]
    },
    ai: { url: "", model: "", hasKey: false, limit: 10000, retry: 2, pairs: 12, press: 3, auto: false, busy: false, problem: "", tokens: 0, requests: 0, artists: 61, songs: 4, batches: 3, estimate: 7500, done: 0 },
    update: { auto: true, next: "", notes: "", checked: "", problem: "", bad: "" },
    failed: 2,
    system: { version: "0.6.0", free: 5e11, total: 2e12, started: "2026-01-02T03:04:05Z", messages: ["一条记录"] }
  };
  const copy = (id, suffix, rate, drop, fixed = "") => ({ id, title: "晴天", file: `/share/Music/${id}.${suffix}`, suffix, lossless: suffix === "flac", rate, size: rate * 35_000, duration: 269, drop, fixed });
  let groups = [
    { title: "晴天", artist: "周杰伦", copies: [copy("a1", "flac", 900, false), copy("a2", "mp3", 320, false), copy("a3", "mp3", 128, true)] },
    { title: "后来", artist: "刘若英", copies: [copy("b1", "mp3", 320, false), copy("b2", "mp3", 192, true)] },
    ...Array.from({ length: 21 }, (_, i) => ({ title: `歌${i}`, artist: "某人", copies: [copy(`c${i}`, "mp3", 320, false), copy(`d${i}`, "mp3", 128, true, i ? "" : "整轨里的歌")] }))
  ];
  let same = 0;
  let auto = true;
  let binDays = 30;
  let bin = [];
  let work = null;
  const cleaning = (form) => {
    const order = form.get("do");
    const ids = form.getAll("id");
    let said = "";
    if (work) [said, work] = [work, null];
    const start = (job, done) => ((work = done), { job, done: 1, total: 2, said: "" });
    let busy = null;
    if (order === "copies-find") [same, busy] = [2, start("正在比较文件", "找到 2 个完全一样的文件。")];
    if (order === "copies-same") [same, busy] = [0, start("正在清理", "清理了 2 个。")];
    if (order === "copies-clear") {
      bin = ids.map((id) => ({ id, title: "晴天", artist: "周杰伦", file: `/share/Music/${id}.mp3`, kept: "/share/Music/a1.flac", size: 4e6, when: "" }));
      groups = groups.map((one) => ({ ...one, copies: one.copies.filter((item) => !ids.includes(item.id)) })).filter((one) => one.copies.length > 1);
      busy = start("正在清理", `清理了 ${ids.length} 个。`);
    }
    if (order === "copies-apart") groups = groups.filter((one) => one.copies[0].id !== ids[0]);
    if (order === "bin-restore") bin = ids.length ? bin.filter((one) => !ids.includes(one.id)) : [];
    if (order === "bin-days") binDays = Number(form.get("days"));
    if (order === "bin-empty") bin = form.get("doubtful") ? [] : bin.slice(0, 1).map((one) => ({ ...one, doubt: "时长对不上" }));
    if (order === "copies-auto-now") busy = start("正在清理", "移走了 1 首。");
    else if (order?.startsWith("copies-auto-")) auto = order === "copies-auto-on";
    const at = Number(form.get("offset"));
    const list = form.get("bin") === "true" ? bin : groups;
    return {
      busy: busy || { job: "", done: 0, total: 0, said }, same, sameSize: same * 5e6, checked: same ? "x" : "", auto, autoSaid: "移走了 3 首，0.1 GB。", autoAt: "2026-01-02T03:04:05Z", bin: bin.length, binDays, doubts: bin.filter((one) => one.doubt).length, binSize: bin.length * 4e6,
      list: list.slice(at, at + 20), count: list.length, drop: groups.length, dropSize: 1e8, locked: ["/share/Old"]
    };
  };
  const names = {
    auto: true,
    ready: Array.from({ length: 23 }, (_, i) => ({ id: `n${i}`, from: `${String(i + 1).padStart(2, "0")}.歌曲${i}-周杰伦[320k].mp3`, to: `周杰伦 - 歌曲${i}.mp3` })),
    open: [
      { id: "d1", from: "未知1.mp3", to: "王菲 - 红豆.mp3", why: "文件名、标签和网上对不上，先保留原名", yes: true },
      { id: "d2", from: "录音003.mp3", to: "", why: "不知道歌手" }
    ],
    done: []
  };
  const lost = (key, more) => ({ key: `/music/${key}`, file: `/share/Music/${key}`, title: "", artist: "", at: "2026-01-02T03:04:05Z", times: 0, device: "", said: "", instead: false, seconds: 0, duration: 0, type: key.split(".")[1], is: "", ...more });
  const failed = {
    swept: "2026-01-02T03:04:05Z", locked: "1",
    list: [
      lost("半首.flac", { title: "半首", artist: "某人", times: 2, device: "iPhone", said: "4 https://nas.example/secret broke", verdict: "cut", instead: true, seconds: 60, duration: 240, is: "flac" }),
      lost("锁住.ncm", { verdict: "locked", is: "ncm" })
    ]
  };
  let naming = null; // what comes when the work is done
  const renaming = (form) => {
    const order = form.get("do");
    const ids = form.getAll("id");
    let [job, said] = ["", ""];
    if (naming) [said, naming] = [naming(), null];
    const start = (name, work) => ([job, naming] = [name, work]);
    const move = (from, to, wanted) => {
      const picked = names[from].filter(wanted);
      names[from] = names[from].filter((one) => !picked.includes(one));
      names[to] = [...picked, ...names[to]];
      return picked.length;
    };
    const chosen = (one) => ids.includes(one.id);
    if (order === "names-auto-now") start("正在自动改文件名", () => `改了 ${move("ready", "done", () => true)} 首。`);
    if (order === "names-some") start("正在改文件名", () => `改好了 ${move("open", "done", chosen)} 首的文件名。`);
    if (order === "names-back") start("正在改回原名", () => `${move("done", "open", chosen)} 首改回了原来的文件名。`);
    if (order === "names-back-all") start("正在改回原名", () => `${move("done", "ready", () => true)} 首改回了原来的文件名，自动改名已关掉。`);
    if (order === "names-back-all" || order === "names-auto-off") names.auto = false;
    if (order === "names-auto-on") names.auto = true;
    if (order === "names-keep") move("ready", "open", chosen);
    const list = names[form.get("page")].filter((one) => `${one.from} ${one.to}`.includes(form.get("text")));
    const at = Number(form.get("offset"));
    return { busy: { job, done: 0, total: job ? 5 : 0, said }, auto: names.auto, said, at: "2026-01-02T03:04:05Z", halted: "", ready: names.ready.length, open: names.open.length, done: names.done.length, fine: 1200, list: list.slice(at, at + 20), count: list.length, locked: [] };
  };
  return (form) => {
    if (/^(copies|bin-)/.test(form.get("do"))) return cleaning(form);
    if (/^names/.test(form.get("do"))) return renaming(form);
    const path = form.get("path");
    const folder = view.folders.find((item) => item.path === path);
    const user = view.users.find((item) => item.name === form.get("name"));
    switch (form.get("do")) {
      case "browse":
        return { path, host: `/share/${path}`, top: !path, parent: "", folders: path ? [] : ["Books", "Download"], music: path ? 4 : 0 };
      case "failed-forget":
        failed.list = failed.list.filter((one) => one.key !== path);
        return failed;
      case "failed":
      case "failed-check":
        return failed;
      case "online-list":
        return { total: view.online.ask, list: view.online.ask ? [{ id: "x", name: "晚风", file: "晚风.mp3", title: "晚风", artist: "陈婧霏", album: "夜", source: "QQ 音乐" }] : [] };
      case "online-yes":
      case "online-no":
        view.online.ask = 0;
        break;
      case "source-on":
      case "source-off":
        view.online.sources.find((item) => item.key === form.get("name")).on = form.get("do") === "source-on";
        break;
      case "ai-set":
        Object.assign(view.ai, { url: form.get("url"), model: form.get("model"), hasKey: Boolean(form.get("key")) || view.ai.hasKey });
        break;
      case "ai-limit":
        Object.assign(view.ai, { limit: Number(form.get("limit")), retry: Number(form.get("retry")) });
        break;
      case "ai-picks-on":
      case "ai-picks-off":
        view.ai.picks = form.get("do") === "ai-picks-on";
        break;
      case "ai-try":
        view.ai.artists -= 30;
        break;
      case "update-check":
        view.update.next = "0.9.1";
        break;
      case "folder-add": {
        const name = path.replace(/^\/share\//, ""); // the server also takes other ways to write it
        if (name.startsWith("/")) return { error: "找不到这个文件夹。" };
        view.folders.push({ id: view.folders.length + 1, name, host: `/share/${name}`, path: `/host/${name}`, off: false, fixed: false, songs: 4 });
      }
        break;
      case "folder-rename":
        folder.name = form.get("name");
        break;
      case "folder-off":
      case "folder-on":
        folder.off = form.get("do") === "folder-off";
        break;
      case "folder-remove":
        view.folders = view.folders.filter((item) => item !== folder);
        break;
      case "user-folders":
        user.folders = form.get("all") ? undefined : form.getAll("library").map(Number);
        break;
      case "backup":
        view.backups.unshift({ name: "2026-01-03_030405", size: 12_000_000 });
    }
    return view;
  };
}

export function startMockSubsonic(port = 4174, { extraSongs = 0, folders = 1, tidy = false, seconds = 1 } = {}) {
  const songs = baseSongs.map((one) => ({ ...one })).concat(
    Array.from({ length: extraSongs }, (_, i) =>
      song(`bulk-${i}`, `Bulk ${i}`, `Bulk Artist ${i % 50}`, `Bulk Album ${i % 200}`, {
        created: "2025-01-01T00:00:00Z"
      })
    )
  );
  // What our own server adds to the songs (server/catalog.go).
  const report = { version: 1, busy: false, styles: ["流行", "民谣"], languages: ["华语", "英语"], kinds: ["歌曲", "串烧", "伴奏"] };
  if (tidy) {
    const add = (id, title, artist, qnap, extra) =>
      songs.push(song(id, title, artist, "整理", { qnap: { kind: "歌曲", language: "华语", double: false, ...qnap }, ...extra }));
    add("t-1", "晴天", "周杰伦", {}, { genres: [{ name: "流行" }] });
    add("t-2", "晴天", "周杰伦", { double: true }, { genres: [{ name: "流行" }] });
    add("t-3", "成都", "赵雷", {}, { genres: [{ name: "民谣" }] });
    add("t-4", "劲爆串烧", "DJ阿掏", { kind: "串烧" });
    add("t-5", "无名", "", {});
  }
  for (const one of songs) if (one.duration === 1) one.duration = seconds;
  const starred = new Set();
  const playlists = new Map(); // id -> { name, comment, changed, ids }
  let changes = 0;
  const describe = (id, full) => {
    const list = playlists.get(id);
    const { ids, ...rest } = list;
    return { id, ...rest, songCount: ids.length, ...(full ? { entry: ids.map((x) => songs.find((s) => s.id === x)) } : {}) };
  };
  const scanStatus = { scanning: false, count: songs.length, lastScan: "2026-12-01T00:00:00Z" };
  const settings = centre();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (req.method === "POST") {
      let body = "";
      for await (const part of req) body += part;
      for (const [key, value] of new URLSearchParams(body)) url.searchParams.append(key, value);
    }
    if (url.pathname.startsWith("/rest/")) {
      const salt = url.searchParams.get("s") || "";
      if (
        url.searchParams.get("u") !== "demo" ||
        url.searchParams.get("t") !== md5(PASSWORD + salt)
      ) {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({
          "subsonic-response": { status: "failed", version: "1.16.1", error: { code: 40, message: "Wrong username or password" } }
        }));
      }
      const method = url.pathname.split("/").pop().replace(/\.view$/, "");
      server.requests.push({ method, ...Object.fromEntries(url.searchParams) });
      if (method === "qnapApp" && url.searchParams.get("kind") === "pc-update" && server.pcUpdate) {
        if (!url.searchParams.get("get")) return subsonic(res, { qnapApp: server.pcUpdate.news });
        res.writeHead(200);
        return res.end(server.pcUpdate.raw);
      }
      if (method === "ping") return subsonic(res, { type: "mock", serverVersion: "1.0" });
      if (method === "star" || method === "unstar") {
        for (const id of url.searchParams.getAll("id")) starred[method === "star" ? "add" : "delete"](id);
        return subsonic(res, {});
      }
      if (method === "getStarred2") {
        return subsonic(res, { starred2: { song: songs.filter((entry) => starred.has(entry.id)) } });
      }
      const all = (name) => url.searchParams.getAll(name);
      const one = (name) => url.searchParams.get(name);
      if (method === "getMusicFolders") {
        return subsonic(res, { musicFolders: { musicFolder: Array.from({ length: folders }, (_, i) => ({ id: i + 1, name: `目录 ${i + 1}` })) } });
      }
      if (method === "setRating") {
        songs.find((entry) => entry.id === one("id")).userRating = Number(one("rating"));
        return subsonic(res, {});
      }
      if (method === "getPlaylists") return subsonic(res, { playlists: { playlist: [...playlists.keys()].map((id) => describe(id)) } });
      if (method === "getPlaylist") return subsonic(res, { playlist: describe(one("id"), true) });
      if (method === "deletePlaylist") {
        playlists.delete(one("id"));
        return subsonic(res, {});
      }
      if (method === "createPlaylist") {
        changes += 1;
        const id = one("playlistId") || `list-${changes}`;
        playlists.set(id, { comment: "", ...playlists.get(id), ...(one("name") ? { name: one("name") } : {}), ids: all("songId"), changed: String(changes) });
        return subsonic(res, { playlist: describe(id, true) });
      }
      if (method === "updatePlaylist") {
        changes += 1;
        const list = playlists.get(one("playlistId"));
        const gone = new Set(all("songIndexToRemove").map(Number));
        list.ids = list.ids.filter((_, i) => !gone.has(i)).concat(all("songIdToAdd"));
        for (const key of ["name", "comment"]) if (one(key) !== null) list[key] = one(key);
        list.changed = String(changes);
        return subsonic(res, {});
      }
      if (tidy && method === "qnapStatus") {
        return subsonic(res, { qnapStatus: { admin: true, folders: [], tracks: 0, hidden: [], ai: true, picks: true, mixes: server.mixes, tidy: { ...report, report: { songs: songs.length, named: 3, nameless: 1, doubles: 1 } } } });
      }
      if (tidy && method === "qnapAdmin") {
        return subsonic(res, { qnapAdmin: settings(url.searchParams) });
      }
      if (tidy && method === "qnapEdit") {
        for (const entry of songs.filter((item) => all("id").includes(item.id))) {
          if (one("artist")) Object.assign(entry, { artist: one("artist"), artists: [{ name: one("artist") }] });
          if (one("style")) entry.genres = [{ name: one("style") }];
        }
        report.version += 1;
        return subsonic(res, {});
      }
      if (method === "getLyricsBySongId") {
        const line = Array.from({ length: 30 }, (_, i) => ({ start: i * 250, value: `第 ${i + 1} 句` }));
        return subsonic(res, { lyricsList: { structuredLyrics: one("id") === "song-1" ? [{ lang: "zho", synced: true, line }] : [] } });
      }
      if (tidy && method === "qnapMix") {
        server.mixes = one("on") === "true";
        return subsonic(res, {});
      }
      if (tidy && method === "qnapWish") return subsonic(res, { qnapWish: { styles: ["民谣"], languages: [], scenes: [], artists: [], from: 0, to: 0, count: 0 } });
      if (tidy && method === "qnapPick") {
        const ids = all("id");
        const list = (name, pick) => ({ name, detail: `${name}的理由`, ids: pick });
        const kind = one("kind");
        if (server.dumb) return subsonic(res, { status: "failed", error: { code: 0, message: "AI 接口出错" } });
        return subsonic(res, { qnapPick: { lists: kind === "mix" ? [list("夜里慢慢听", ids.slice(0, 12)), list("路上提神", ids.slice(12, 24))] : kind === "day" ? [list("今天", ids.slice(0, 12)), list("雪夜慢歌", ids.slice(3, 11))] : [list("AI 选的", ids.slice(-6).reverse())] } });
      }
      if (method === "qnapMoved" && (tidy || server.moved)) return subsonic(res, { qnapMoved: { songs: Object.fromEntries(all("id").filter((id) => server.moved?.[id]).map((id) => [id, server.moved[id]])) } });
      if (method === "scrobble") return subsonic(res, {});
      if (method === "getScanStatus") return subsonic(res, { scanStatus });
      if (method === "startScan") {
        songs.push(song(`song-new${songs.some((entry) => entry.id === "song-new") ? songs.length : ""}`, "Fresh Upload", "New Artist", "New Album", { created: "2026-12-20T00:00:00Z" }));
        scanStatus.count += 1;
        scanStatus.lastScan = "2026-12-20T00:00:00Z";
        return subsonic(res, { scanStatus });
      }
      if (method === "search3") {
        const offset = Number(url.searchParams.get("songOffset") || 0);
        const count = Number(url.searchParams.get("songCount") || 20);
        const folder = one("musicFolderId");
        const inside = folder ? songs.filter((_, i) => (i % folders) + 1 === Number(folder)) : songs;
        const page = inside.slice(offset, offset + count);
        return subsonic(res, {
          searchResult3: {
            song: page.map((entry) => (starred.has(entry.id) ? { ...entry, starred: "2026-01-01" } : entry))
          }
        });
      }
      if (method === "qnapLoudness" && !server.old) {
        const ids = url.searchParams.get("ids").split(",");
        server.measured.push(ids);
        await new Promise((resolve) => setTimeout(resolve, server.measuring || 0));
        const levels = { "song-1": -8, "song-2": -22, "song-3": -10 };
        return subsonic(res, { qnapLoudness: { levels: Object.fromEntries(ids.filter((id) => levels[id]).map((id) => [id, levels[id]])) } });
      }
      if (method === "qnapHeard" && !server.old) {
        for (const event of JSON.parse(one("events"))) server.heard.push(event);
        return subsonic(res, { qnapHeard: { last: server.heard.length, since: Number(one("since")), events: server.heard.slice(Number(one("since"))) } });
      }
      if (method === "qnapCast" && !server.old) {
        const { cast } = server;
        const order = one("do");
        if (order !== "state") cast.orders.push([order, Object.fromEntries(["songs", "index", "position", "volume", "found", "base", "repeat"].map((key) => [key, one(key)]).filter(([, value]) => value !== undefined && value !== null))]);
        if (order === "find") return subsonic(res, { qnapCast: { screens: cast.screens } });
        if (order === "start") cast.now = { on: true, screen: one("screen"), name: "客厅电视", volume: 20, repeat: "off", sleep: 0, problem: "" };
        if (order === "stop") cast.now = null;
        const { now } = cast;
        if (now) {
          if (one("songs")) now.ids = one("songs").split(",");
          if (["start", "queue", "jump"].includes(order)) Object.assign(now, { index: Number(one("index")), playing: true, moving: true, duration: 100 });
          if (one("position")) now.position = Number(one("position"));
          else if (order === "jump") now.position = 0;
          if (order === "play" || order === "pause") now.playing = now.moving = order === "play";
          if (order === "volume") now.volume = Number(one("volume"));
          if (one("serial")) now.serial = Number(one("serial"));
        }
        return subsonic(res, { qnapCast: now || { on: false, problem: cast.problem } });
      }
      if (method === "qnapPlace" && !server.old) {
        if (url.searchParams.has("index")) {
          server.places.push(Object.fromEntries(url.searchParams));
          return subsonic(res, { qnapPlace: {} });
        }
        return subsonic(res, { qnapPlace: { other: server.other } });
      }
      if (method === "qnapSongs" && !server.old) {
        const folder = one("musicFolderId");
        const inside = (folder ? songs.filter((_, i) => (i % folders) + 1 === Number(folder)) : songs).map((entry) => (starred.has(entry.id) ? { ...entry, starred: "2026-01-01" } : entry));
        const byGroup = Array.from({ length: 2048 }, () => []);
        for (const entry of inside) byGroup[groupOf(entry.id)].push(entry);
        const mark = (list) => crypto.createHash("md5").update(JSON.stringify(list)).digest("hex").slice(0, 8);
        const known = (one("marks") || "").match(/.{8}/g) || Array(2048).fill("--------");
        const changed = [];
        const sent = [];
        let left = 0;
        byGroup.forEach((list, i) => {
          if (known[i] === mark(list)) return;
          if (sent.length >= 2000) return (left += list.length + 1);
          known[i] = mark(list);
          changed.push(i);
          sent.push(...list);
        });
        server.songsSent.push(sent.length);
        return subsonic(res, { qnapSongs: { marks: known.join(""), groups: changed, songs: sent, left, token: left ? "t" : "" } });
      }
      if (method === "stream") {
        server.streamRequests.push(Object.fromEntries(url.searchParams));
        const transcoded = ["mp3", "lossless"].includes(url.searchParams.get("format"));
        if (url.searchParams.get("id") === "song-dead") {
          res.writeHead(404);
          return res.end();
        }
        if (url.searchParams.get("id") === "song-ape" && !transcoded) {
          res.writeHead(200, { "Content-Type": "audio/ape" });
          return res.end(Buffer.from("MAC not decodable"));
        }
        if (url.searchParams.get("id") === "song-broken" && !transcoded) {
          res.writeHead(200, { "Content-Type": "audio/mpeg" });
          return res.end(Buffer.alloc(512, 7));
        }
        const audio = wav(seconds);
        if (server.streamDelay) await new Promise((resolve) => setTimeout(resolve, server.streamDelay));
        const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "") || [];
        const part = from ? audio.subarray(Number(from), to ? Number(to) + 1 : undefined) : audio;
        res.writeHead(from ? 206 : 200, {
          "Content-Type": "audio/wav",
          "Content-Length": part.length,
          "Accept-Ranges": "bytes",
          ...(from && { "Content-Range": `bytes ${from}-${Number(from) + part.length - 1}/${audio.length}` })
        });
        return res.end(part);
      }
      if (method === "getCoverArt") {
        if (one("none") && !/good/.test(one("id"))) return res.writeHead(404).end();
        res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
        return res.end(fs.readFileSync(path.join(root, "icon.svg")));
      }
      return subsonic(res, {});
    }

    const filePath = path.resolve(root, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
    if (!filePath.startsWith(root)) {
      res.writeHead(403);
      return res.end();
    }
    fs.readFile(filePath, (error, data) => {
      if (error) {
        res.writeHead(404);
        return res.end("Not found");
      }
      res.writeHead(200, {
        "Content-Type": mime[path.extname(filePath)] || "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Version": server.version
      });
      res.end(data);
    });
  });
  server.streamRequests = [];
  server.songsSent = [];
  server.measured = []; // ids asked together
  server.places = []; // what devices told
  server.heard = []; // played and skipped, from all devices
  server.cast = { orders: [], now: null, screens: [{ id: "uuid:tv", name: "客厅电视", model: "TV 1" }], problem: "" };
  server.other = undefined; // what another device was playing
  server.songs = songs;
  server.requests = [];
  server.version = "1.0.0";
  server.mixes = true;
  server.starred = starred;
  server.playlists = playlists;
  server.songs = songs;
  server.listen(port, "127.0.0.1");
  return server;
}

if (import.meta.url === `file:///${process.argv[1].replaceAll("\\", "/")}`) {
  startMockSubsonic();
  console.log("MOCK_READY=http://127.0.0.1:4174");
}
