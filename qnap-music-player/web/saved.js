// Songs saved on this device, so they play without the NAS. In a browser (and
// the PC app) the files live in IndexedDB, which also works on a plain http
// address; the Android app keeps them as files, see SavedOnPhone in native.js.

const PARALLEL = 2;

// Expected size, to warn before filling the disk. `rate` 0 keeps the original.
export function estimateBytes(songs, rate) {
  let bytes = 0;
  for (const song of songs) {
    const kbps = song.bitRate || 900; // unknown is usually lossless
    bytes += ((song.duration || 240) * (rate ? Math.min(kbps, rate) : kbps) * 1000) / 8;
  }
  return bytes;
}

// What both kinds of storage share: which songs are there and how far a run is.
// Emits "change" (songs came or went), "progress" and "finished".
export class Saved extends EventTarget {
  constructor() {
    super();
    this.sizes = new Map(); // song id -> bytes
    this.bytes = 0;
    this.done = 0;
    this.total = 0; // songs in the current run; 0 when idle
  }

  emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  get size() {
    return this.sizes.size;
  }

  has(id) {
    return this.sizes.has(id);
  }

  note(id, bytes) {
    this.bytes += bytes - (this.sizes.get(id) || 0);
    this.sizes.set(id, bytes);
  }

  forget(id) {
    this.bytes -= this.sizes.get(id) || 0;
    this.sizes.delete(id);
  }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("qmp-saved", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("files"); // id -> Blob
      request.result.createObjectStore("sizes"); // id -> bytes, so listing does not touch the files
      request.result.createObjectStore("waiting"); // "songs" -> an unfinished run
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export class SavedInBrowser extends Saved {
  constructor(player) {
    super();
    this.player = player; // decides which formats need converting
    this.client = null;
    this.waiting = [];
    this.links = new Map(); // object URLs of the current and the next song
    this.run = 0; // increases when a run is stopped
    this.cleared = 0;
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

  // Reads what is saved and carries on with a run that was cut off.
  async open(client) {
    this.client = client;
    try {
      const sizes = new Map();
      await this.transaction(["sizes"], "readonly", (store) => {
        store.openCursor().onsuccess = ({ target: { result: cursor } }) => {
          if (!cursor) return;
          sizes.set(cursor.key, cursor.value);
          cursor.continue();
        };
      });
      const unfinished = await this.transaction(["waiting"], "readonly", (store) => store.get("songs"));
      if (client !== this.client) return;
      this.sizes = sizes;
      this.bytes = [...sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
      this.emit("change");
      if (unfinished?.songs.length) this.add(unfinished.songs, unfinished.rate);
    } catch {
      // Private browsing: nothing saved, and saving will say why it fails.
    }
  }

  add(songs, rate) {
    const known = new Set(this.waiting.map((song) => song.id));
    const fresh = songs.filter((song) => !this.has(song.id) && !known.has(song.id));
    if (!fresh.length) return;
    this.rate = rate;
    this.waiting = this.waiting.concat(fresh);
    this.total += fresh.length;
    this.remember();
    navigator.storage?.persist?.().catch(() => {}); // asks the browser not to clear it by itself
    this.emit("progress");
    if (!this.working) this.work(this.run);
  }

  remember() {
    const songs = this.waiting.map(({ id, title, contentType, bitRate }) => ({ id, title, contentType, bitRate }));
    return this.transaction(["waiting"], "readwrite", (store) => store.put({ songs, rate: this.rate }, "songs")).catch(
      () => {}
    );
  }

  async work(run) {
    this.working = true;
    let failed = 0;
    let problem = null;
    const worker = async () => {
      while (!problem && run === this.run) {
        const song = this.next();
        if (!song) return;
        try {
          await this.fetchSong(song, run);
          if (run !== this.run) return;
        } catch (error) {
          if (run !== this.run) return;
          if (error?.name === "QuotaExceededError") problem = "space";
          else if (error instanceof TypeError || /HTTP 50[234]/.test(error?.message)) problem = "network";
          else if (error?.name === "InvalidStateError" || error?.name === "SecurityError") problem = "storage";
          else failed += 1;
        }
        if (problem) break; // the song stays on the list
        this.waiting = this.waiting.filter((item) => item !== song);
        this.done += 1;
        this.emit("progress");
        if (this.done % 10 === 0) this.remember();
      }
    };
    this.busy = new Set();
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (run !== this.run) return;
    this.finish({ failed, problem });
  }

  next() {
    const song = this.waiting.find((item) => !this.busy.has(item.id));
    if (song) this.busy.add(song.id);
    return song;
  }

  finish(result) {
    const saved = this.done - (result.failed || 0);
    if (result.problem !== "network") this.waiting = [];
    this.remember(); // what is left carries on next time
    this.waiting = [];
    this.working = false;
    this.done = this.total = 0;
    this.emit("progress");
    this.emit("finished", { ...result, saved });
  }

  async fetchSong(song, run) {
    const convert = this.player.needsTranscode(song, this.rate);
    const url = this.client.streamUrl(song.id, convert ? { ...this.player.conversion(this.rate), whole: true, stereo: this.player.stereo } : { stereo: this.player.stereo });
    const response = await fetch(url, { credentials: "omit" });
    // Subsonic reports errors as JSON with status 200.
    if (!response.ok || /json|xml/.test(response.headers.get("Content-Type") || "")) {
      throw new Error(`HTTP ${response.status}`);
    }
    const file = await response.blob();
    if (!file.size) throw new Error("empty file");
    if (run !== this.run) return;
    const { cleared } = this;
    await this.transaction(["files", "sizes"], "readwrite", (files, sizes) => {
      files.put(file, song.id);
      return sizes.put(file.size, song.id);
    });
    if (cleared !== this.cleared) return; // everything was deleted while this one was written
    this.note(song.id, file.size);
    this.emit("change");
  }

  stop() {
    if (!this.total) return;
    this.run += 1;
    this.finish({ stopped: true });
  }

  async remove(ids) {
    await this.transaction(["files", "sizes"], "readwrite", (files, sizes) => {
      for (const id of ids) {
        files.delete(id);
        sizes.delete(id);
      }
    });
    for (const id of ids) this.forget(id);
    this.emit("change");
  }

  // pairs: [song id from before, id now], after files were renamed on the NAS.
  async move(pairs) {
    await this.transaction(["files", "sizes"], "readwrite", (files, sizes) => {
      for (const [from, to] of pairs) {
        files.get(from).onsuccess = ({ target: { result: file } }) => {
          if (!file) return;
          files.put(file, to);
          sizes.put(file.size, to);
          files.delete(from);
          sizes.delete(from);
        };
      }
    });
    for (const [from, to] of pairs) {
      const bytes = this.sizes.get(from) || 0;
      this.forget(from);
      this.note(to, bytes);
    }
    this.emit("change");
  }

  async clear() {
    this.stop();
    this.cleared += 1;
    this.sizes.clear();
    this.bytes = 0;
    this.emit("change");
    await this.transaction(["files", "sizes", "waiting"], "readwrite", (...stores) => {
      for (const store of stores) store.clear();
    }).catch(() => {});
  }

  // --- playing

  // A link that is ready now. Phones with the screen off may not wait for a
  // database between two songs, so the next song is prepared early.
  link(id) {
    return this.links.get(id);
  }

  async load(id) {
    if (this.links.has(id)) return this.links.get(id);
    const file = await this.transaction(["files"], "readonly", (store) => store.get(id)).catch(() => null);
    if (!file) return null;
    if (!this.links.has(id)) this.links.set(id, URL.createObjectURL(file));
    return this.links.get(id);
  }

  prepare(current, next, leaving) {
    for (const [id, url] of this.links) {
      if (id === current?.id || id === next?.id || url === leaving) continue; // the last is still to be heard
      URL.revokeObjectURL(url);
      this.links.delete(id);
    }
    if (next && this.has(next.id)) this.load(next.id);
  }
}
