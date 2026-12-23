// The whole song list, held in memory so filtering, sorting and selecting are
// instant. Cached in IndexedDB so later visits do not wait for the server.

import { genre, known, repair } from "./text.js";

const PAGE = 1000;
const PARALLEL = 4;
export const FACETS = ["artist", "genre", "album", "year", "folder"];

const collator = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });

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
    albumId: song.albumId || song.album || "",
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
    folder: typeof folder === "string" ? folder : ""
  };
}

// Values a song has in each category; "" collects songs without a tag.
const facetValues = {
  artist: (song) => (song.artists.length ? song.artists : [""]),
  genre: (song) => (song.genres.length ? song.genres : [""]),
  album: (song) => [song.albumId],
  year: (song) => [song.year ? String(Math.floor(song.year / 10) * 10) : ""],
  folder: (song) => [song.folder || ""]
};

const facetLabel = {
  artist: (value) => value || "未知歌手",
  genre: (value) => value || "未分类",
  album: (value, song) => song.album || "未知专辑",
  year: (value) => (value ? `${value} 年代` : "未知年代"),
  folder: (value) => value || "其他目录"
};

export class Library {
  constructor() {
    this.setSongs([]);
  }

  setSongs(songs) {
    this.songs = songs;
    this.byId = new Map(songs.map((song) => [song.id, song]));
    this.orders = new Map();
    this.haystacks = null;
    this.labels = new Map();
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
    return (song) => {
      if (filters.starred && !song.starred) return false;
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
    if (name === "year") return list.sort((a, b) => b.value.localeCompare(a.value));
    return list.sort((a, b) => b.count - a.count || collator.compare(a.label, b.label));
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

export async function downloadSongs(client, total, onProgress) {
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
