// Stands in for the NAS in the demo page: invented songs, music computed on the
// spot, and a switch that cuts the "network". Nothing leaves the page.

import { SubsonicClient } from "../web/api.js";

const ARTISTS = [
  ["林晚舟", "流行", ["夏夜的信", "海边慢车", "月台", "旧相册", "风从南边来", "十二楼的灯", "晴天以后", "等雨停"], "慢车", 2019],
  ["陈北川", "民谣", ["山谷里", "麦田", "北方来信", "炉火", "过河", "老房子", "小镇青年"], "山谷里", 2014],
  ["Blue Harbor", "Jazz", ["Blue Lamp", "Midnight Ferry", "Paper Moon Street", "Slow Tide", "Window Seat", "After Closing"], "Blue Lamp", 2008],
  ["The Paper Kites Club", "Rock", ["Run the Lights", "Static", "Northbound", "Glass City", "Wide Awake"], "Northbound", 1998],
  ["许愿树", "流行", ["第一颗星", "糖果纸", "放学路上", "纸飞机", "明天见"], "纸飞机", 2022],
  ["沈默", "古典", ["夜曲 第一号", "夜曲 第二号", "雪落无声", "湖面", "清晨练习曲"], "湖面", 1987],
  ["Nova Drive", "Electronic", ["Neon Rain", "Afterglow", "Pulse", "Skyline", "Night Bus"], "Afterglow", 2021],
  ["老街乐队", "摇滚", ["街口", "十字路", "铁皮屋", "热浪", "末班地铁"], "热浪", 1995]
];

const SCENES = [["开车"], ["安静", "睡前"], ["安静"], ["开车", "运动"], ["怀旧"], ["睡前", "安静"], ["运动", "聚会"], ["怀旧", "开车"]];

const songs = [];
ARTISTS.forEach(([artist, genre, titles, album, year], a) =>
  titles.forEach((title, t) => {
    const seed = a * 17 + t * 5;
    songs.push({
      id: `demo-${songs.length}`,
      title,
      artist,
      artists: [{ name: artist }],
      album,
      albumId: `album-${a}`,
      genres: [{ name: genre }],
      qnap: { kind: "歌曲", language: /[\u4e00-\u9fff]/.test(artist) ? "华语" : "英语", scenes: SCENES[a] },
      year,
      track: t + 1,
      duration: 24 + ((seed * 7) % 16),
      ...(a === 2 || a === 5 ? { contentType: "audio/wav" } : { contentType: "audio/mpeg", suffix: "mp3" }),
      ...(a === 5 && { suffix: "flac", bitDepth: 24, samplingRate: 96000 }),
      ...(a === 2 && { suffix: "flac", bitDepth: 16, samplingRate: 44100 }),
      bitRate: 96, // below every quality limit, so nothing is converted
      coverArt: `cover-${a}`,
      created: `2026-12-${String(20 - a).padStart(2, "0")}T00:00:00Z`,
      starred: seed % 7 === 0 ? "2026-12-01" : undefined,
      // An invented listener who likes 林晚舟 and 陈北川, and used to play jazz.
      playCount: a < 2 ? (t * 3) % 8 : a === 3 && t < 6 ? 5 : 0,
      played: a < 2 ? new Date(Date.now() - (t * 4 + 3) * 86400000).toISOString() : new Date(Date.now() - 70 * 86400000).toISOString(),
      seed,
      style: a
    });
  })
);
const byId = new Map(songs.map((song) => [song.id, song]));

// --- music: chords, a tune and a beat, different for every song

const RATE = 16000;
const SCALE = [0, 2, 4, 7, 9];
const CHORDS = [[0, 4, 7], [9, 12, 16], [5, 9, 12], [7, 11, 14]];

function compose({ seed, style, duration }) {
  let state = seed * 9301 + 49297;
  const random = () => (state = (state * 16807 + 11) % 2147483647) / 2147483647;
  const out = new Float32Array(duration * RATE);
  const root = 48 + ((seed * 5) % 12);
  const beat = 60 / (76 + ((style * 23 + seed) % 60));
  const add = (at, length, midi, volume, tone) => {
    const step = (2 * Math.PI * 440 * 2 ** ((midi - 69) / 12)) / RATE;
    const from = Math.floor(at * RATE);
    const count = Math.min(Math.floor(length * RATE), out.length - from);
    for (let i = 0; i < count; i += 1) {
      const fade = Math.min(1, i / 200) * Math.exp((-3 * i) / count);
      const x = i * step;
      out[from + i] += volume * fade * (Math.sin(x) + tone * Math.sin(2 * x) + (tone / 2) * Math.sin(3 * x));
    }
  };
  let note = 5;
  for (let bar = 0, at = 0; at < duration; bar += 1, at += beat * 4) {
    const chord = CHORDS[(bar + style) % 4];
    chord.forEach((step, i) => add(at + i * 0.02, beat * 4, root + step, 0.09, 0.3));
    add(at, beat * 2, root - 12 + chord[0], 0.2, 0.2);
    add(at + beat * 2, beat * 2, root - 12 + chord[0], 0.16, 0.2);
    for (let half = 0; half < 8; half += 1) {
      if (random() < 0.4) continue;
      note = Math.max(0, Math.min(9, note + Math.floor(random() * 5) - 2));
      add(at + (half * beat) / 2, beat, root + 12 + SCALE[note % 5] + 12 * Math.floor(note / 5), 0.16, style % 3 ? 0.15 : 0.45);
    }
    if (style % 2) for (let b = 0; b < 4; b += 1) add(at + b * beat, 0.12, 36, 0.3, 0);
  }
  const data = new DataView(new ArrayBuffer(44 + out.length * 2));
  const text = (offset, value) => [...value].forEach((c, i) => data.setUint8(offset + i, c.charCodeAt(0)));
  text(0, "RIFF");
  data.setUint32(4, 36 + out.length * 2, true);
  text(8, "WAVEfmt ");
  data.setUint32(16, 16, true);
  data.setUint16(20, 1, true);
  data.setUint16(22, 1, true);
  data.setUint32(24, RATE, true);
  data.setUint32(28, RATE * 2, true);
  data.setUint16(32, 2, true);
  data.setUint16(34, 16, true);
  text(36, "data");
  data.setUint32(40, out.length * 2, true);
  for (let i = 0; i < out.length; i += 1) {
    const end = Math.min(1, (out.length - i) / (RATE * 1.5));
    data.setInt16(44 + i * 2, Math.max(-1, Math.min(1, out[i] * end)) * 32000, true);
  }
  return new Blob([data], { type: "audio/wav" });
}

const made = new Map(); // the last few songs, as links the player can open
const files = new Map(); // link -> file, for saving
function songLink(id) {
  if (!made.has(id)) {
    const file = compose(byId.get(id));
    made.set(id, URL.createObjectURL(file));
    files.set(made.get(id), file);
    for (const old of [...made.keys()].slice(0, -4)) {
      URL.revokeObjectURL(made.get(old));
      files.delete(made.get(old));
      made.delete(old);
    }
  }
  return made.get(id);
}

function cover(id) {
  const n = Number(id.split("-")[1]);
  const hue = (n * 47 + 200) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="hsl(${hue} 45% 32%)"/><circle cx="${30 + n * 6}" cy="${62 - n * 3}" r="${24 + n * 2}" fill="hsl(${(hue + 40) % 360} 65% 62%)"/><path d="M0 ${70 + n}Q50 ${50 + n * 3} 100 ${74 - n}V100H0z" fill="hsl(${hue} 50% 20%)"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

// --- the "network"

export const network = { up: true };
const starred = new Set(songs.filter((song) => song.starred).map((song) => song.id));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const playlists = new Map([
  ["list-1", { name: "开车听", ids: [0, 3, 9, 21, 24, 40, 43], changed: "0" }],
  ["list-2", { name: "睡前", ids: [28, 31, 32, 33, 15, 17], changed: "0" }]
].map(([id, list]) => [id, { ...list, comment: "", ids: list.ids.map((n) => songs[n].id) }]));
let changes = 0;
const describe = (id, full) => {
  const { ids, ...list } = playlists.get(id);
  return { id, ...list, songCount: ids.length, ...(full ? { entry: ids.map((song) => byId.get(song)) } : {}) };
};

const answers = {
  getMusicFolders: () => ({ musicFolders: { musicFolder: [{ id: 1, name: "Music" }] } }),
  setRating: (query) => void (byId.get(query.get("id")).userRating = Number(query.get("rating"))),
  getPlaylists: () => ({ playlists: { playlist: [...playlists.keys()].map((id) => describe(id)) } }),
  getPlaylist: (query) => ({ playlist: describe(query.get("id"), true) }),
  deletePlaylist: (query) => void playlists.delete(query.get("id")),
  createPlaylist: (query) => {
    changes += 1;
    const id = query.get("playlistId") || `made-${changes}`;
    const name = query.get("name") || playlists.get(id).name;
    playlists.set(id, { comment: "", ...playlists.get(id), name, ids: query.getAll("songId"), changed: String(changes) });
    return { playlist: describe(id, true) };
  },
  updatePlaylist: (query) => {
    changes += 1;
    const list = playlists.get(query.get("playlistId"));
    const gone = new Set(query.getAll("songIndexToRemove").map(Number));
    list.ids = list.ids.filter((_, i) => !gone.has(i)).concat(query.getAll("songIdToAdd"));
    for (const key of ["name", "comment"]) if (query.has(key)) list[key] = query.get(key);
    list.changed = String(changes);
  },
  getLyricsBySongId: (query) => {
    const { title, artist, duration } = byId.get(query.get("id"));
    const lines = [title, `演唱：${artist}`, "这是演示用的歌词", "放到哪里，哪一行就变亮", "点一句，就从那句开始", "快了慢了都能调", "断网也能看"];
    const line = lines.map((value, i) => ({ start: Math.round((i * duration * 1000) / lines.length), value }));
    return { lyricsList: { structuredLyrics: [{ lang: "zho", synced: true, line }] } };
  },
  ping: () => ({}),
  getScanStatus: () => ({ scanStatus: { scanning: false, count: songs.length, lastScan: "demo" } }),
  startScan: () => ({ scanStatus: { scanning: true } }),
  getStarred2: () => ({ starred2: { song: songs.filter((song) => starred.has(song.id)) } }),
  search3: (query) => {
    const from = Number(query.get("songOffset"));
    const page = songs.slice(from, from + Number(query.get("songCount")));
    return { searchResult3: { song: page.map((s) => ({ ...s, starred: starred.has(s.id) || undefined })) } };
  },
  star: (query) => query.getAll("id").forEach((id) => starred.add(id)),
  unstar: (query) => query.getAll("id").forEach((id) => starred.delete(id))
};

const DOWN = "data:audio/wav,";
SubsonicClient.prototype.streamUrl = (id) => (network.up ? songLink(id) : DOWN);
SubsonicClient.prototype.coverUrl = (id) => (id ? cover(id) : "");

window.fetch = async (input) => {
  const url = String(input);
  await wait(url.startsWith("blob:") ? 500 : 80);
  if (!network.up) throw new TypeError("demo: network is off");
  const file = files.get(url);
  if (file) return new Response(file, { headers: { "Content-Type": "audio/wav" } });
  const { pathname, searchParams } = new URL(url);
  const method = pathname.split("/").pop().replace(".view", "");
  return new Response(
    JSON.stringify({ "subsonic-response": { status: "ok", version: "1.16.1", ...answers[method]?.(searchParams) } })
  );
};
