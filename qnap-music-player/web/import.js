// Turns a list of names, copied from another music app or read from an .m3u or
// text file, into songs of this library.

import { SIMPLE } from "./artists.js";
import { lossless } from "./library.js";

const simple = new Map();
for (let i = 0; i + 1 < SIMPLE.length; i += 2) simple.set(SIMPLE[i], SIMPLE[i + 1]);

// The same for "倩女幽魂 (Live)", "倩女幽魂（live）" and "倩女幽魂Live".
export const fold = (text) =>
  [...(text || "").normalize("NFKC").toLowerCase()].map((letter) => simple.get(letter) || letter).join("").replace(/[^a-z0-9\u00c0-\u024f\u0370-\u1fff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g, "");
const bare = (text) => (text || "").normalize("NFKC").replace(/[([【《].*?[)\]】》]/g, "");

const MUSIC = /\.(mp3|flac|ape|wav|m4a|aac|ogg|opus|wma|dsf|dff|aiff?|alac)$/i;

// [{ line, parts: [text] }]: which part is the singer is found out later.
export function readLines(text) {
  const wanted = [];
  let named = false; // an #EXTINF line has said what the next file is
  for (let line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const about = /^#EXTINF:[^,]*,(.+)$/i.exec(line)?.[1].trim();
      if (!about) continue;
      named = true;
      line = about;
    } else if (MUSIC.test(line)) {
      if (named) {
        named = false;
        continue;
      }
      line = line.split(/[\\/]/).pop().replace(MUSIC, "");
    } else named = false;
    line = line.replace(/^\d{1,4}\s*[.、)）]\s*/, "");
    const parts = line.split(/\t+|\s+[-–—|/]\s+|\s*[–—|]\s*/).map((part) => part.trim()).filter(Boolean);
    if (parts.length === 1 && /[^\d\s]-[^\d\s]/.test(line)) parts.splice(0, 1, ...line.split("-").map((part) => part.trim()));
    const quoted = parts.length === 1 && /^(.*?)\s*《(.+?)》\s*(.*)$/.exec(line);
    if (quoted && (quoted[1] || quoted[3])) parts.splice(0, 1, quoted[2], quoted[1] || quoted[3]);
    if (parts.length) wanted.push({ line, parts });
  }
  return wanted;
}

export function findSongs(text, songs) {
  const byTitle = new Map();
  const add = (key, song) => key && (byTitle.has(key) ? byTitle.get(key).add(song) : byTitle.set(key, new Set([song])));
  for (const song of songs) {
    add(fold(song.title), song);
    add(fold(bare(song.title)), song);
  }
  const worth = (song) => (song.double || song.twin ? 0 : 8) + (song.starred ? 4 : 0) + (lossless(song) ? 2 : 0) + (song.plays ? 1 : 0);
  const best = (list, title) => {
    const exact = (song) => (fold(song.title) === fold(title) ? 16 : 0);
    return list.sort((a, b) => exact(b) + worth(b) - exact(a) - worth(a))[0];
  };
  const named = (title) => [...(byTitle.get(fold(title)) || byTitle.get(fold(bare(title))) || [])];
  const sings = (song, name) => {
    const wanted = name.split(/[&、,，;；/]|\bfeat\.?\b|\bft\.?\b/i).map(fold).filter(Boolean);
    const singers = [song.artist, ...song.artists].map(fold).filter(Boolean);
    return wanted.some((one) => singers.some((singer) => singer === one || (one.length > 1 && singer.includes(one)) || (singer.length > 1 && one.includes(singer))));
  };
  const found = new Set();
  const missing = [];
  for (const { line, parts } of readLines(text)) {
    const [a, b] = parts;
    let song;
    if (!b) song = best(named(a), a);
    else {
      song = best(named(a).filter((one) => sings(one, b)), a) || best(named(b).filter((one) => sings(one, a)), b);
      // "A - B" can also be a title as a whole.
      song = song || best(named(line), line);
    }
    if (song) found.add(song);
    else missing.push(line);
  }
  return { songs: [...found], missing };
}
