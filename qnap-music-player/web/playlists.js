// Playlists live on the NAS (Navidrome), so every device and every Subsonic
// app shows the same ones. A copy is kept here to open them at once and offline.

import { cache, compact } from "./library.js";

export const TODAY = "今日推荐"; // made by this app; also what the watch plays
const MARK = "qnap-music ";
const MIX = `${MARK}mix `; // then the week and the name, see mixes.js
const KEPT = "来自“为你整理”"; // was changed by hand, so it stays as it is

export class Playlists extends EventTarget {
  constructor() {
    super();
    this.all = []; // { id, name, comment, changed, songs: [song] }
  }

  // "今日推荐" has its own place on the start page.
  get own() {
    return this.all.filter((list) => !this.isToday(list) && !this.isMix(list));
  }

  // Made for the listener every week. One that was given another name is their own.
  get mixes() {
    return this.all.filter((list) => this.isMix(list)).sort((a, b) => a.comment.localeCompare(b.comment));
  }

  isMix(list) {
    const { comment = "" } = list;
    return comment.startsWith(MIX) && comment.slice(MIX.length + 13) === list.name;
  }

  // Changed by hand: from now on it is not replaced any more.
  async keep(list) {
    if (this.isMix(list)) await this.client.changePlaylist(list.id, { comment: KEPT });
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
    await this.keep(list);
    await this.reload(list.id);
    return fresh.length;
  }

  async take(list, ids) {
    const fresh = await this.reload(list.id); // positions must be those on the NAS now
    const positions = fresh.songs.flatMap((song, i) => (ids.has(song.id) ? [i] : []));
    await this.client.takeFromPlaylist(list.id, positions);
    await this.keep(list);
    return this.reload(list.id);
  }

  async rename(list, name) {
    await this.keep(list);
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
  // Makes this week's playlists unless another device did; again: replaces them.
  async mix(week, choose, again = false) {
    const done = () => this.mixes.some((list) => list.comment.startsWith(MIX + week));
    if (!again && done()) return false;
    const { client } = this;
    const lists = await choose();
    if (!lists.length || client !== this.client) return false;
    await this.refresh();
    if (client !== this.client || (!again && done())) return false;
    const old = this.mixes;
    for (const [i, { name, songs }] of lists.entries()) {
      const id = await client.createPlaylist(name, songs.map((song) => song.id), old[i]?.id);
      // Replacing the songs keeps the old name.
      await client.changePlaylist(id, { name, comment: `${MIX}${week} ${i} ${name}` });
    }
    for (const list of old.slice(lists.length)) await client.deletePlaylist(list.id);
    await this.refresh();
    return true;
  }

  async unmix() {
    for (const list of this.mixes) await this.client.deletePlaylist(list.id);
    await this.refresh();
  }
}
