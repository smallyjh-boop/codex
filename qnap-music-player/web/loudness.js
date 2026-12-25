// Makes songs equally loud: louder ones are turned down to a common level, and
// nothing is turned up, so nothing can distort. The NAS measures the songs, see
// server/loud.go; the Android app does the same sum in Loudness.kt.

import { isLocal } from "./local.js";

export const EVEN_KEY = "qmp.even";
const KNOWN_KEY = "qmp.loudness";
const TARGET = -16; // LUFS
const USUAL = -10; // of a song nobody has measured yet
const AHEAD = 3;
const KEPT = 3000;

export const levelFor = (loudness) => Math.min(1, 10 ** ((TARGET - loudness) / 20));

// iPhones leave the volume to their buttons; there only Web Audio can change it.
export function volumeWorks() {
  const audio = new Audio();
  audio.volume = 0.5;
  return audio.volume === 0.5;
}

export class Loudness {
  constructor(player, apply) {
    this.player = player;
    this.apply = apply;
    this.level = 1;
    this.known = new Map();
    try {
      this.known = new Map(JSON.parse(localStorage.getItem(KNOWN_KEY)) || []);
    } catch {
      // measured again
    }
    this.on = localStorage.getItem(EVEN_KEY) !== "off";
    player.addEventListener("track", () => this.follow());
  }

  set(on) {
    this.on = on;
    localStorage.setItem(EVEN_KEY, on ? "on" : "off");
    this.follow();
  }

  wanted(id) {
    if (!this.on || !this.known.size) return 1; // no NAS that measures, as far as known
    return levelFor(this.known.get(id) ?? USUAL);
  }

  async follow() {
    const { player } = this;
    const song = player.current;
    if (!song) return;
    this.go(this.wanted(song.id));
    if (!this.on || player.client?.alone) return;
    await this.learn([song]);
    if (player.current !== song) return;
    this.go(this.wanted(song.id), true);
    this.learn(player.queue.slice(player.index + 1, player.index + 1 + AHEAD));
  }

  async learn(songs) {
    const ids = songs.map((song) => song.id).filter((id) => !isLocal(id) && !this.known.has(id));
    if (!ids.length) return;
    const levels = await this.player.client.loudness(ids).catch(() => ({}));
    if (!Object.keys(levels).length) return;
    for (const [id, level] of Object.entries(levels)) this.known.set(id, level);
    while (this.known.size > KEPT) this.known.delete(this.known.keys().next().value);
    try {
      localStorage.setItem(KNOWN_KEY, JSON.stringify([...this.known]));
    } catch {
      // full; asked again next time
    }
  }

  // A song that plays already changes slowly.
  go(level, slowly = false) {
    clearInterval(this.moving);
    const from = this.level;
    let step = slowly && this.player.playing ? 0 : 20;
    const move = () => {
      step = Math.min(20, step + 1);
      this.level = from + ((level - from) * step) / 20;
      this.apply(this.level);
      if (step === 20) clearInterval(this.moving);
    };
    if (step < 20 && from !== level) this.moving = setInterval(move, 50);
    else move();
  }
}
