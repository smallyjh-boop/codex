// Goes on with what another device was playing. This page tells the NAS where
// it is, as Places.kt does for the Android app; server/place.go keeps it.

import { isLocal } from "./local.js";

const SONGS = 200; // of a queue, as many as the NAS keeps
const BEFORE = 20;
const EVERY = 60; // seconds
const DEVICE_KEY = "qmp.device";
export const FOLLOW_KEY = "qmp.follow";
const DECLINED_KEY = "qmp.follow.declined";
const QUIET = 3 * 60 * 60; // seconds until a declined device is offered again

function deviceId() {
  let id = localStorage.getItem(DEVICE_KEY);
  if (!id) {
    id = [...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(DEVICE_KEY, id);
  }
  return id;
}

export function deviceName(agent, touches, pcApp) {
  if (pcApp) return "电脑";
  if (/iPhone|iPod/.test(agent)) return "iPhone";
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && touches > 1)) return "iPad";
  if (/Android/.test(agent)) return "安卓网页";
  return "电脑网页";
}

// The songs around the current one that other devices can play too.
export function partOf(queue, index) {
  const from = Math.max(0, index - BEFORE);
  const near = queue.slice(from, from + SONGS);
  return {
    songs: near.filter((song) => !isLocal(song.id)).map((song) => song.id).join(","),
    index: near.slice(0, index - from).filter((song) => !isLocal(song.id)).length
  };
}

export class Places {
  constructor(player, { phoneApp, pcApp }) {
    this.player = player;
    this.device = phoneApp?.deviceId?.() || deviceId();
    this.name = deviceName(navigator.userAgent, navigator.maxTouchPoints, pcApp);
    this.since = 0; // the current song plays since then
    this.told = null;
    if (phoneApp) return; // plays on while this page sleeps, and tells it itself
    player.addEventListener("track", () => (this.since = 0));
    player.addEventListener("time", () => player.playing && this.look());
    player.addEventListener("state", () => player.playing || this.stop());
    window.addEventListener("pagehide", () => this.stop());
  }

  look() {
    const { current, queue, position } = this.player;
    const now = Date.now() / 1000;
    this.since ||= now;
    if (now - this.since < 10 || !current || isLocal(current.id)) return;
    const { told } = this;
    const same = told?.song === current.id && told.queue === queue;
    // Wound on or held up: not where the clock says it is.
    const strayed = same && Math.abs(told.position + (told.playing ? now - told.at : 0) - position) > 5;
    if (!same || strayed || !told.playing || now - told.at >= EVERY) this.tell(true);
  }

  stop() {
    if (this.told?.playing && this.told.song === this.player.current?.id && this.player.position > 0) this.tell(false);
  }

  tell(playing) {
    const { client, current, queue, index, position } = this.player;
    if (!client || client.alone) return;
    const part = partOf(queue, index);
    if (this.told?.song === current.id && this.told.queue === queue) delete part.songs;
    const told = (this.told = { song: current.id, queue, position, playing, at: Date.now() / 1000 });
    client.tellPlace({ device: this.device, name: this.name, every: EVERY, position: Math.floor(position), playing, ...part }).catch(() => {
      if (this.told === told) this.told = null; // the songs have to go again
    });
  }

  // The place on another device, if that was used after this one.
  async ask(client) {
    if (client.alone || localStorage.getItem(FOLLOW_KEY) === "off") return null;
    const other = await client.otherPlace(this.device).catch(() => null);
    if (!other) return null;
    const declined = JSON.parse(localStorage.getItem(DECLINED_KEY) || "null");
    if (declined?.device === other.device && other.at - declined.at < QUIET) return null;
    const { current, position } = this.player;
    if (current?.id === other.song.id && Math.abs(position - other.position) < 15) return null;
    return { ...other, asked: Date.now() };
  }

  decline({ device, at }) {
    localStorage.setItem(DECLINED_KEY, JSON.stringify({ device, at }));
  }
}
