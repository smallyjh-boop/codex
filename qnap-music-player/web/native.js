// Inside the Android app the phone plays the music (it keeps going with the
// screen off); the page shows it and sends commands. See android-app/.

import { isLocal } from "./local.js";
import { Player } from "./player.js";
import { Saved } from "./saved.js";

const bridge = window.QnapNative;
const SHUFFLE_KEY = "qmp.shuffle";

let found = null; // waits for the phone's answer
let screens = null;

const app = (host) => ({
  network: () => JSON.parse(host.network()),
  setAddresses: (home, away) => JSON.parse(host.setAddresses(home, away)),
  recheck: () => host.recheck(),
  // The addresses of every NAS in the home network that runs this player.
  find: () =>
    window.QnapDesktop
      ? host.find()
      : new Promise((resolve) => {
          found = resolve;
          host.find();
        }),
  openTailscale: () => host.openTailscale(),
  version: () => host.version?.() || "",
  crash: () => host.crash?.() || "",
  stopped: () => host.stopped?.() || "",
  told: () => Boolean(host.told?.()),
  upgrade: (what) => host.upgrade?.(what), // a sum for the phone, an address for the PC
  restart: () => host.restart?.(),
  upgradeInBrowser: host.upgradeInBrowser && (() => host.upgradeInBrowser()),
  allowUpgrade: () => host.allowUpgrade(),
  upgradeReport: () => host.upgradeReport?.() || "",
  setEqualizer: (gains) => host.setEqualizer?.(JSON.stringify(gains)),
  setFade: host.setFade && ((seconds) => host.setFade(seconds)),
  // Addresses of televisions and loudspeakers in the home network, for web/cast.js.
  findScreens:
    host.findScreens &&
    (() =>
      window.QnapDesktop
        ? host.findScreens()
        : new Promise((resolve) => {
            screens = resolve;
            host.findScreens();
          })),
  setStereo: host.setStereo && ((on) => host.setStereo(on)),
  setEven: host.setEven && ((on) => host.setEven(on))
});

export const phoneApp = bridge && app(bridge);

// The PC app (see desktop/) also knows two NAS addresses, but the page itself
// plays the music, as in a browser.
export const pcApp = window.QnapDesktop && {
  ...app(window.QnapDesktop),
  onNetwork: (listener) => window.QnapDesktop.onNetwork((network) => listener(JSON.parse(network)))
};

// The music files of the phone or PC, for local.js. Both apps answer under
// /local/, so the files never pass through the page as a whole.
const place = (id, part = "") => `/local/file?id=${encodeURIComponent(id)}${part}`;
const files = (host) => ({
  scan: async () => {
    const answer = await fetch("/local/list");
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    return answer.json();
  },
  read: async (id, start, length) => {
    if (length <= 0) return new Uint8Array(0);
    const answer = await fetch(place(id, `&from=${start}&length=${length}`));
    if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
    return new Uint8Array(await answer.arrayBuffer());
  },
  url: (id) => place(id),
  ...host
});
let picked = null;
export const deviceFiles = bridge?.localRoots
  ? files({
      phone: true,
      roots: async () => JSON.parse(bridge.localRoots()),
      pick: (kind) => new Promise((resolve) => {
        picked = resolve;
        bridge.localPick(kind);
      }),
      drop: async (id) => bridge.localDrop(id)
    })
  : window.QnapDesktop?.localRoots
    ? files({
        roots: () => window.QnapDesktop.localRoots(),
        pick: (kind) => window.QnapDesktop.localPick(kind),
        drop: (id) => window.QnapDesktop.localDrop(id),
        dropped: (list) => window.QnapDesktop.localDropped(list)
      })
    : null;

// Same order as Song.kt.
const toNative = (song) => [
  song.id, song.title, song.artist, song.album, isLocal(song.id) ? "" : song.coverArt, // the phone finds it in the file
  song.duration, song.contentType, song.bitRate
];
const fromNative = ([id, title, artist, album, coverArt, duration, contentType, bitRate]) => ({
  id, title, artist, album, coverArt, duration, contentType, bitRate
});

const PART = 1000; // songs handed over at once; e-readers have little memory

export class NativePlayer extends Player {
  constructor() {
    super(new Audio()); // never loaded; Player's queue handling is reused
    this.phone = { playing: false, position: 0, duration: 0 };
    this.receivedAt = 0;
    this.serial = 0; // events older than our last command are ignored
    this.sent = this.queue;
    this.connected = true;
    window.qnapEvent = (event) => this.receive(event);
    setInterval(() => this.playing && super.emit("time"), 500);
  }

  // --- what the page reads

  get playing() {
    return Boolean(this.phone?.playing);
  }

  get position() {
    const moved = this.phone.moving ? (Date.now() - this.receivedAt) / 1000 : 0;
    return Math.min(this.phone.position + moved, this.duration || Infinity);
  }

  get duration() {
    return this.phone.duration || this.current?.duration || 0;
  }

  get quality() {
    return this.chosenQuality;
  }

  set quality(value) {
    this.chosenQuality = value;
    if (this.connected) bridge.setQuality(value);
  }

  // --- commands

  emit(name, detail) {
    if (name === "queue" && this.connected) {
      this.sendQueue();
      localStorage.setItem(SHUFFLE_KEY, this.shuffle ? "on" : "off");
    }
    super.emit(name, detail);
  }

  sendQueue() {
    if (this.queue === this.sent) return;
    this.sent = this.queue;
    const part = (at) => JSON.stringify(this.queue.slice(at, at + PART).map(toNative));
    let at = 0;
    for (; at + PART < this.queue.length; at += PART) bridge.addQueue(part(at));
    bridge.setQueue(part(at), this.index, ++this.serial);
  }

  load({ autoplay = true } = {}) {
    if (!this.current) return;
    this.sendQueue();
    this.phone = { playing: autoplay, moving: false, position: 0, duration: 0 };
    bridge.playAt(this.index, autoplay, ++this.serial);
    this.emit("track");
  }

  toggle() {
    if (!this.current) return;
    if (this.playing) bridge.pause();
    else bridge.play();
  }

  seek(seconds) {
    this.jumped = true;
    if (!this.current) return;
    this.phone = { ...this.phone, position: seconds, moving: false };
    bridge.seek(seconds);
    this.emit("time");
  }

  cycleRepeat() {
    super.cycleRepeat();
    bridge.setRepeat(this.repeat);
  }

  // The phone counts: this page sleeps while the screen is off.
  setSleep({ minutes = 0, song = false } = {}) {
    if (!bridge.setSleep) return this.emit("sleep", { old: true });
    this.sleep = song ? { song } : minutes ? { at: Date.now() + minutes * 60_000 } : null;
    bridge.setSleep(minutes * 60, song);
    this.emit("sleep");
  }

  reset() {
    super.reset();
    if (this.connected) this.phone = { playing: false, position: 0, duration: 0 };
  }

  logout() {
    bridge.logout();
  }

  // Connects after sign-in; picks up whatever the phone is already playing.
  resume({ autoplay }) {
    if (!this.client.alone) bridge.setAuth(this.client.username, this.client.token, this.client.salt);
    this.autoplay = autoplay;
    this.adopting = true;
    bridge.sync();
  }

  // --- events from the phone

  receive(event) {
    if (event.type === "ready") {
      if (!this.adopting) return;
      if (!event.state) return bridge.sync();
      this.adopting = false;
      const songs = [];
      for (let part; !part || part.length === PART; ) {
        part = JSON.parse(bridge.queue(songs.length, PART)).map(fromNative);
        songs.push(...part);
      }
      this.queue = this.original = this.sent = songs;
      this.shuffle = localStorage.getItem(SHUFFLE_KEY) === "on";
      this.serial = event.state.serial;
      this.index = songs.length ? event.state.index : -1;
      this.repeat = event.state.repeat;
      this.update(event.state);
      super.emit("queue");
      super.emit("track");
      if (this.autoplay && !this.wary && songs.length && !this.playing) bridge.play();
    } else if (event.type === "queue") {
      // Chosen in the car.
      Object.assign(this, { adopting: true, autoplay: false });
      bridge.sync();
    } else if (event.type === "state") {
      if (this.adopting || event.state.serial !== this.serial) return;
      const changed = event.state.index !== this.index;
      this.index = event.state.index;
      this.update(event.state);
      if (changed) {
        super.emit("track");
        super.emit("queue");
      }
    } else if (event.type === "failed") {
      this.emit("failed", { song: { title: event.title }, skip: event.skip });
    } else if (event.type === "unreachable") {
      this.emit("unreachable", { skip: event.skip });
    } else if (event.type === "saved") {
      this.saved?.receive(event);
    } else if (event.type === "local") {
      picked?.(event.picked);
    } else if (event.type === "found") {
      found?.(event.addresses);
    } else if (event.type === "screens") {
      screens?.(event.places);
    } else if (event.type === "watch") {
      this.saved?.emit("watch", event.status);
    } else if (event.type === "upgrade") {
      this.emit("upgrade", event);
    } else if (event.type === "network") {
      this.emit("network", event.network);
    }
  }

  update(state) {
    this.phone = state;
    this.receivedAt = Date.now();
    // Seconds left, -1 for the end of the song, 0 for none.
    const { sleep = 0 } = state;
    if (Boolean(sleep) !== Boolean(this.sleep) || sleep < 0 !== Boolean(this.sleep?.song)) {
      this.sleep = sleep < 0 ? { song: true } : sleep ? { at: Date.now() + sleep * 1000 } : null;
      this.emit("sleep");
    }
    this.emit("state");
    this.emit("time");
  }

  // The phone does these itself.
  recover() {}
  report() {}
  checkSleep() {}
  describe() {}
  bindMediaKeys() {}
}

// Songs saved as files by the Android app, which also downloads them with the
// page closed.
export class SavedOnPhone extends Saved {
  async open() {
    this.read();
  }

  read() {
    const { songs, done, total } = JSON.parse(bridge.saved());
    this.sizes = new Map(Object.entries(songs));
    this.bytes = [...this.sizes.values()].reduce((sum, bytes) => sum + bytes, 0);
    Object.assign(this, { done, total });
    this.emit("change");
    this.emit("progress");
  }

  add(songs, rate) {
    bridge.save(JSON.stringify(songs.filter((song) => !this.has(song.id)).map(toNative)), rate);
  }

  // Songs for the watch are downloaded by the watch itself.
  addOnWatch(songs) {
    bridge.saveOnWatch(JSON.stringify(songs.map(toNative)));
  }

  stop() {
    bridge.stopSaving();
  }

  async remove(ids) {
    bridge.removeSaved(JSON.stringify(ids));
    this.read();
  }

  async move(pairs) {
    if (!bridge.moveSaved) return; // an app from before 0.9.15
    bridge.moveSaved(JSON.stringify(pairs));
    this.read();
  }

  async clear() {
    bridge.clearSaved();
    this.read();
  }

  receive({ id, bytes, done, total, finished }) {
    if (id) {
      this.note(id, bytes);
      this.emit("change");
    }
    Object.assign(this, { done, total });
    this.emit("progress");
    if (finished) this.emit("finished", finished);
  }

  // The phone picks the saved copy itself.
  prepare() {}
}
