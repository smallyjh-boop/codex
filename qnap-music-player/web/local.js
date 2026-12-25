// Music that is on this device: files of the phone or PC, or, in a browser,
// copies of the files that were picked. Works with and without a NAS. The files
// themselves are never changed.
//
// The apps list the files and hand out their bytes; tags, names and categories
// are worked out here, so they are the same everywhere.

import { SubsonicClient } from "./api.js";
import { readTags } from "./tags.js";
import { KINDS, LANGUAGES, STYLES, artistKey, markCopies, tidyAll } from "./tidy.js";

const MARK = "local:";
export const isLocal = (id) => String(id).startsWith(MARK);
export const LOCAL_FOLDER = "本机";

const TYPES = {
  mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", m4b: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", oga: "audio/ogg",
  opus: "audio/ogg; codecs=opus", wav: "audio/wav", webm: "audio/webm"
};
// Music all the same, but only the NAS can convert it.
const RARE = /\.(ape|wma|dsf|dff|wv|tta|tak|mpc|aiff?|ra|rm|dts|ac3|mka|mp2|au|caf|amr)$/i;
const extension = (name) => (/\.([^./]+)$/.exec(name) || ["", ""])[1].toLowerCase();
const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);
const stemOf = (path) => path.replace(/\.[^./]*$/, "");
const FOLDER_COVER = /(^|\/)(cover|folder|front|album)\.(jpe?g|png)$/i;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("qmp-local", 1);
    request.onupgradeneeded = () => {
      for (const name of ["songs", "files", "covers", "words", "notes"]) request.result.createObjectStore(name);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Large pictures would fill the disk; this size is enough for every screen.
async function smaller({ type, bytes }) {
  const picture = new Blob([bytes], { type });
  if (bytes.length < 250_000 || !window.createImageBitmap) return picture;
  try {
    const image = await createImageBitmap(picture);
    const scale = Math.min(1, 640 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    image.close();
    return (await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85))) || picture;
  } catch {
    return picture;
  }
}

// host: the files of an app, see native.js: { roots(), pick(kind), drop(id),
// scan() -> Promise<[{ id, path, size, time, root }]>,
// url(id), read(id, start, length) }. Without one, picked files are copied here.
// Emits "change" (songs), "progress" and "finished".
export class Local extends EventTarget {
  constructor(host, canPlay) {
    super();
    this.host = host;
    this.canPlay = canPlay; // type -> boolean
    this.records = new Map(); // id -> what is known about a file
    this.files = new Map(); // id -> Blob, in a browser
    this.covers = new Map(); // key -> Blob
    this.links = new Map();
    this.edits = {};
    this.lists = [];
    this.all = [];
    this.done = this.total = 0;
    this.unplayable = 0;
  }

  emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  get songs() {
    return this.all;
  }

  get size() {
    return this.all.length;
  }

  async transaction(names, mode, action) {
    this.database = this.database || openDatabase();
    let db;
    try {
      db = await this.database;
    } catch (error) {
      this.database = null;
      throw error;
    }
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(names, mode);
      const request = action(...names.map((name) => transaction.objectStore(name)));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  }

  async readAll(name) {
    const all = new Map();
    await this.transaction([name], "readonly", (store) => {
      store.openCursor().onsuccess = ({ target: { result: cursor } }) => {
        if (!cursor) return;
        all.set(cursor.key, cursor.value);
        cursor.continue();
      };
    });
    return all;
  }

  // Shows what was there last time; then looks for new files.
  open() {
    this.opening = this.opening || this.load();
    return this.opening;
  }

  async load() {
    try {
      const [records, files, covers, notes] = await Promise.all(["songs", "files", "covers", "notes"].map((name) => this.readAll(name)));
      Object.assign(this, { records, files, covers });
      this.edits = notes.get("edits") || {};
      this.lists = notes.get("lists") || [];
      this.sort();
    } catch {
      return; // private browsing: nothing is kept
    }
    this.scan();
  }

  keepNote(name, value) {
    return this.transaction(["notes"], "readwrite", (store) => store.put(value, name)).catch(() => {});
  }

  keepRecords(records) {
    return this.transaction(["songs"], "readwrite", (store) => {
      for (const record of records) store.put(record, record.id);
    });
  }

  // --- from files to songs

  // Works out names and categories of everything again; quick for thousands.
  sort() {
    const records = [...this.records.values()].filter((record) => !record.gone && !record.off && record.playable);
    const facts = tidyAll(records, this.edits);
    this.all = records.map((record) => {
      const fact = facts.get(record.id);
      return {
        id: record.id, title: fact.title || "未知歌曲", artist: fact.artists.join(" & "), artists: fact.artists, album: fact.album,
        albumId: fact.album ? `${MARK}${fact.album}|${fact.artists[0] || ""}` : "", genres: fact.style ? [fact.style] : [], year: fact.year,
        disc: record.disc, track: record.track, duration: record.duration, contentType: record.type, bitRate: record.bitRate,
        coverArt: record.cover ? MARK + record.cover : "", created: record.added, starred: Boolean(record.starred), plays: record.plays || 0,
        played: record.played || "", rating: record.rating || 0, folder: LOCAL_FOLDER, kind: fact.kind || KINDS[0], language: fact.language,
        double: false, suffix: record.suffix, ...(record.bits && { bits: record.bits }), ...(record.rate && { rate: record.rate }),
        ...(fact.scenes.length && { scenes: fact.scenes })
      };
    });
    this.unplayable = [...this.records.values()].filter((record) => !record.gone && !record.playable).length;
    this.emit("change");
  }

  // The songs of the NAS and of this device as one library. Of equal copies the
  // better one is listed, and the one on this device where there is no difference.
  static merge(nas, local) {
    if (!local.length) return nas;
    const mine = local.map((song) => ({ ...song, id: `0${song.id}`, song }));
    const theirs = nas.filter((song) => !song.double).map((song) => ({ ...song, twin: false, id: `1${song.id}`, song }));
    markCopies(mine.concat(theirs));
    const now = new Map();
    for (const { song, double, twin } of mine.concat(theirs)) {
      if (Boolean(song.double) !== Boolean(double) || Boolean(song.twin) !== Boolean(twin || song.twin)) now.set(song, { ...song, double, twin: twin || song.twin });
    }
    return local.concat(nas).map((song) => now.get(song) || song);
  }

  // One after the other.
  turn(action) {
    this.busy = (this.busy || Promise.resolve()).then(action);
    return this.busy;
  }

  // Looks through the folders of an app for new, changed and removed files.
  scan() {
    return this.host ? this.turn(() => this.look()) : Promise.resolve();
  }

  async look() {
    this.total = -1;
    this.emit("progress");
    try {
      await this.take((await this.host.scan()).map((file) => ({ ...file, id: MARK + file.id })), true);
    } catch {
      this.finish(0, { problem: "scan" });
    }
  }

  // Copies picked files into the browser's storage.
  async add(picked) {
    const files = [...picked].map((file) => ({
      id: `${MARK}${file.name}|${file.size}|${file.lastModified}`, path: file.webkitRelativePath || file.name, size: file.size, time: file.lastModified, root: "", blob: file
    }));
    navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear it by itself
    await this.turn(() => this.take(files, false));
  }

  // whole: these are all files there are. What is missing, such as a USB disk
  // that is not plugged in, is only hidden and comes back with its stars.
  async take(files, whole) {
    const music = [];
    const near = { covers: new Map(), words: new Map() }; // pictures and words next to the songs
    const twice = new Set();
    let rare = 0;
    for (const file of files) {
      const place = `${file.root}|${file.path}`;
      if (TYPES[extension(file.path)]) {
        // The same file can be found through two folders.
        const same = `${baseName(file.path)}|${file.size}`;
        if (!twice.has(same)) music.push(file);
        twice.add(same);
      } else if (RARE.test(file.path)) rare += 1;
      else if (FOLDER_COVER.test(file.path)) near.covers.set(place.slice(0, place.lastIndexOf(baseName(file.path))), file);
      else if (extension(file.path) === "lrc") near.words.set(stemOf(place), file);
    }
    const changed = [];
    if (whole) {
      const here = new Set(music.map((file) => file.id));
      for (const record of this.records.values()) {
        const gone = !here.has(record.id);
        if (gone !== Boolean(record.gone)) {
          record.gone = gone;
          changed.push(record);
        }
      }
    }
    const fresh = music.filter((file) => {
      const old = this.records.get(file.id);
      return !old || old.size !== file.size || old.time !== file.time;
    });
    this.total = fresh.length;
    this.done = 0;
    this.emit("progress");
    if (changed.length) await this.keepRecords(changed).catch(() => {});
    if (changed.length) this.sort();
    let failed = 0;
    let problem = "";
    let waiting = [];
    let shown = Date.now();
    const worker = async () => {
      while (fresh.length && !problem) {
        const file = fresh.shift();
        try {
          waiting.push(await this.learn(file, near));
        } catch (error) {
          if (error?.name === "QuotaExceededError") problem = "space";
          else if (error?.name === "InvalidStateError" || error?.name === "SecurityError") problem = "storage";
          else failed += 1;
        }
        this.done += 1;
        if (this.done % 20 === 0) this.emit("progress");
        if (Date.now() - shown > 3000) {
          shown = Date.now();
          const batch = waiting;
          waiting = [];
          await this.keepRecords(batch).catch(() => {});
          this.sort();
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    await this.keepRecords(waiting).catch(() => {});
    const added = this.done - failed;
    if (this.done) this.sort();
    this.finish(added, { failed, problem, rare });
  }

  finish(added, more = {}) {
    this.total = this.done = 0;
    this.emit("progress");
    this.emit("finished", { added, failed: 0, problem: "", rare: 0, ...more });
  }

  async learn(file, near) {
    const reader = (one) => (one.blob
      ? async (start, length) => new Uint8Array(await new Response(one.blob.slice(start, start + length)).arrayBuffer())
      : (start, length) => this.host.read(one.id.slice(MARK.length), start, length));
    const tags = await readTags(reader(file), file.size);
    const old = this.records.get(file.id);
    const place = `${file.root}|${file.path}`;
    const suffix = tags.codec === "alac" ? "alac" : extension(file.path);
    const type = tags.codec === "alac" ? "audio/mp4; codecs=alac" : tags.codec === "opus" ? TYPES.opus : TYPES[extension(file.path)];
    let cover = "";
    const beside = near.covers.get(place.slice(0, place.lastIndexOf(baseName(file.path))));
    if (tags.cover || beside) {
      // One picture for each album.
      const key = tags.cover ? `${tags.album || file.path}|${tags.cover.bytes.length}` : `${beside.id}|${beside.size}`;
      cover = key;
      if (!this.covers.has(key)) {
        this.covers.set(key, null); // being made
        const picture = await smaller(tags.cover || { type: "image/jpeg", bytes: await reader(beside)(0, beside.size) });
        this.covers.set(key, picture);
        await this.transaction(["covers"], "readwrite", (store) => store.put(picture, key));
      }
    }
    const beside2 = near.words.get(stemOf(place));
    let words = tags.lyrics;
    if (beside2 && beside2.size < 1e6) {
      const bytes = await reader(beside2)(0, beside2.size);
      words = new TextDecoder("utf-8").decode(bytes);
      if (words.includes("\ufffd")) words = new TextDecoder("gb18030").decode(bytes);
    }
    const { title, artist, album, genre, year, track, disc, duration, bitRate, rate, bits } = tags;
    const record = {
      added: new Date().toISOString(), ...old, gone: false, id: file.id, path: file.path, root: file.root, size: file.size, time: file.time,
      title, artist, album, genre, year, track, disc, duration, bitRate, rate, bits, suffix, type, cover, words: Boolean(words), playable: this.canPlay(type)
    };
    if (words || file.blob) {
      await this.transaction(["words", "files"], "readwrite", (texts, blobs) => {
        if (words) texts.put(words, file.id);
        if (file.blob && record.playable) blobs.put(file.blob, file.id);
      });
    }
    if (file.blob && record.playable) this.files.set(file.id, file.blob);
    this.records.set(file.id, record);
    return record;
  }

  // --- playing

  link(id) {
    if (this.host) return this.records.get(id)?.gone ? "" : this.host.url(id.slice(MARK.length));
    return this.object(id, this.files.get(id));
  }

  object(key, blob) {
    if (!this.links.has(key) && blob) this.links.set(key, URL.createObjectURL(blob));
    return this.links.get(key) || "";
  }

  coverLink(cover) {
    const key = cover.slice(MARK.length);
    return this.object(`cover|${key}`, this.covers.get(key));
  }

  words(id) {
    return this.transaction(["words"], "readonly", (store) => store.get(id)).catch(() => "");
  }

  // --- what the listener did

  // change: starred, rating, plays, played
  note(ids, change) {
    const records = ids.map((id) => this.records.get(id)).filter(Boolean);
    const songs = new Map(this.all.map((song) => [song.id, song]));
    for (const record of records) {
      Object.assign(record, change);
      if (songs.has(record.id)) Object.assign(songs.get(record.id), change);
    }
    return this.keepRecords(records).catch(() => {});
  }

  async edit(ids, { reset, whole, ...values }) {
    const songs = new Map(this.all.map((song) => [song.id, song]));
    for (const id of ids) {
      const mark = whole && songs.get(id)?.artists[0] && artistKey(songs.get(id).artists[0]);
      if (reset) {
        delete this.edits[id];
        if (mark) delete this.edits[mark];
        continue;
      }
      const { style, language, ...own } = values;
      if (mark) this.edits[mark] = { ...this.edits[mark], ...(style && { style }), ...(language && { language }) };
      this.edits[id] = { ...this.edits[id], ...(mark ? own : values) };
    }
    await this.keepNote("edits", this.edits);
    this.sort();
  }

  // Takes songs off the list. Copies in the browser are deleted; files of the
  // phone or PC stay where they are.
  async remove(ids) {
    for (const id of ids) {
      const record = this.records.get(id);
      if (this.host) record.off = true;
      else {
        this.records.delete(id);
        this.files.delete(id);
        URL.revokeObjectURL(this.links.get(id) || "");
        this.links.delete(id);
      }
    }
    if (this.host) await this.keepRecords(ids.map((id) => this.records.get(id)));
    else {
      await this.transaction(["songs", "files", "words"], "readwrite", (...stores) => {
        for (const id of ids) for (const store of stores) store.delete(id);
      });
    }
    this.sort();
  }

  // A folder that is picked again brings back what was taken off the list.
  async pick(kind) {
    if (!(await this.host.pick(kind))) return;
    const back = [...this.records.values()].filter((record) => record.off);
    for (const record of back) record.off = false;
    await this.keepRecords(back).catch(() => {});
    if (back.length) this.sort();
    await this.scan();
  }

  async drop(root) {
    await this.host.drop(root);
    await this.scan();
  }

  // --- playlists kept on this device; they may hold songs of both

  keepLists() {
    return this.keepNote("lists", this.lists);
  }
}

const nothing = {}; // the answer to everything a NAS would be asked

// Talks to the NAS for its songs and to this device for the others. With
// `alone` there is no NAS at all.
export class MixedClient extends SubsonicClient {
  constructor(options, local, alone = false) {
    super(options);
    this.local = local;
    this.alone = alone;
    this.songOf = () => null; // finds a listed song by id, for playlists
  }

  request(...args) {
    return this.alone ? Promise.resolve(nothing) : super.request(...args);
  }

  async starredSongIds() {
    const starred = await super.starredSongIds();
    for (const song of this.local.songs) if (song.starred) starred.add(song.id);
    return starred;
  }

  async setStarred(ids, starred) {
    const mine = ids.filter(isLocal);
    if (mine.length) await this.local.note(mine, { starred });
    const theirs = ids.filter((id) => !isLocal(id));
    if (theirs.length) await super.setStarred(theirs, starred);
  }

  async setRating(id, rating) {
    return isLocal(id) ? this.local.note([id], { rating }) : super.setRating(id, rating);
  }

  async scrobble(id, submission) {
    return isLocal(id) ? nothing : super.scrobble(id, submission);
  }

  async editSongs(ids, values) {
    const mine = ids.filter(isLocal);
    const theirs = ids.filter((id) => !isLocal(id));
    if (mine.length) await this.local.edit(mine, values);
    if (theirs.length) await super.editSongs(theirs, values);
  }

  async lyrics(id) {
    if (!isLocal(id)) return super.lyrics(id);
    const text = await this.local.words(id);
    if (!text) return [];
    const timed = [];
    const offset = Number((/\[offset:\s*([+-]?\d+)\]/i.exec(text) || [0, 0])[1]);
    for (const line of text.split(/\r\n|\r|\n/)) {
      const value = line.replace(/\[[^\]]*\]/g, "").trim();
      for (const time of line.match(/\[\d+:\d+(?:[.:]\d+)?\]/g) || []) {
        const [, minutes, seconds, part = "0"] = /(\d+):(\d+)(?:[.:](\d+))?/.exec(time);
        timed.push({ start: Math.max(0, (Number(minutes) * 60 + Number(seconds)) * 1000 + Number(`0.${part}`) * 1000 - offset), value });
      }
    }
    if (timed.length) return [{ synced: true, line: timed.sort((a, b) => a.start - b.start) }];
    return [{ synced: false, line: text.split(/\r\n|\r|\n/).map((value) => ({ value })) }];
  }

  streamUrl(id, options) {
    return isLocal(id) ? this.local.link(id) : super.streamUrl(id, options);
  }

  coverUrl(id, size, none) {
    if (isLocal(id)) return this.local.coverLink(id);
    return this.alone ? "" : super.coverUrl(id, size, none);
  }

  // --- playlists

  listOf(id) {
    return this.local.lists.find((list) => list.id === id);
  }

  entry(list) {
    return { ...list, comment: "", device: true, songs: list.ids.map((id) => this.songOf(id)).filter(Boolean) };
  }

  async playlists() {
    return this.local.lists.concat(await super.playlists());
  }

  async playlist(id) {
    return this.listOf(id) ? this.entry(this.listOf(id)) : super.playlist(id);
  }

  async createPlaylist(name, ids, id) {
    if (!this.alone && !ids.some(isLocal) && !isLocal(id || "")) return super.createPlaylist(name, ids, id);
    const list = { id: `${MARK}list-${Date.now()}`, name, ids: [...ids], changed: new Date().toISOString() };
    this.local.lists.push(list);
    await this.local.keepLists();
    return list.id;
  }

  async changeList(id, change) {
    Object.assign(this.listOf(id), change, { changed: new Date().toISOString() });
    await this.local.keepLists();
  }

  async addToPlaylist(id, ids) {
    const list = this.listOf(id);
    if (list) return this.changeList(id, { ids: list.ids.concat(ids) });
    if (ids.some(isLocal)) throw new Error("这个歌单存在 NAS 上，放不了本机的歌。请新建一个歌单。");
    return super.addToPlaylist(id, ids);
  }

  async takeFromPlaylist(id, positions) {
    const list = this.listOf(id);
    if (!list) return super.takeFromPlaylist(id, positions);
    // Positions count the songs that are shown; others may be away for now.
    const shown = list.ids.filter((one) => this.songOf(one));
    const out = new Set(positions.map((at) => shown[at]));
    return this.changeList(id, { ids: list.ids.filter((one) => !out.has(one)) });
  }

  async changePlaylist(id, change) {
    return this.listOf(id) ? this.changeList(id, change) : super.changePlaylist(id, change);
  }

  async deletePlaylist(id) {
    if (!this.listOf(id)) return super.deletePlaylist(id);
    this.local.lists = this.local.lists.filter((list) => list.id !== id);
    return this.local.keepLists();
  }
}

// What can be chosen when a song is corrected, without a server to ask.
export const CHOICES = { styles: STYLES, languages: LANGUAGES, kinds: KINDS };
