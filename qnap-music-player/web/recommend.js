// Picks songs for this listener from what the NAS already knows: favourites,
// play counts, when a song was last played, and songs marked "不想听". It runs
// on the device in a few milliseconds and sends nothing anywhere.

import { lossless } from "./library.js";
import { isLocal } from "./local.js";

const DAY = 86_400_000;
const HISTORY_KEY = "qmp.history";
const HISTORY_SIZE = 1500;

// --- what was heard: [song id, hour of day, 1 = skipped early]
// The NAS puts the devices of an account together, see server/heard.go. Kept here
// are what it knows, what is on its way there, and what is new.

const SENDING_KEY = "qmp.history.sending"; // { batch, events }
const NEW_KEY = "qmp.history.new";
const MARK_KEY = "qmp.history.mark"; // how much of the NAS's list is here
const SHARED_SIZE = 3000;

function kept(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}
const keep = (key, value) => localStorage.setItem(key, JSON.stringify(value));

export const history = {
  read: () => [...kept(HISTORY_KEY, []), ...kept(SENDING_KEY, { events: [] }).events, ...kept(NEW_KEY, [])],
  add(id, skipped) {
    const key = isLocal(id) ? HISTORY_KEY : NEW_KEY; // music of this device is nobody else's
    keep(key, [...kept(key, []).slice(1 - (key === NEW_KEY ? HISTORY_SIZE : SHARED_SIZE)), [id, new Date().getHours(), skipped ? 1 : 0]]);
  },
  async share(client) {
    if (this.busy || client.alone) return;
    this.busy = true;
    try {
      const mark = kept(MARK_KEY, null);
      if (!localStorage.getItem(SENDING_KEY)) {
        const all = [...(mark === null ? kept(HISTORY_KEY, []) : []), ...kept(NEW_KEY, [])]; // the first time everything goes
        const events = all.filter(([id]) => !isLocal(id));
        if (mark === null) keep(HISTORY_KEY, all.filter(([id]) => isLocal(id)));
        if (events.length) keep(SENDING_KEY, { batch: Math.random().toString(36).slice(2), events });
        keep(NEW_KEY, []);
        if (mark === null) keep(MARK_KEY, 0);
      }
      const { batch = "", events = [] } = kept(SENDING_KEY, {});
      const got = await client.heard({ batch, events: JSON.stringify(events), since: mark || 0 });
      if (!got) return; // an older NAS: it all stays here
      const before = got.since < (mark || 0) ? [] : kept(HISTORY_KEY, []);
      keep(HISTORY_KEY, [...before, ...got.events].slice(-SHARED_SIZE));
      keep(MARK_KEY, got.last);
      localStorage.removeItem(SENDING_KEY);
    } catch {
      // the next time
    } finally {
      this.busy = false;
    }
  },
  clear() {
    for (const key of [HISTORY_KEY, SENDING_KEY, NEW_KEY, MARK_KEY]) localStorage.removeItem(key);
  }
};

// The same seed gives the same list, so today's list stays put all day.
export function seeded(text) {
  let h = 2166136261;
  for (const char of text) h = Math.imul(h ^ char.codePointAt(0), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DECADES_FROM = 1950; // older years are mistakes in the tags
const decade = (song) => (song.year ? Math.floor(song.year / 10) * 10 : 0);
const daysSince = (date, now) => (date ? (now - Date.parse(date)) / DAY : Infinity);
export const allowed = (song) => song.rating !== 1; // one star means "不想听"

export class Taste {
  constructor(songs, { now = Date.now(), events = history.read() } = {}) {
    this.songs = songs;
    this.now = now;
    this.skips = new Map();
    this.hours = new Map(); // song id -> hours it was played through
    for (const [id, hour, skipped] of events) {
      if (skipped) this.skips.set(id, (this.skips.get(id) || 0) + 1);
      else this.hours.set(id, (this.hours.get(id) || []).concat(hour));
    }

    const totals = { artist: new Map(), genre: new Map(), decade: new Map() };
    const counts = { artist: new Map(), genre: new Map(), decade: new Map() };
    this.signals = 0;
    for (const song of songs) {
      const liking = this.liking(song);
      if (liking) this.signals += 1;
      const add = (kind, key) => {
        counts[kind].set(key, (counts[kind].get(key) || 0) + 1);
        if (liking) totals[kind].set(key, (totals[kind].get(key) || 0) + liking);
      };
      for (const name of song.artists) add("artist", name);
      for (const name of song.genres) add("genre", name);
      if (song.year) add("decade", decade(song));
    }
    // Per song, softened: a big category must not win by size alone.
    this.weights = {};
    for (const kind of Object.keys(totals)) {
      const weights = new Map();
      let top = 0;
      for (const [key, total] of totals[kind]) {
        const weight = total / Math.sqrt(counts[kind].get(key) + 4);
        weights.set(key, weight);
        top = Math.max(top, weight);
      }
      if (top) for (const [key, weight] of weights) weights.set(key, weight / top);
      this.weights[kind] = weights;
    }
  }

  // How much this song says about the listener; recent listening counts more.
  liking(song) {
    if (!allowed(song)) return -2;
    const fade = Math.max(0.25, 0.5 ** (daysSince(song.played, this.now) / 60));
    return (song.starred ? 2.5 : 0) + Math.log2(1 + (song.plays || 0)) * fade - 0.7 * (this.skips.get(song.id) || 0);
  }

  // 0 to 1: how well a song fits, whether or not it was ever played.
  fit(song) {
    const best = (kind, keys) => keys.reduce((top, key) => Math.max(top, this.weights[kind].get(key) ?? 0), 0);
    const value = 0.55 * best("artist", song.artists) + 0.3 * best("genre", song.genres) + 0.15 * best("decade", [decade(song)]);
    return Math.max(0, value - 0.15 * (this.skips.get(song.id) || 0));
  }

  topArtists(count) {
    return [...this.weights.artist].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]).slice(0, count).map(([name]) => name);
  }
}

// Draws songs by weight without repeats, and not too many by one artist.
function draw(songs, weight, count, random, perArtist = 3) {
  const keyed = [];
  for (const song of songs) {
    const w = weight(song);
    if (w > 0) keyed.push([random() ** (1 / w), song]);
  }
  keyed.sort((a, b) => b[0] - a[0]);
  const used = new Map();
  const picked = [];
  const rest = [];
  for (const [, song] of keyed) {
    const name = song.artists[0] || song.id; // unknown ones are not one artist
    if ((used.get(name) || 0) >= perArtist) {
      rest.push(song);
      continue;
    }
    used.set(name, (used.get(name) || 0) + 1);
    picked.push(song);
    if (picked.length === count) return picked;
  }
  return picked.concat(rest.slice(0, count - picked.length)); // a small library has few artists
}

// Keeps the order but separates songs by the same artist.
function spread(songs) {
  const left = [...songs];
  const out = [];
  while (left.length) {
    const last = out[out.length - 1]?.artists[0];
    const at = left.findIndex((song) => song.artists[0] !== last);
    out.push(...left.splice(Math.max(0, at), 1));
  }
  return out;
}

function mixed(lists, random) {
  const all = lists.flat();
  for (let i = all.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [all[i], all[j]] = [all[j], all[i]];
  }
  return spread(all);
}

export const PER_LIST = 50;

// Today's list: half known favourites, a third new songs that fit, the rest a surprise.
export function daily(taste, seed) {
  const random = seeded(seed);
  const pool = taste.songs.filter(allowed);
  if (!taste.signals) return spread(draw(pool, () => 1, PER_LIST, random, 2));
  const known = draw(
    pool.filter((song) => taste.liking(song) > 0 && daysSince(song.played, taste.now) > 2),
    (song) => 0.2 + taste.liking(song),
    Math.round(PER_LIST * 0.5),
    random
  );
  const used = new Set(known);
  const fresh = draw(
    pool.filter((song) => !song.plays && !used.has(song)),
    (song) => taste.fit(song) ** 2 * 4,
    Math.round(PER_LIST * 0.35),
    random
  );
  fresh.forEach((song) => used.add(song));
  const surprise = draw(pool.filter((song) => !used.has(song) && !song.plays), () => 1, PER_LIST - used.size, random, 1);
  return mixed([known, fresh, surprise], random);
}

// What the AI service may choose today's songs from: first those played often,
// then new ones that fit, and a few of everything.
export function proposals(taste, seed, size = 200) {
  const random = seeded(`${seed}|proposals`);
  const pool = taste.songs.filter(allowed);
  const known = draw(pool.filter((song) => taste.liking(song) > 0), (song) => 0.2 + taste.liking(song), Math.round(size * 0.35), random, 4);
  const used = new Set(known);
  const fresh = draw(pool.filter((song) => !used.has(song)), (song) => taste.fit(song) ** 2 * 4, Math.round(size * 0.45), random, 4);
  fresh.forEach((song) => used.add(song));
  const other = draw(pool.filter((song) => !used.has(song)), () => 1, size - used.size, random, 2);
  return { songs: [...known, ...fresh, ...other], known: known.length };
}

// The listener in one line, for the AI service.
export function portrait(taste, now = new Date()) {
  const top = (kind, count) => [...taste.weights[kind]].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]).slice(0, count).map(([name]) => name);
  const parts = [
    `现在是 ${now.getMonth() + 1} 月，星期${"日一二三四五六"[now.getDay()]}，${now.getHours()} 点`,
    top("artist", 8).length && `爱听的歌手：${top("artist", 8).join("、")}`,
    top("genre", 4).length && `爱听的风格：${top("genre", 4).join("、")}`,
    top("decade", 2).length && `爱听的年代：${top("decade", 2).join("、")}`
  ];
  return parts.filter(Boolean).join("；");
}

// Some of the names for this day. Everything has its turn before anything comes
// again, so the page does not show the same few favourites every day.
export function turns(names, count, day, seed) {
  const rounds = Math.max(1, Math.floor(names.length / count));
  const left = [...names].sort(); // the order of the ranking changes with every song heard
  const random = seeded(`${seed}|${Math.floor(day / rounds)}`);
  for (let i = left.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [left[i], left[j]] = [left[j], left[i]];
  }
  return left.slice((day % rounds) * count).slice(0, count);
}

export const dayNumber = (now) => Math.floor((now - new Date(now).getTimezoneOffset() * 60_000) / DAY);

// Singers for the start page: those heard often, and as many whose songs would fit.
function singers(taste, pool) {
  const names = taste.topArtists(24);
  const fits = new Map();
  for (const song of pool) {
    const [name] = song.artists;
    if (!name || names.includes(name)) continue;
    const one = fits.get(name) || { songs: 0, fit: 0 };
    fits.set(name, { songs: one.songs + 1, fit: Math.max(one.fit, taste.fit(song)) });
  }
  const others = [...fits].filter(([, one]) => one.songs >= 5 && one.fit > 0).sort((a, b) => b[1].fit - a[1].fit || b[1].songs - a[1].songs);
  return names.concat(others.slice(0, Math.max(8, 24 - names.length)).map(([name]) => name));
}

// The cards on the start page; empty ones are left out.
export function shelves(taste, seed) {
  const random = seeded(`${seed}|shelves`);
  const pool = taste.songs.filter(allowed);
  const { now } = taste;
  const hour = new Date(now).getHours();
  const close = (h) => Math.min(Math.abs(h - hour), 24 - Math.abs(h - hour)) <= 1;
  const list = [];
  const add = (key, name, detail, songs) => songs.length >= 5 && list.push({ key, name, detail, songs });

  if (taste.signals) {
    add(
      "discover",
      "你可能喜欢",
      "没听过，但合你的口味",
      spread(draw(pool.filter((song) => !song.plays && !song.starred), (song) => taste.fit(song) ** 2 * 4, PER_LIST, random))
    );
  }
  add(
    "forgotten",
    "好久没听",
    "以前常听，一个月没放过了",
    spread(
      draw(
        pool.filter((song) => (song.plays >= 2 || (song.starred && song.plays)) && daysSince(song.played, now) > 30),
        (song) => 1 + Math.log2(1 + song.plays),
        PER_LIST,
        random
      )
    )
  );
  add(
    "often",
    "最近常听",
    "一个月里放得最多的",
    spread(draw(pool.filter((song) => song.plays && daysSince(song.played, now) < 30), (song) => song.plays, PER_LIST, random, 5))
  );
  add(
    "hour",
    "这个时段常听",
    `你在 ${hour} 点前后爱听的`,
    spread(draw(pool.filter((song) => taste.hours.get(song.id)?.some(close)), () => 1, PER_LIST, random, 5))
  );
  add("lossless", "无损专区", "原汁原味，每天换一批", spread(draw(pool.filter(lossless), (song) => 0.3 + taste.fit(song), PER_LIST, random)));
  const recent = pool.filter((song) => daysSince(song.created, now) < 60);
  // A library that was all added at once has no "new" songs.
  if (recent.length < taste.songs.length * 0.5) {
    add("new", "新加的歌", "两个月内加进曲库的", spread(draw(recent, (song) => 0.2 + taste.fit(song), PER_LIST, random)));
  }
  const day = dayNumber(now);
  const [who] = seed.split("|").slice(-1);
  const best = (kind, count) => [...taste.weights[kind]].filter(([key, w]) => w > 0 && key && key !== "未分类").sort((a, b) => b[1] - a[1]).slice(0, count).map(([key]) => key);
  for (const name of turns(best("genre", 8), 1, day, who)) {
    add(`genre:${name}`, `今天听${name}`, "你爱听的风格，每天换一种", spread(draw(pool.filter((song) => song.genres.includes(name)), (song) => 0.2 + taste.fit(song), PER_LIST, random)));
  }
  for (const years of turns(best("decade", 5), 1, day, who)) {
    add(`decade:${years}`, `${years} 年代`, "每天换一个年代", spread(draw(pool.filter((song) => decade(song) === years), (song) => 0.2 + taste.fit(song), PER_LIST, random)));
  }
  for (const name of taste.signals ? turns(singers(taste, pool), 4, day, who) : []) {
    const own = pool.filter((song) => song.artists.includes(name));
    if (!own.length) continue;
    const songs = around(taste, own, PER_LIST, seeded(`${seed}|${name}`));
    add(`artist:${name}`, name, "和相近的歌手，每天换几位", songs);
  }
  return list;
}

// --- songs like the given ones

function around(taste, seeds, count, random) {
  const artists = new Set(seeds.flatMap((song) => song.artists));
  const genres = new Map();
  for (const song of seeds) for (const name of song.genres) genres.set(name, (genres.get(name) || 0) + 1 / seeds.length);
  const years = seeds.map((song) => song.year).filter(Boolean);
  const year = years.length ? years.reduce((sum, y) => sum + y, 0) / years.length : 0;
  const score = (song) => {
    const genre = song.genres.reduce((top, name) => Math.max(top, genres.get(name) || 0), 0);
    const artist = song.artists.some((name) => artists.has(name)) ? 1 : 0;
    if (!genre && !artist) return 0;
    const near = year && song.year ? Math.max(0, 1 - Math.abs(song.year - year) / 25) : 0.3;
    return (artist * 1.2 + genre + 0.6 * near) * (0.4 + taste.fit(song));
  };
  return spread(draw(taste.songs.filter(allowed), score, count, random, Math.max(4, Math.round(count / 4))));
}

export function similar(taste, song, count = PER_LIST) {
  const list = around(taste, [song], count, Math.random).filter((item) => item !== song);
  return [song, ...list].slice(0, count);
}

// Goes on in the mood of the last few songs, without repeating the queue.
export function more(taste, queue, count = 15) {
  const known = new Set(queue.map((song) => song.id));
  const seeds = queue.slice(-5).map((song) => taste.songs.find((item) => item.id === song.id) || song);
  const complete = seeds.filter((song) => song.genres);
  if (!complete.length) return [];
  return around(taste, complete, count + known.size, Math.random)
    .filter((song) => !known.has(song.id))
    .slice(0, count);
}

// What the AI service made of a sentence, as songs. Too narrow a wish is loosened
// from the least important end.
export function fromWish(taste, { styles = [], languages = [], scenes = [], artists = [], from = 0, to = 0, count = 0 }) {
  const lower = artists.map((name) => name.toLowerCase());
  const tests = [
    lower.length && [artists.join("、"), (song) => song.artists.some((name) => lower.includes(name.toLowerCase()))],
    languages.length && [languages.join("、"), (song) => languages.includes(song.language)],
    styles.length && [styles.join("、"), (song) => song.genres.some((name) => styles.includes(name))],
    scenes.length && [scenes.join("、"), (song) => song.scenes?.some((name) => scenes.includes(name))],
    (from || to) && [`${from || ""}–${to || ""} 年`, (song) => song.year >= from && song.year && song.year <= (to || 9999)]
  ].filter(Boolean);
  const pool = taste.songs.filter(allowed);
  while (tests.length) {
    const fit = pool.filter((song) => tests.every(([, test]) => test(song)));
    if (fit.length >= 5 || (fit.length && tests.length === 1)) {
      const songs = spread(draw(fit, (song) => 0.3 + taste.fit(song), Math.min(300, count || 30), Math.random, artists.length ? 300 : 4));
      return { songs, said: tests.map(([name]) => name) };
    }
    tests.pop();
  }
  return { songs: [], said: [] };
}

// --- "90年代 民谣 30首 没听过的"

const DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

const MOMENTS = {
  开车: /开车|驾车|自驾|路上|车上/,
  运动: /运动|跑步|健身|锻炼|骑车/,
  安静: /安静|放松|看书|学习|工作时|舒缓/,
  睡前: /睡前|睡觉|助眠|催眠|晚安/,
  聚会: /聚会|派对|热闹|嗨/,
  怀旧: /怀旧|老歌|经典/
};

// Understands artists, genres, years, how many or how long, and how well known.
export function fromWords(taste, text) {
  const words = text.toLowerCase().trim();
  let rest = words;
  const said = [];
  const take = (pattern) => {
    const match = rest.match(pattern);
    if (match) rest = rest.replace(match[0], " ");
    return match;
  };
  let count = 30;
  const songs = take(/(\d{1,3})\s*首/);
  if (songs) count = Math.min(300, Math.max(1, Number(songs[1])));
  const time = take(/(半|\d+(?:\.\d+)?|[一二两三四五六七八九])\s*个?\s*(小时|分钟)/);
  let seconds = 0;
  if (time) seconds = (time[1] === "半" ? 0.5 : DIGITS[time[1]] || Number(time[1])) * (time[2] === "小时" ? 3600 : 60);

  const tests = [];
  const years = take(/(\d{4})\s*年?\s*(?:到|至|-|~)\s*(\d{4})\s*年?/);
  const one = !years && take(/((?:19|20)?\d0)\s*年代|((?:19|20)\d\d)\s*年?/);
  if (years) {
    tests.push((song) => song.year >= years[1] && song.year <= years[2]);
    said.push(`${years[1]}–${years[2]} 年`);
  } else if (one) {
    let from = Number(one[1] || one[2]);
    if (from < 100) from += from < 30 ? 2000 : 1900;
    const to = one[1] ? from + 9 : from;
    tests.push((song) => song.year >= from && song.year <= to);
    said.push(one[1] ? `${from} 年代` : `${from} 年`);
  }
  if (take(/没听过|没有听过|没放过|新鲜/)) {
    tests.push((song) => !song.plays);
    said.push("没听过的");
  } else if (take(/好久没听|很久没听/)) {
    tests.push((song) => song.plays && daysSince(song.played, taste.now) > 30);
    said.push("好久没听的");
  } else if (take(/常听|爱听|听得多/)) {
    tests.push((song) => song.plays >= 2);
    said.push("常听的");
  }
  if (take(/收藏|喜欢的/)) {
    tests.push((song) => song.starred);
    said.push("收藏的");
  }

  // Longest names first, so "周杰伦" wins over "周杰".
  const names = (field) => {
    const all = new Set(taste.songs.flatMap((song) => song[field] || []));
    const found = [];
    for (const name of [...all].sort((a, b) => b.length - a.length)) {
      if (name.length < 2 && !/[\u4e00-\u9fff]/.test(name)) continue;
      const at = rest.indexOf(name.toLowerCase());
      if (at < 0) continue;
      found.push(name);
      rest = `${rest.slice(0, at)} ${rest.slice(at + name.length)}`;
    }
    return found;
  };
  const artists = names("artists");
  const genres = names("genres");
  const languages = names("language");
  // Everyday words for a moment.
  const scenes = Object.entries(MOMENTS).filter(([, pattern]) => take(pattern)).map(([name]) => name);
  const like = /类似|像|相似|差不多/.test(rest);
  rest = rest.replace(/类似|相似|差不多|像|来点|来些|我?想听|播放|放点|放些|听点|给我|适合|歌曲|音乐|的歌|的|歌|些|点|和|与|、|，|,|\s/g, " ");
  const unknown = rest.split(/\s+/).filter((word) => word.length > 1);

  let pool = taste.songs.filter(allowed);
  if (genres.length) {
    tests.push((song) => song.genres.some((name) => genres.includes(name)));
    said.push(genres.join("、"));
  }
  if (scenes.length) {
    tests.push((song) => song.scenes?.some((name) => scenes.includes(name)));
    said.push(scenes.join("、"));
  }
  if (languages.length) {
    tests.push((song) => languages.includes(song.language));
    said.push(languages.join("、"));
  }
  if (artists.length && !like) tests.push((song) => song.artists.some((name) => artists.includes(name)));
  if (artists.length) said.push(like ? `像${artists.join("、")}` : artists.join("、"));
  // Words that are no category may be part of a title or an album.
  const missing = [];
  for (const word of unknown) {
    const hits = (song) => `${song.title}\n${song.album}`.toLowerCase().includes(word);
    if (pool.some(hits)) {
      tests.push(hits);
      said.push(`“${word}”`);
    } else missing.push(word);
  }
  pool = pool.filter((song) => tests.every((test) => test(song)));
  let list;
  if (!said.length && missing.length) list = [];
  else if (like && artists.length) {
    const seeds = taste.songs.filter((song) => song.artists.some((name) => artists.includes(name)));
    const near = new Set(around(taste, seeds, 400, Math.random));
    list = pool.filter((song) => near.has(song));
  } else list = pool;
  list = spread(draw(list, (song) => 0.3 + taste.fit(song), seconds ? 300 : count, Math.random, artists.length ? 300 : 4));
  if (seconds) {
    let total = 0;
    list = list.filter((song) => (total += song.duration) <= seconds + 120);
  }
  return { songs: list, said, missing };
}
