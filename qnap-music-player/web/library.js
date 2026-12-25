// The whole song list, held in memory so filtering, sorting and selecting are
// instant. Cached in IndexedDB so later visits do not wait for the server.

import { genre, known, repair } from "./text.js";

const PAGE = 1000;
const PARALLEL = 4;
export const FACETS = ["kind", "language", "genre", "scene", "quality", "year", "artist", "album", "folder"];
const SONG = "歌曲"; // the usual kind; long mixes and backing tracks are apart

// Marks in front of a name; written out for the old browsers of e-readers.
const NOT_LETTERS = /^[\s\u0021-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u00bf\u2000-\u206f\u20a0-\u20cf\u2100-\u2bff\u3000-\u3004\u3008-\u3020\u30fb\ufe30-\ufe6b\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]+/;

const collator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });

// The first character of each letter in the pinyin order of the browser.
const pinyin = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
const BOUNDS = [..."A阿B八C嚓D哒E妸F发G旮H哈J讥K咔L垃M痳N拏O噢P妑Q七R呥S扨T它W穵X夕Y丫Z帀".matchAll(/([A-Z])(.)/gu)].map((m) => [m[1], m[2]]);

export function compact(song, folder) {
  const names = (list, fallback, clean) => {
    const values = (list || []).map((item) => item.name).filter(Boolean);
    return (values.length ? values : [fallback]).map(clean).filter(Boolean);
  };
  return {
    id: song.id,
    title: repair(song.title) || "未知歌曲",
    artist: known(song.displayArtist || song.artist),
    artists: names(song.artists, song.artist, known),
    album: known(song.album),
    albumId: song.qnap?.album || song.albumId || song.album || "",
    genres: names(song.genres, song.genre, genre),
    year: song.year || 0,
    disc: song.discNumber || 0,
    track: song.track || 0,
    duration: song.duration || 0,
    contentType: song.contentType || "",
    bitRate: song.bitRate || 0,
    coverArt: song.coverArt || song.albumId || "",
    created: song.created || "",
    starred: Boolean(song.starred),
    plays: song.playCount || 0,
    played: song.played || "",
    rating: song.userRating || 0,
    folder: typeof folder === "string" ? folder : "",
    kind: song.qnap?.kind || SONG,
    language: song.qnap?.language || "",
    double: Boolean(song.qnap?.double), // a better copy of the same sort is in the library
    ...(song.qnap?.twin && { twin: true }), // compressed, and there is a lossless copy
    suffix: song.suffix || "",
    ...(song.bitDepth && { bits: song.bitDepth }),
    ...(song.samplingRate && { rate: song.samplingRate }),
    ...(song.qnap?.scenes && { scenes: song.qnap.scenes }),
    ...(song.qnap?.online && { online: song.qnap.online }),
    ...(song.qnap?.off && { off: true })
  };
}

const LOSSLESS = /flac|ape\b|wav|wavpack|tta|tak|alac|aiff|dsf|dsd|dff/i;
export const LOSSLESS_NAME = "无损";
export const lossless = (song) => LOSSLESS.test(`${song.contentType} ${song.suffix}`) || (song.suffix === "m4a" && song.bitRate >= 500);
export const hires = (song) => lossless(song) && (song.bits > 16 || song.rate > 48_000);
function qualities(song) {
  if (hires(song)) return [LOSSLESS_NAME, "Hi-Res"];
  if (lossless(song)) return [LOSSLESS_NAME];
  return [song.bitRate >= 256 ? "高音质" : "普通"];
}
// "FLAC · 24 位 96 kHz · 2,900k"
export function qualityText(song) {
  const depth = [song.bits > 0 && `${song.bits} 位`, song.rate > 0 && `${song.rate / 1000} kHz`].filter(Boolean).join(" ");
  return [(song.suffix || "").toUpperCase(), lossless(song) && depth, song.bitRate && `${song.bitRate}k`].filter(Boolean).join(" · ");
}

// Values a song has in each category; "" collects songs without a tag.
const facetValues = {
  kind: (song) => [song.kind],
  language: (song) => [song.language],
  artist: (song) => (song.artists.length ? song.artists : [""]),
  genre: (song) => (song.genres.length ? song.genres : [""]),
  scene: (song) => song.scenes || [""],
  quality: qualities,
  album: (song) => [song.albumId],
  year: (song) => [song.year ? String(Math.floor(song.year / 10) * 10) : ""],
  folder: (song) => [song.folder || ""]
};

const facetLabel = {
  kind: (value) => value,
  language: (value) => value || "未分类",
  artist: (value) => value || "未知歌手",
  genre: (value) => value || "未分类",
  scene: (value) => value || "其他",
  quality: (value) => value,
  album: (value, song) => song.album || "未知专辑",
  year: (value) => (value ? `${value} 年代` : "未知年代"),
  folder: (value) => value || "其他目录"
};

export class Library {
  constructor() {
    this.copies = "two"; // of one song: "one", "two" (lossless and compressed) or "all"
    this.setSongs([]);
  }

  setSongs(songs) {
    this.songs = songs;
    this.music = songs.filter((song) => song.kind === SONG && !song.double && !song.twin); // for suggestions
    this.byId = new Map(songs.map((song) => [song.id, song]));
    this.orders = new Map();
    this.haystacks = null;
    this.labels = new Map();
    this.letters = new Map();
  }

  // Sorted copies are built on first use and reused by every filter.
  order(key) {
    if (key === "list") key = "created";
    if (this.orders.has(key)) return this.orders.get(key);
    const rank = (field) => {
      const values = [...new Set(this.songs.map((song) => song[field]))].sort(collator.compare);
      const ranks = new Map(values.map((value, index) => [value, index]));
      return (song) => ranks.get(song[field]);
    };
    const compareBy = (...getters) => (a, b) => {
      for (const get of getters) {
        const difference = get(a) - get(b);
        if (difference) return difference;
      }
      return 0;
    };
    const inAlbum = [(song) => song.disc, (song) => song.track];
    let compare;
    if (key === "created") {
      // By day, so an album copied over several minutes stays in track order.
      const day = (song) => song.created.slice(0, 10);
      const within = compareBy(rank("album"), rank("albumId"), ...inAlbum);
      compare = (a, b) => (day(a) < day(b) ? 1 : day(a) > day(b) ? -1 : within(a, b));
    } else if (key === "title") compare = compareBy(rank("title"));
    else if (key === "artist") compare = compareBy(rank("artist"), rank("album"), ...inAlbum);
    else if (key === "album") compare = compareBy(rank("album"), rank("albumId"), ...inAlbum);
    else if (key === "genre") {
      const first = new Map(this.songs.map((song) => [song, song.genres[0] || ""]));
      const values = [...new Set(first.values())].sort(collator.compare);
      const ranks = new Map(values.map((value, index) => [value, index]));
      compare = compareBy((song) => ranks.get(first.get(song)), rank("artist"));
    } else compare = compareBy((song) => song[key]); // year, duration
    const sorted = [...this.songs].sort(compare);
    this.orders.set(key, sorted);
    return sorted;
  }

  // Test for one song; `skip` leaves out one category (for its own counts).
  matcher(filters, skip) {
    const active = FACETS.filter((facet) => facet !== skip && filters[facet].size);
    const words = filters.text.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length && !this.haystacks) {
      this.haystacks = new Map(
        this.songs.map((song) => [song, `${song.title}\n${song.artist}\n${song.album}`.toLowerCase()])
      );
    }
    // Everything the listener picked or searched for is shown, whatever its kind.
    const picked = Boolean(filters.list || filters.saved);
    const usual = skip !== "kind" && !filters.kind.size && !words.length && !picked;
    const copies = picked ? "all" : this.copies;
    const compressed = filters.quality.size && !filters.quality.has(LOSSLESS_NAME) && !filters.quality.has("Hi-Res");
    return (song) => {
      if (usual && song.kind !== SONG) return false;
      if (copies !== "all" && song.double && !song.starred) return false;
      if (copies === "one" && song.twin && !song.starred && !compressed) return false;
      if (filters.list && !filters.list.ids.has(song.id)) return false;
      if (filters.saved && !filters.saved.has(song.id)) return false;
      for (const facet of active) {
        if (!facetValues[facet](song).some((value) => filters[facet].has(value))) return false;
      }
      if (!words.length) return true;
      const text = this.haystacks.get(song);
      return words.every((word) => text.includes(word));
    };
  }

  view(filters, sort, descending) {
    // A playlist or suggestion keeps its own order.
    if (sort === "list" && filters.list) {
      const known = filters.list.songs.map((song) => this.byId.get(song.id)).filter(Boolean);
      const list = known.filter(this.matcher(filters));
      return descending ? list.reverse() : list;
    }
    // One album reads best in track order.
    const key = sort === "created" && filters.album.size ? "album" : sort;
    const list = this.order(key).filter(this.matcher(filters));
    return descending ? list.reverse() : list;
  }

  // Choices in a category with song counts, given the other active filters.
  facet(name, filters) {
    const matches = this.matcher(filters, name);
    const found = new Map();
    for (const song of this.songs) {
      if (!matches(song)) continue;
      for (const value of facetValues[name](song)) {
        const entry = found.get(value);
        if (entry) entry.count += 1;
        else {
          found.set(value, {
            value,
            count: 1,
            label: facetLabel[name](value, song),
            detail: name === "album" ? song.artist : ""
          });
        }
      }
    }
    const list = [...found.values()];
    if (name === "kind") return list.sort((a, b) => (b.value === SONG) - (a.value === SONG) || b.count - a.count);
    if (name === "year") return list.sort((a, b) => b.value.localeCompare(a.value));
    return list.sort((a, b) => b.count - a.count || collator.compare(a.label, b.label));
  }

  // All artists or albums with what their tiles show, given the active filters.
  tiles(name, filters) {
    const matches = this.matcher(filters, name);
    const found = new Map();
    for (const song of this.songs) {
      if (!matches(song)) continue;
      for (const value of facetValues[name](song)) {
        let one = found.get(value);
        if (!one) {
          one = { value, label: facetLabel[name](value, song), named: Boolean(name === "album" ? song.album : value), songs: [], cover: "", year: 0, created: "", singers: new Map(), albums: new Set() };
          found.set(value, one);
        }
        one.songs.push(song);
        // One of the library itself before one the NAS has to look for ("qc-").
        if (!one.cover || (one.cover.startsWith("qc-") && song.coverArt && !song.coverArt.startsWith("qc-"))) one.cover = song.coverArt;
        one.year = Math.max(one.year, song.year);
        if (song.created > one.created) one.created = song.created;
        if (name === "album") one.singers.set(song.artist, (one.singers.get(song.artist) || 0) + 1);
        else if (song.album) one.albums.add(song.albumId);
      }
    }
    for (const one of found.values()) {
      const [singer, many] = [...one.singers].sort((a, b) => b[1] - a[1])[0] || ["", 0];
      one.singer = many * 2 > one.songs.length ? singer : one.singers.size ? "多位歌手" : "";
    }
    return [...found.values()];
  }

  sortTiles(tiles, by) {
    const text = (a, b) => collator.compare(a.label, b.label);
    const order = {
      count: (a, b) => b.songs.length - a.songs.length,
      name: () => 0,
      singer: (a, b) => collator.compare(a.singer, b.singer) || a.year - b.year,
      year: (a, b) => b.year - a.year,
      created: (a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0)
    }[by];
    // Those without a name come last.
    return [...tiles].sort((a, b) => b.named - a.named || order(a, b) || text(a, b));
  }

  // First letter in pinyin, for jumping in a long list of names.
  letter(label) {
    if (!this.letters.has(label)) {
      const char = [...label.replace(NOT_LETTERS, "")][0] || "#";
      let letter = "#";
      if (/[a-z]/i.test(char)) letter = char.toUpperCase();
      else if (/[\u4e00-\u9fff]/.test(char)) {
        for (let i = 0; i < BOUNDS.length && pinyin.compare(BOUNDS[i][1], char) <= 0; i += 1) letter = BOUNDS[i][0];
      }
      this.letters.set(label, letter);
    }
    return this.letters.get(label);
  }

  labelFor(name, value) {
    const key = `${name}:${value}`;
    if (!this.labels.has(key)) {
      const song = this.songs.find((item) => facetValues[name](item).includes(value));
      this.labels.set(key, song ? facetLabel[name](value, song) : value);
    }
    return this.labels.get(key);
  }
}

const GROUPS = 2048; // the same number as in server/changes.go
export function groupOf(id) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i += 1) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193);
  return (hash >>> 0) % GROUPS;
}

// Brings a list up to date with only the songs that changed. marks: { folder:
// text } from last time. Returns { songs, marks }, or null if the server cannot.
export async function updateSongs(client, songs, marks, onProgress) {
  const folders = await client.folders();
  const names = new Set(folders.map((folder) => folder.name));
  const list = folders.length < 2 ? [null] : folders;
  const all = new Map();
  const now = {};
  for (const folder of list) {
    const key = folder ? `${folder.id}|${folder.name}` : "";
    // Two folders of one name cannot be told apart in the list.
    let known = (names.size === folders.length && marks?.[key]) || "";
    let mine = known ? songs.filter((song) => song.folder === (folder?.name || "")) : [];
    let token = "";
    for (let left = 1; left; ) {
      const answer = await client.changedSongs(folder?.id, known, token);
      if (!answer) return null;
      const gone = new Set(answer.groups);
      mine = mine.filter((song) => !gone.has(groupOf(song.id))).concat(answer.songs.map((song) => compact(song, folder?.name)));
      ({ marks: known, token, left } = answer);
      onProgress?.(left);
    }
    now[key] = known;
    for (const song of mine) all.set(song.id, song);
  }
  return { songs: [...all.values()], marks: now };
}

// Songs of folders that are switched off stay out.
export async function downloadSongs(client, total, onProgress) {
  return (await downloadAll(client, total, onProgress)).filter((song) => !song.off);
}

async function downloadAll(client, total, onProgress) {
  const folders = await client.folders();
  if (folders.length < 2) return downloadFrom(client, total, onProgress);
  // Folder by folder, so every song knows where it belongs.
  const all = [];
  for (const folder of folders) {
    const before = all.length;
    const songs = await downloadFrom(
      client,
      total,
      (loaded, _total, first) => onProgress?.(before + loaded, Math.max(total || 0, before + loaded), before ? null : first),
      folder
    );
    all.push(...songs);
  }
  return [...new Map(all.map((song) => [song.id, song])).values()];
}

async function downloadFrom(client, total, onProgress, folder) {
  const pages = [];
  let next = 0;
  let finished = false;
  let loaded = 0;
  async function worker() {
    while (!finished) {
      const page = next++;
      const songs = await client.songPage(page * PAGE, PAGE, folder?.id);
      if (songs.length < PAGE) finished = true;
      pages[page] = songs.map((song) => compact(song, folder?.name));
      loaded += songs.length;
      onProgress?.(loaded, Math.max(total || 0, loaded), page === 0 ? pages[0] : null);
    }
  }
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  // A scan running meanwhile can shift pages and repeat songs.
  return [...new Map(pages.flat().map((song) => [song.id, song])).values()];
}

function database() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("qmp", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("library");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, action) {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("library", mode);
      const request = action(transaction.objectStore("library"));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

// The cache is only an optimisation: private browsing or a full disk is fine.
export const cache = {
  read: (key) => withStore("readonly", (store) => store.get(key)).catch(() => null),
  write: (key, value) => withStore("readwrite", (store) => store.put(value, key)).catch(() => null),
  clear: () => withStore("readwrite", (store) => store.clear()).catch(() => null)
};
