// Play queue and audio element. Emits: "track", "queue", "state", "time",
// "blocked", "failed" and "sleep".

import { isLocal } from "./local.js";

const REPEAT = ["off", "all", "one"];

function shuffled(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function isLanHost(hostname) {
  return (
    /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/.test(hostname) ||
    hostname.endsWith(".local") ||
    !hostname.includes(".")
  );
}

export const SAFARI = /AppleWebKit\//.test(navigator.userAgent) && !/Chrome\/|Chromium\//.test(navigator.userAgent);

export class Player extends EventTarget {
  constructor(audio) {
    super();
    this.audio = audio;
    this.client = null;
    this.quality = "auto";
    this.stereo = false; // surround sound as two channels
    this.repeat = "off";
    this.shuffle = false;
    this.saved = null; // songs on this device, see saved.js
    this.sleep = null; // when to stop: { at: ms } or { song: true }, after this one
    this.fade = 0; // seconds in which a song goes over into the next
    this.leaving = null; // the song before, on its way out: { audio, link, timer }
    this.entering = 1; // how far the volume of the new one has come
    this.away = null; // the PC app says whether the NAS is reached from outside
    this.reset();

    this.listen(audio);
    this.bindMediaKeys();
  }

  listen(audio) {
    const on = (name, action) => audio.addEventListener(name, () => audio === this.audio && action());
    on("play", () => this.emit("state"));
    on("pause", () => {
      if (!audio.ended) this.endFade();
      this.emit("state");
    });
    on("ended", () => this.next({ automatic: true }));
    on("timeupdate", () => {
      this.checkSleep();
      if (!audio.paused) this.report();
      if (!audio.paused) this.tellPosition();
      if (!audio.paused && this.duration - this.position < 60) this.fetchAhead();
      this.emit("time");
      if (!audio.paused) this.checkFade();
    });
    on("error", () => this.recover());
  }

  // --- one song goes over into the next: both play for a few seconds

  checkFade() {
    const { fade, current, position, duration } = this;
    // A song that Safari plays on an AirPlay device stays with its player element.
    if (!fade || this.leaving || this.repeat === "one" || this.sleep?.song || this.audio.webkitCurrentPlaybackTargetIsWireless) return;
    const left = duration - position;
    if (!(left > 0.3 && left <= fade)) return;
    const next = this.queue[this.index + 1] || (this.repeat === "all" ? this.queue[0] : null);
    // The songs of an album belong together as they are, and jingles are too short.
    if (!next || next === current || (current.album && current.album === next.album)) return;
    if (duration < fade * 4 || (next.duration && next.duration < fade * 4)) return;
    const old = this.audio;
    this.audio = this.spare;
    this.spare = null;
    if (!this.audio) this.listen((this.audio = new Audio()));
    this.leaving = { audio: old, link: this.used };
    this.used = null;
    this.entering = 0;
    this.emit("swap");
    this.handing = true;
    this.next({ automatic: true });
    this.handing = false;
    const loud = old.volume;
    const begun = Date.now();
    let heard = 0; // when the new one could be heard first
    this.leaving.timer = setInterval(() => {
      const now = Date.now();
      const out = Math.min(1, (now - begun) / (left * 1000));
      if (!heard && !this.audio.paused && this.audio.currentTime > 0) heard = now;
      const come = heard ? Math.min(1, (now - heard) / (left * 700)) : 0;
      old.volume = loud * Math.cos((out * Math.PI) / 2);
      this.entering = Math.sin((come * Math.PI) / 2);
      this.emit("volume");
      if (out === 1 && (come === 1 || !heard)) this.endFade();
    }, 40);
  }

  endFade() {
    if (!this.leaving) return;
    const { audio, link, timer } = this.leaving;
    clearInterval(timer);
    this.leaving = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (link) URL.revokeObjectURL(link);
    this.spare = audio;
    this.entering = 1;
    this.emit("volume");
  }

  emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  reset() {
    this.endFade();
    this.dropAhead();
    this.queue = [];
    this.original = []; // queue order before shuffling
    this.index = -1;
    this.offset = 0; // a transcoded stream restarts here after seeking
    this.transcoding = false;
    this.local = false; // playing the copy on this device
    this.failures = 0;
    this.sleep = null;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.emit("queue");
    this.emit("track");
  }

  get current() {
    return this.queue[this.index] || null;
  }

  get playing() {
    return !this.audio.paused;
  }

  get position() {
    return this.offset + (this.audio.currentTime || 0);
  }

  get duration() {
    const real = this.audio.duration;
    if (!this.transcoding && Number.isFinite(real) && real > 0) return real;
    return this.current?.duration || 0;
  }

  // --- queue

  play(songs, start = 0) {
    if (!songs.length) return;
    this.original = [...songs];
    if (this.shuffle) {
      const first = songs[start];
      this.queue = [first, ...shuffled(songs.filter((_, i) => i !== start))];
      this.index = 0;
    } else {
      this.queue = [...songs];
      this.index = start;
    }
    this.failures = 0;
    this.load();
    this.emit("queue");
  }

  playShuffled(songs) {
    if (!songs.length) return;
    this.shuffle = true;
    this.play(songs, Math.floor(Math.random() * songs.length));
    this.emit("state");
  }

  // Adds after the current song, or at the end; starts playing when idle.
  add(songs, { next = false } = {}) {
    if (!songs.length) return;
    if (!this.current) return this.play(songs);
    const insert = (list, at) => list.slice(0, at).concat(songs, list.slice(at));
    const anchor = this.original.indexOf(this.current) + 1;
    this.original = insert(this.original, next ? anchor : this.original.length);
    this.queue = insert(this.queue, next ? this.index + 1 : this.queue.length);
    this.emit("queue");
  }

  remove(position) {
    const song = this.queue[position];
    this.queue = this.queue.filter((_, i) => i !== position);
    const at = this.original.indexOf(song);
    this.original = this.original.filter((_, i) => i !== at);
    if (!this.queue.length) return this.reset();
    if (position < this.index) this.index -= 1;
    else if (position === this.index) {
      const wasPlaying = this.playing;
      this.index = Math.min(this.index, this.queue.length - 1);
      this.load({ autoplay: wasPlaying });
    }
    this.emit("queue");
  }

  // Another place in the queue; the music goes on.
  move(from, to) {
    if (from === to || !this.queue[from] || !this.queue[to]) return;
    const song = this.current;
    const place = (list, a, b) => {
      const next = [...list];
      next.splice(b, 0, ...next.splice(a, 1));
      return next;
    };
    this.queue = place(this.queue, from, to);
    if (!this.shuffle) this.original = [...this.queue];
    // The same song may be in the queue twice, so the place is counted.
    if (from === this.index) this.index = to;
    else if (from < this.index && to >= this.index) this.index -= 1;
    else if (from > this.index && to <= this.index) this.index += 1;
    if (this.current !== song) this.index = this.queue.indexOf(song);
    this.emit("queue");
  }

  // --- sleep timer

  setSleep({ minutes = 0, song = false } = {}) {
    this.sleep = song ? { song } : minutes ? { at: Date.now() + minutes * 60_000 } : null;
    clearTimeout(this.sleepTimer);
    if (minutes) this.sleepTimer = setTimeout(() => this.checkSleep(), minutes * 60_000 + 50);
    this.emit("sleep");
  }

  checkSleep() {
    if (!this.sleep?.at || Date.now() < this.sleep.at) return;
    this.sleep = null;
    this.audio.pause();
    this.emit("sleep");
  }

  // Brings back the queue of an earlier visit, paused.
  restore({ queue, original, index, shuffle, position }) {
    this.queue = queue;
    this.original = original;
    this.index = Math.min(index, queue.length - 1);
    this.shuffle = shuffle;
    this.load({ autoplay: false });
    this.seek(position);
    this.emit("queue");
    this.emit("state");
  }

  // Goes on with a queue from another device.
  take(songs, index, position) {
    this.original = [...songs];
    this.queue = [...songs];
    this.index = index;
    this.shuffle = false;
    this.failures = 0;
    this.load();
    this.seek(position);
    this.emit("queue");
    this.emit("state");
  }

  jump(position) {
    if (!this.queue[position]) return;
    this.index = position;
    this.load();
    this.emit("queue");
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    const song = this.current;
    if (song) {
      if (this.shuffle) {
        this.queue = [song, ...shuffled(this.queue.filter((_, i) => i !== this.index))];
        this.index = 0;
      } else {
        this.queue = [...this.original];
        this.index = Math.max(0, this.queue.indexOf(song));
      }
    }
    this.emit("queue");
    this.emit("state");
  }

  cycleRepeat() {
    this.repeat = REPEAT[(REPEAT.indexOf(this.repeat) + 1) % REPEAT.length];
    this.emit("state");
  }

  next({ automatic = false } = {}) {
    if (!this.current) return;
    const autoplay = !(automatic && this.sleep?.song);
    if (!autoplay) {
      this.sleep = null;
      this.emit("sleep");
    }
    if (automatic && this.repeat === "one") return this.load({ autoplay });
    if (this.index + 1 < this.queue.length) this.index += 1;
    else if (this.repeat === "all") this.index = 0;
    else {
      // End of the queue: stay on the last song, ready to play again.
      this.load({ autoplay: false });
      return;
    }
    this.load({ autoplay });
    this.emit("queue");
  }

  previous() {
    if (!this.current) return;
    if (this.position > 3 || this.index === 0) return this.seek(0);
    this.index -= 1;
    this.load();
    this.emit("queue");
  }

  toggle() {
    if (!this.current) return;
    if (this.playing) this.audio.pause();
    else this.start();
  }

  // --- loading

  cap() {
    if (this.quality !== "auto") return Number(this.quality) || 0;
    const away = this.away ?? !isLanHost(this.client.baseUrl.hostname);
    return away ? 192 : 0;
  }

  // Plays without the NAS: a file of this device or a saved copy.
  here(id) {
    return isLocal(id) || Boolean(this.saved?.has(id));
  }

  // Browsers cannot decode APE, DSD, WMA and often ALAC; the server converts
  // those, and anything above the chosen bitrate.
  needsTranscode(song, cap = isLocal(song.id) ? 0 : this.cap()) {
    if (isLocal(song.id)) return false; // nobody here can convert it
    const playable = !song.contentType || this.audio.canPlayType(song.contentType) !== "";
    return !playable || (cap > 0 && (song.bitRate || Infinity) > cap);
  }

  // Lossless files are large: the next one is fetched while the current one
  // plays, so it starts at once and never stops to load.
  async fetchAhead() {
    const next = this.queue[this.index + 1] || (this.repeat === "all" ? this.queue[0] : null);
    if (!next || this.ahead?.id === next.id || this.repeat === "one") return;
    this.dropAhead();
    const bytes = ((next.bitRate || 900) * 1000 * next.duration) / 8;
    if (next.bitRate < 500 || bytes > 200e6 || this.needsTranscode(next) || this.here(next.id)) return;
    const ahead = (this.ahead = { id: next.id, stop: new AbortController(), link: "" });
    try {
      const response = await fetch(this.client.streamUrl(next.id, { stereo: this.stereo }), { signal: ahead.stop.signal });
      if (!response.ok) return;
      const file = await response.blob();
      if (this.ahead === ahead) ahead.link = URL.createObjectURL(file);
    } catch {
      // it is streamed as usual then
    }
  }

  dropAhead() {
    this.ahead?.stop.abort();
    if (this.ahead?.link) URL.revokeObjectURL(this.ahead.link);
    this.ahead = null;
  }

  // How the server should convert: FLAC loses nothing and is for original quality.
  // Safari does not play FLAC that is still being made.
  conversion(cap, plain = false) {
    const lossless = !plain && !cap && !SAFARI && this.audio.canPlayType("audio/flac") !== "";
    return lossless ? { format: "lossless" } : { format: "mp3", maxBitRate: cap || 320 };
  }

  source(timeOffset = 0) {
    const options = this.transcoding ? { ...this.conversion(this.cap(), this.plain), timeOffset } : {};
    return this.client.streamUrl(this.current.id, { ...options, stereo: this.stereo });
  }

  load({ autoplay = true, forceTranscode = false, plain = false, fromNas = forceTranscode } = {}) {
    const song = this.current;
    if (!song) return;
    const before = this.leaving?.audio;
    if (!this.handing) this.endFade();
    this.local = !fromNas && Boolean(this.saved?.has(song.id));
    this.transcoding = !this.local && (forceTranscode || this.needsTranscode(song));
    this.plain = plain; // MP3, which everything plays
    this.offset = 0;
    this.reported = { started: false, counted: false };
    const link = this.local && this.saved.link(song.id);
    if (this.local && !link) this.loadSaved(song);
    else this.audio.src = link || (!this.transcoding && this.ahead?.id === song.id && this.ahead.link) || this.source();
    if (this.used) URL.revokeObjectURL(this.used); // the file of the song before
    this.used = null;
    if (this.ahead?.id === song.id && this.ahead.link && this.audio.src === this.ahead.link) {
      this.used = this.ahead.link; // kept until the next song
      this.ahead = null;
    } else this.dropAhead();
    if (autoplay) this.start();
    else this.audio.pause();
    this.saved?.prepare(song, this.queue[this.index + 1] || (this.repeat === "all" ? this.queue[0] : null), this.handing && before?.src);
    this.describe(song);
    this.emit("track");
  }

  // The saved copy has to be read first; pressing pause or skipping meanwhile counts.
  async loadSaved(song) {
    this.audio.removeAttribute("src");
    this.audio.load(); // silences the previous song
    const queue = this.queue;
    const index = this.index;
    const link = await this.saved.load(song.id);
    if (this.queue !== queue || this.index !== index || !this.local || this.audio.hasAttribute("src")) return;
    const autoplay = !this.audio.paused;
    if (!link) return this.load({ autoplay, fromNas: true });
    this.audio.src = link;
    if (autoplay) this.start();
  }

  start() {
    if (this.sleep?.at < Date.now()) this.setSleep(); // it ran out while paused
    this.audio.play().catch((error) => {
      // Decoding problems arrive through the "error" event instead.
      if (error?.name === "NotAllowedError") this.emit("blocked");
    });
  }

  recover() {
    const song = this.current;
    if (!song || !this.audio.hasAttribute("src")) return;
    if (isLocal(song.id)) return this.giveUp(song);
    if (this.local) return this.load({ fromNas: true });
    if (!this.transcoding) return this.load({ forceTranscode: true });
    if (this.conversion(this.cap(), this.plain).format !== "mp3") return this.load({ forceTranscode: true, plain: true });
    if (this.saved?.size || this.queue.some((item) => isLocal(item.id))) return this.skipToSaved(song);
    this.giveUp(song);
  }

  // Without the NAS, carry on with the next song that is on this device.
  async skipToSaved(song) {
    const reachable = await this.client.ping().then(
      () => true,
      (error) => !(error instanceof TypeError || /HTTP 50[234]/.test(error?.message))
    );
    if (this.current !== song) return;
    if (reachable) return this.giveUp(song);
    const ahead = this.queue.findIndex((item, i) => i > this.index && this.here(item.id));
    const next = ahead < 0 && this.repeat === "all" ? this.queue.findIndex((item) => this.here(item.id)) : ahead;
    this.emit("unreachable", { skip: next >= 0 });
    if (next >= 0) this.jump(next);
    else this.emit("state");
  }

  giveUp(song) {
    this.failures += 1;
    const skip = this.failures < 3 && this.index + 1 < this.queue.length;
    const { code, message } = this.audio.error || {};
    this.emit("failed", { song, skip, said: `${code || ""} ${message || ""}`.trim() });
    if (skip) this.next();
    else this.emit("state");
  }

  seek(seconds) {
    this.jumped = true; // shown at once, also where the time is drawn rarely
    if (!this.current || !this.duration) return;
    const target = Math.min(Math.max(0, seconds), this.duration);
    if (!this.transcoding) {
      this.audio.currentTime = target;
    } else {
      const wasPlaying = this.playing;
      this.offset = Math.floor(target);
      this.audio.src = this.source(this.offset);
      if (wasPlaying) this.start();
    }
    this.emit("time");
  }

  // "Now playing" at the start; a play counts after half the song or 4 minutes.
  report() {
    const song = this.current;
    if (!song || !this.client) return;
    if (this.position > 0) this.failures = 0;
    if (!this.reported.started) {
      this.reported.started = true;
      this.client.scrobble(song.id, false).catch(() => {});
    }
    if (!this.reported.counted && this.duration && this.position >= Math.min(this.duration / 2, 240)) {
      this.reported.counted = true;
      this.client.scrobble(song.id, true).catch(() => {});
    }
  }

  // --- lock screen and media keys

  describe(song) {
    if (!("mediaSession" in navigator)) return;
    const cover = this.client.coverUrl(song.coverArt, 512);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title,
      artist: song.artist,
      album: song.album,
      artwork: cover ? [{ src: cover, sizes: "512x512" }] : []
    });
  }

  // iPhones show the bar on the lock screen only when told where the song is.
  tellPosition() {
    const { duration, position } = this;
    if (!navigator.mediaSession?.setPositionState || !(duration > 0)) return;
    try {
      navigator.mediaSession.setPositionState({ duration, position: Math.min(position, duration), playbackRate: 1 });
    } catch {
      // not while the length is still unknown
    }
  }

  bindMediaKeys() {
    if (!("mediaSession" in navigator)) return;
    const handlers = {
      play: () => this.start(),
      pause: () => this.playing && this.toggle(),
      previoustrack: () => this.previous(),
      nexttrack: () => this.next(),
      seekto: (details) => this.seek(details.seekTime)
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // Not every browser knows every action.
      }
    }
  }
}
