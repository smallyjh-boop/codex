// Playlists live on the NAS (Navidrome), so every device and every Subsonic
// app shows the same ones. A copy is kept here to open them at once and offline.

import { cache, compact } from "./library.js";

export const TODAY = "今日推荐"; // made by this app; also what the watch plays
const MARK = "qnap-music ";

export class Playlists extends EventTarget {
  constructor() {
    super();
    this.all = []; // { id, name, comment, changed, songs: [song] }
  }

  // "今日推荐" has its own place on the start page.
  get own() {
    return this.all.filter((list) => !this.isToday(list));
  }

  isToday(list) {
    return list.name === TODAY && (list.comment || "").startsWith(MARK);
  }

  changed() {
    this.dispatchEvent(new Event("change"));
  }

  key() {
    return `playlists|${this.client.baseUrl.origin}|${this.client.username}`;
  }

  save() {
    return cache.write(this.key(), this.all);
  }

  async open(client) {
    this.client = client;
    const saved = await cache.read(this.key());
    if (client !== this.client || !saved || this.all.length) return;
    this.all = saved;
    this.changed();
  }

  close() {
    this.client = null;
    this.all = [];
  }

  // Fetches the songs only of playlists that changed since last time.
  async refresh() {
    const { client } = this;
    const found = await client.playlists();
    const before = new Map(this.all.map((list) => [list.id, list]));
    const all = await Promise.all(
      found.map(async (list) => {
        const old = before.get(list.id);
        if (old && old.changed === list.changed) return old;
        return this.read(await client.playlist(list.id));
      })
    );
    if (client !== this.client) return;
    this.all = all;
    this.changed();
    this.save();
  }

  read({ id, name, comment, changed, readonly, entry, device, songs }) {
    if (device) return { id, name, comment, changed, readonly: false, device, songs }; // kept here, see local.js
    return { id, name, comment: comment || "", changed, readonly: Boolean(readonly), songs: (entry || []).map((song) => compact(song)) };
  }

  async reload(id) {
    const list = this.read(await this.client.playlist(id));
    const at = this.all.findIndex((item) => item.id === id);
    if (at < 0) this.all.push(list);
    else this.all[at] = list;
    this.changed();
    this.save();
    return list;
  }

  async create(name, songs) {
    return this.reload(await this.client.createPlaylist(name, songs.map((song) => song.id)));
  }

  // Leaves out songs that are already in the list; returns how many were added.
  async add(list, songs) {
    const known = new Set(list.songs.map((song) => song.id));
    const fresh = songs.filter((song) => !known.has(song.id));
    if (fresh.length) await this.client.addToPlaylist(list.id, fresh.map((song) => song.id));
    await this.reload(list.id);
    return fresh.length;
  }

  async take(list, ids) {
    const fresh = await this.reload(list.id); // positions must be those on the NAS now
    const positions = fresh.songs.flatMap((song, i) => (ids.has(song.id) ? [i] : []));
    await this.client.takeFromPlaylist(list.id, positions);
    return this.reload(list.id);
  }

  async rename(list, name) {
    await this.client.changePlaylist(list.id, { name });
    await this.reload(list.id);
  }

  async remove(list) {
    await this.client.deletePlaylist(list.id);
    this.all = this.all.filter((item) => item !== list);
    this.changed();
    this.save();
  }

  // The first device of the day chooses; the others show the same songs.
  async today(date, choose) {
    const find = () => this.all.find((item) => this.isToday(item));
    const chosen = (list) => list?.comment === MARK + date && list.songs.length > 0;
    if (chosen(find())) return find().songs;
    const { client } = this;
    const begun = Date.now();
    const songs = await choose();
    if (!songs.length || client !== this.client) return [];
    // Choosing may have taken long: did another device do it meanwhile?
    if (Date.now() - begun > 1000) await this.refresh();
    const list = find();
    if (chosen(list)) return list.songs;
    const ids = songs.map((song) => song.id);
    const id = await this.client.createPlaylist(TODAY, ids, list?.id);
    await this.client.changePlaylist(id, { comment: MARK + date });
    await this.reload(id);
    return songs;
  }
}
