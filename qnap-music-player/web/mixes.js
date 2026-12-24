// “为你整理”: playlists made from the favourites and the songs heard often, new every
// week. The rules make them; with an AI service it sorts the same songs by mood.
// They are kept on the NAS, so every device shows the same ones.

import { DECADES_FROM, allowed } from "./recommend.js";

export const LOVED = "我爱听的";
const FEW = 20; // below that there is nothing to sort
const MOST = 300; // songs looked at
const PER_LIST = 40;
const ENOUGH = 10; // for a playlist of its own

// The Monday of a date, as text.
export function weekOf(date = new Date()) {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7));
  return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
}

// Favourites and songs heard often, the dearest first.
export function loved(taste) {
  return taste.songs
    .filter((song) => allowed(song) && (song.starred || song.plays >= 3) && taste.liking(song) > 0)
    .map((song) => [taste.liking(song), song])
    .sort((a, b) => b[0] - a[0])
    .slice(0, MOST)
    .map(([, song]) => song);
}

// By what most of them have in common; each song is in one playlist only.
export function themes(songs, most = 5) {
  const lists = [];
  let left = songs;
  const kinds = [
    (song) => song.scenes || [],
    (song) => song.genres,
    (song) => song.artists.slice(0, 1),
    (song) => [song.language],
    (song) => (song.year >= DECADES_FROM ? [`${Math.floor(song.year / 10) * 10} 年代`] : [])
  ];
  while (lists.length < most) {
    const groups = new Map();
    for (const [i, kind] of kinds.entries()) {
      for (const song of left) {
        for (const name of kind(song)) {
          if (!name || name === "未分类") continue;
          const key = `${i}|${name}`;
          if (groups.has(key)) groups.get(key).songs.push(song);
          else groups.set(key, { name, songs: [song] });
        }
      }
    }
    // What nearly all songs share says nothing.
    const best = [...groups.values()]
      .filter((one) => one.songs.length >= ENOUGH && one.songs.length <= songs.length * 0.7)
      .sort((a, b) => Math.min(b.songs.length, PER_LIST) - Math.min(a.songs.length, PER_LIST))[0];
    if (!best) break;
    const taken = best.songs.slice(0, PER_LIST);
    lists.push({ name: `爱听 · ${best.name}`, songs: taken });
    const used = new Set(taken);
    left = left.filter((song) => !used.has(song));
  }
  return lists;
}

// choose(songs) asks the AI service; [] without one.
export async function makeMixes(taste, choose) {
  const songs = loved(taste);
  if (songs.length < FEW) return [];
  const smart = (await choose(songs)).filter((list) => list.name && list.songs.length >= 5);
  const names = new Set([LOVED]);
  const lists = (smart.length >= 2 ? smart : themes(songs)).filter((list) => !names.has(list.name) && names.add(list.name));
  return [{ name: LOVED, songs: songs.slice(0, 60) }, ...lists.slice(0, 7)];
}
