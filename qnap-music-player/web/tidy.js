// Clean names and categories for the songs on this device, by the same rules as
// the server (server/names.go and tidy.go). server/device_test.go gives both the
// same songs and compares the answers, so a rule is changed in both places.

import { SIMPLE, SINGERS } from "./artists.js";
import { repair } from "./text.js";

export const STYLES = ["流行", "民谣", "摇滚", "电子舞曲", "说唱", "爵士蓝调", "古典轻音乐", "民歌草原", "戏曲", "国风", "影视", "儿歌"];
export const LANGUAGES = ["华语", "粤语", "闽南语", "英语", "日语", "韩语", "纯音乐", "其他"];
export const KINDS = ["歌曲", "串烧", "伴奏"];
const SCENES = ["开车", "运动", "安静", "睡前", "聚会", "怀旧"];

// Written without \p{…}, which the browsers of e-readers do not know.
const HAN = /[\u2e80-\u2fd5\u3005\u3007\u3021-\u3029\u3038-\u303b\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[\ud840-\ud87f][\udc00-\udfff]/;
const KANA = /[\u3041-\u3096\u309d-\u309f\u30a1-\u30fa\u30fd-\u30ff\u31f0-\u31ff\uff66-\uff6f\uff71-\uff9d]/;
const HANGUL = /[\u1100-\u11ff\u3131-\u318e\uac00-\ud7a3]/;
const LATIN = /[a-z\u00aa\u00ba\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u02b8\u1e00-\u1eff\uff21-\uff3a\uff41-\uff5a]/i;
const DIGIT = /[0-9\uff10-\uff19]/;
const hasHan = (text) => HAN.test(text);
const isLetter = (char) => char.toLowerCase() !== char.toUpperCase() || LATIN.test(char) || HAN.test(char) || KANA.test(char) || HANGUL.test(char) || /[\u30fc\uff70\u3005\u3006]/.test(char);
const firstLetter = (text) => [...text].findIndex(isLetter);

function trim(text, signs) {
  let from = 0;
  let to = text.length;
  while (from < to && signs.includes(text[from])) from += 1;
  while (to > from && signs.includes(text[to - 1])) to -= 1;
  return text.slice(from, to);
}

// --- readable names

const advert = /www\.|https?:|\.(com|net|cn|cc|org)\b|q\s*q\s*群?\s*[:：]?\s*\d{5,}|客服|微信|公众号|\d{8,}/i;
const adParts = /[[【(（《<]?\s*(https?:\/\/)?(www\.)?[a-z0-9-]+\.(com|net|cn|cc|org)(\.cn)?(\/\S*)?\s*[\]】)）》>]?|[_\-\s]*(客服|微信|公众号)\s*(vx|[vV])?[_:：\s]*[a-zA-Z0-9_]*|[[【(（]?\s*(qq|QQ)\s*群?\s*[:：]?\s*\d{5,}\s*[\]】)）]?/gi;
const unknown = /^[^0-9A-Za-z_]*(unknown( artist| album)?|未知(歌手|艺术家|艺人|专辑)?|佚名|various( artists)?|va|群星|华语群星|未知)[^0-9A-Za-z_]*$/i;
const number = /^\s*[([【]?\d{1,4}\s*[)\]】]?\s*[.、．_\-—\s)]\s*/;
const copied = /(_\d{1,2}|\s*\(\d{1,2}\)|\s*- ?副本)$/;
const quality = /[[【(（]\s*(flac|ape|wav|dsd\d*|hi-?res|sq|hq|无损(音乐|音质|版)?|[超]?高音质|高品质|高清(版|mv)?|超清|母带(版)?|官方(版|mv|完整版)?|完整版|原版|动态歌词|歌词版|mv|hd|4k|official\s*(music\s*)?(video|audio|mv)?|lyrics?(\s*video)?|\d{3}\s*k(bps)?|mqms\d?)\s*[\]】)）]|[_\-\s]+(mqms\d?|\[mqms\d?\])$/gi;
const blind = /^(track|音轨|曲目|audio ?track)\s*\d+$/i;

const mend = (text) => repair((text || "").trim());

function tidyText(text) {
  text = mend(text);
  if (advert.test(text)) text = text.replace(adParts, " ");
  return trim(text.replace(/\s+/g, " "), " _-—~");
}

// Also takes off what file names carry in front and at the end.
function tidyName(text) {
  text = tidyText(text).replace(quality, "").replace(copied, "");
  const rest = text.replace(number, "");
  if (firstLetter(rest) === 0 || (rest !== text && rest.startsWith("("))) text = rest;
  return trim(text, " _-—~.");
}

// --- artists

const plain = new Map();
for (let i = 0; i < SIMPLE.length; i += 2) if (!plain.has(SIMPLE[i])) plain.set(SIMPLE[i], SIMPLE[i + 1]);
const simple = (text) => [...text].map((char) => plain.get(char) || char).join("");

// The same for different spellings of one name.
function keyOf(name) {
  let key = "";
  for (const char of simple(name)) if (char === "+" || DIGIT.test(char) || isLetter(char)) key += char.toLowerCase();
  return key;
}

const singers = new Map(); // key -> { name, language, style }
for (const line of SINGERS.split("\n")) {
  const [language, style, all] = line.split("|");
  if (!all) continue;
  for (const names of all.split(",")) {
    const spellings = names.split("=");
    for (const spelling of spellings) {
      const key = keyOf(spelling);
      if (key && !singers.has(key)) singers.set(key, { name: spellings[0], language, style });
    }
  }
}

const together = /\s*(?:[&＆、,，;；/+×]|\bfeat\.?\s|\bft\.?\s|\bvs\.?\s)\s*/i;

// Divides "费玉清&周深". Western bands may have these signs in their name.
function persons(text) {
  if (singers.has(keyOf(text)) || (!hasHan(text) && !/\bfe?a?t\.?\s/i.test(text))) return [text.trim()];
  return text.split(together).map((name) => trim(name, " ()（）")).filter(Boolean);
}

// Divides "歌名-歌手". A dash inside a Western name (A-Lin) only counts when
// there is no other.
function split(text) {
  const letters = [...text];
  const ascii = (i) => i >= 0 && i < letters.length && /[0-9A-Za-z]/.test(letters[i]);
  const dash = (i) => i < letters.length && "-－–—".includes(letters[i]);
  const cut = (sure) => {
    const parts = [];
    let start = 0;
    let depth = 0;
    for (let i = 0; i < letters.length; i += 1) {
      if ("(（[【《".includes(letters[i])) depth += 1;
      else if (")）]】》".includes(letters[i])) depth -= 1;
      else if (depth <= 0 && dash(i)) {
        const end = i;
        while (dash(i + 1)) i += 1;
        if (sure && ascii(end - 1) && ascii(i + 1)) continue;
        parts.push(letters.slice(start, end).join(""));
        start = i + 1;
      }
    }
    parts.push(letters.slice(start).join(""));
    return parts.map((part) => trim(part, " _.")).filter(Boolean);
  };
  let parts = cut(true);
  if (parts.length < 2) {
    parts = cut(false);
    if (parts.length > 2) return [text];
  }
  if (parts.length < 2 && text.split("_").length === 2) {
    const sides = text.split("_");
    if (keyOf(sides[0]) && keyOf(sides[1])) return sides.map((side) => side.trim());
  }
  return parts;
}

// --- categories

const rules = (...list) => {
  const made = [];
  for (let i = 0; i < list.length; i += 2) made.push([list[i], list[i + 1]]);
  return made;
};
const waltz = /(?:圆|小步|匈牙利|波兰|西班牙|斯拉夫)舞曲/g; // not for dancing in a club
const match = (list, text) => (text && (list.find(([words]) => words.test(text.replace(waltz, "古典"))) || ["", ""])[1]) || "";

// More particular ones first.
const genreRules = rules(
  /儿歌|儿童|童谣|\bchildren|\bkids?\b|nursery/i, "儿歌",
  /戏曲|京剧|越剧|豫剧|黄梅戏|昆曲|粤剧|评剧|秦腔|opera, chinese/i, "戏曲",
  /影视|原声(带|大碟|音乐)|^原声$|soundtrack|\bost\b|\bscore\b|\bmusicals?\b|主题曲/i, "影视",
  /国风|古风|中国风/i, "国风",
  /草原|民歌|民族|红歌|革命|军旅|^world$|world music|\bethnic|celtic|藏族|蒙古/i, "民歌草原",
  /hip.?hop|\brap\b|说唱|嘻哈|\btrap\b/i, "说唱",
  /\bjazz|\bblues\b|爵士|蓝调|\br&b|\brnb\b|\bsoul\b|\bfunk|\bbossa|\bswing\b/i, "爵士蓝调",
  /民谣|弹唱|\bfolk|\bcountry\b|\bacoustic\b|singer.?songwriter|乡村|校园/i, "民谣",
  /rock\b|\bmetal|metal\b|\bpunk|摇滚|\bgrunge|朋克|金属|britpop/i, "摇滚",
  /\bdance\b|\belectro|\btechno|\bhouse\b|\btrance\b|\bdisco\b|dubstep|\bedm\b|\bdj\b|\bremix|舞曲|电子|电音|嗨曲|迪高|的士高|慢摇|酒吧|工体/i, "电子舞曲",
  /\bclassical|古典|\bnew ?age\b|\binstrumental|轻音乐|纯音乐|钢琴|古筝|古琴|二胡|萨克斯|吉他|easy listening|\bambient|\borchestra|交响|\bpiano|\bchamber\b|\bbaroque|器乐|民乐/i, "古典轻音乐",
  /\bpop|pop\b|流行|\bballad|情歌|经典老歌|成名曲|金曲/i, "流行"
);
const titleRules = rules(
  /\bdj\b|dj版|dj[\u3400-\u4dbf\u4e00-\u9fff]|remix|舞曲|慢摇|电音/i, "电子舞曲",
  /(电视剧|电影|影视|动画|动漫).{0,14}(曲|歌)|\bost\b|原声(带|大碟)/i, "影视"
);
const folderRules = [[/车载|汽车/, ""], ...genreRules];
const alone = /[无非含]伴奏/g; // "无伴奏大提琴组曲" is the music itself
const backRule = /伴奏|karaoke|\binstrumental\b.*(version|ver)|卡拉ok版/i;
const backFolder = /^伴奏|伴奏(带|曲|集|版|音乐)?$/; // a folder "卡拉OK金曲" is full of songs
const mixRule = /串烧|连续(播放|舞曲|混音)|慢摇|medley|megamix|non-?stop|\bdj|dj版/i;
const playRule = /钢琴|古筝|古琴|二胡|萨克斯|笛子|竹笛|长笛|葫芦丝|纯音乐|轻音乐|交响|协奏|奏鸣|伴奏|instrumental/i;
const yueRule = /粤语|粤曲|广东歌|cantonese|cantopop|[嘅唔佢咗啲嘢喺冇哋嚟]/;
const minRule = /闽南|台语|taiwanese/i;
const extras = /[(（[【].*?[)）\]】]/g;

const styleScenes = {
  电子舞曲: ["开车", "运动", "聚会"], 摇滚: ["开车", "运动"], 说唱: ["运动", "聚会"], 古典轻音乐: ["安静", "睡前"],
  爵士蓝调: ["安静"], 民谣: ["安静"], 民歌草原: ["开车"]
};
function scenesOf(fact, path) {
  if (fact.kind) return [];
  const yes = new Set(styleScenes[fact.style]);
  const around = repair(path) + fact.album;
  if (/车载|汽车|自驾/.test(around)) yes.add("开车");
  if (/晚安|摇篮|催眠|睡眠|助眠|lullaby/i.test(fact.title + around)) yes.add("睡前");
  if ((fact.year > 0 && fact.year < 2000) || /怀旧|老歌|经典老|怀念/.test(around)) yes.add("怀旧");
  return SCENES.filter((one) => yes.has(one));
}

function languageOf(fact, star, around) {
  const names = fact.artists.join(" ");
  const text = fact.title.replace(extras, "").trim() || fact.title;
  if (star?.language === "纯音乐" || (!star && (playRule.test(fact.title) || fact.style === "古典轻音乐"))) return "纯音乐";
  if (HANGUL.test(text + names)) return "韩语";
  if (KANA.test(text + names)) return "日语";
  if (yueRule.test(`${fact.title} ${around}`.toLowerCase())) return "粤语";
  if (minRule.test(`${fact.title} ${around}`)) return "闽南语";
  if (star) return star.language;
  if (hasHan(text) || hasHan(names)) return "华语";
  return LATIN.test(text) ? "英语" : "其他";
}

function classify({ song, fact }, habit) {
  const folder = song.path.slice(0, Math.max(0, song.path.lastIndexOf("/")));
  const around = `${folder} ${fact.album} ${repair(song.genre)}`;
  const star = fact.artists.map((name) => singers.get(keyOf(name))).find(Boolean);
  const minutes = song.duration / 60;
  // The nearest folder says most; a folder named after its use says nothing.
  let place = match(folderRules, fact.album);
  const parts = folder.split("/").reverse();
  for (const part of parts) place = place || match(folderRules, repair(part));
  const long = fact.style || star?.style || place; // symphonies and operas take their time
  if (backRule.test(fact.title.replace(alone, "")) || [fact.album, repair(parts[0])].some((name) => backFolder.test(name.replace(alone, "")))) fact.kind = "伴奏";
  else if ((minutes >= 20 && long !== "古典轻音乐" && long !== "戏曲") || (minutes >= 10 && mixRule.test(`${fact.title} ${around}`))) {
    fact.kind = "串烧";
  }
  fact.style = fact.style || match(titleRules, fact.title);
  if (!fact.style && fact.artists.length) {
    const styles = [...(habit.get(fact.artists[0]) || [])].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const total = styles.reduce((sum, [, count]) => sum + count, 0);
    if (total >= 3 && styles[0][1] >= 0.6 * total) fact.style = styles[0][0];
  }
  fact.style = fact.style || star?.style || place;
  fact.language = languageOf(fact, star, around);
}

const LOSSLESS = " flac ape wav wv tta tak alac aiff aif dsf dff ";
const isLossless = (song) => {
  const suffix = song.suffix.toLowerCase();
  return Boolean(suffix && LOSSLESS.includes(` ${suffix} `)) || (suffix === "m4a" && song.bitRate >= 500);
};

const VIDEO = " mp4 mkv mov avi webm mpg mpeg wmv flv "; // what it takes in bits is mostly the picture
const isVideo = (song) => VIDEO.includes(` ${song.suffix.toLowerCase()} `);

const sameSong = (title, artists, kind) =>
  `${simple(title).replace(/\s+/g, "").toLowerCase()}|${keyOf([...artists].sort().join(""))}|${kind}`;

// Keeps the best lossless and the best compressed copy of each song. The first
// of equal ones stays. Works on { title, artists, kind, duration, suffix,
// bitRate, id, told (how many tags it has) } and sets double and twin; nothing happens to the files.
export function markCopies(songs) {
  const groups = new Map();
  for (const song of songs) {
    if (!song.artists.length || song.duration < 30 || !keyOf(song.title)) continue;
    const key = sameSong(song.title, song.artists, song.kind);
    if (groups.has(key)) groups.get(key).push(song);
    else groups.set(key, [song]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => isLossless(b) - isLossless(a) || isVideo(a) - isVideo(b) || b.bitRate - a.bitRate || (b.told || 0) - (a.told || 0) || (a.id < b.id ? -1 : 1));
    group.forEach((song, i) => {
      for (const better of group.slice(0, i)) {
        if (better.double || Math.abs(better.duration - song.duration) > 3) continue;
        if (isLossless(better) === isLossless(song)) {
          song.double = true;
          song.twin = false;
          break;
        }
        song.twin = true; // the compressed version of a lossless one
      }
    });
  }
}

// --- everything together

const ARTIST_MARK = "artist:"; // in the edits: for all songs of an artist
export const artistKey = (name) => ARTIST_MARK + keyOf(name);

// Takes off the parts of the tags that are not names, and notes the parts of the
// file name if the artist is missing.
function begin(song) {
  const file = song.path.slice(song.path.lastIndexOf("/") + 1).replace(/\.[^.]*$/, "");
  const stem = tidyName(file);
  const d = { song, dir: `${song.root}/${song.path.slice(0, Math.max(0, song.path.lastIndexOf("/")))}`, parts: [], good: false };
  let title = tidyText(song.title);
  if (song.title === file || !title || blind.test(title)) title = stem;
  else if (hasHan(title)) title = tidyName(title);
  title = title || (song.title || "").trim();
  const artist = tidyText(song.artist);
  const album = tidyText(song.album);
  d.fact = {
    title, artists: [], album: unknown.test(album) ? "" : album, style: tidyText(song.genre), language: "", kind: "",
    year: song.year > 1900 && song.year <= new Date().getFullYear() + 1 ? song.year : 0
  };
  if (artist && !unknown.test(artist) && firstLetter(artist) >= 0) {
    d.good = true;
    d.fact.artists = persons(artist);
    // "周杰伦 - 晴天" with the artist also in its own tag.
    const parts = split(title);
    if (parts.length === 2) {
      parts.forEach((part, at) => {
        const key = keyOf(part);
        if (key && key === keyOf(artist)) d.fact.title = parts[1 - at];
      });
    }
    return d;
  }
  d.parts = split(title);
  if (d.parts.length < 2) {
    const other = split(stem);
    if (other.length > 1) d.parts = other;
  }
  return d;
}

const pick = ([left, right], least, share) => {
  const total = left + right;
  if (total < least) return -1;
  if (left >= total * share) return 0;
  return right >= total * share ? 1 : -1;
};

// songs: { id, title, artist, album, genre, path, root, suffix, year, duration, bitRate }
// edits: id or artistKey -> { title, artist, album, style, language, kind }
// Returns id -> { title, artists, album, style, language, kind, year, scenes }.
export function tidyAll(songs, edits = {}) {
  const known = new Map(); // artists, by how many songs name them
  const spelling = new Map();
  const note = (names) => {
    for (const name of names) {
      const key = keyOf(name);
      known.set(key, (known.get(key) || 0) + 1);
      if (!spelling.has(key)) spelling.set(key, new Map());
      spelling.get(key).set(name, (spelling.get(key).get(name) || 0) + 1);
    }
  };
  const drafts = songs.map(begin);
  for (const d of drafts) if (d.good) note(d.fact.artists);
  const sure = (text) => persons(text).some((name) => singers.has(keyOf(name)) || known.get(keyOf(name)) >= 2);

  // Which side holds the artist? Names known from elsewhere show the habit of
  // each folder and of the whole library.
  const dirs = new Map();
  const all = [0, 0];
  const uses = new Map(); // part -> the other parts next to it
  const use = (a, b) => (uses.has(a) ? uses.get(a).add(b) : uses.set(a, new Set([b])));
  for (const d of drafts) {
    if (d.parts.length !== 2) continue;
    if (!dirs.has(d.dir)) dirs.set(d.dir, { side: [0, 0], names: [new Set(), new Set()], size: 0 });
    const dir = dirs.get(d.dir);
    const keys = d.parts.map(keyOf);
    use(keys[0], keys[1]);
    use(keys[1], keys[0]);
    keys.forEach((key, i) => dir.names[i].add(key));
    dir.size += 1;
    const [a, b] = d.parts.map(sure);
    if (a !== b) {
      dir.side[a ? 0 : 1] += 1;
      all[a ? 0 : 1] += 1;
    }
  }
  const decide = (d) => {
    const [a, b] = d.parts.map(sure);
    if (a !== b) return a ? 0 : 1;
    const dir = dirs.get(d.dir);
    const at = pick(dir.side, 2, 0.8);
    if (at >= 0) return at;
    if (dir.size >= 5) { // an artist comes back, a title does not
      const [l, r] = dir.names.map((names) => names.size);
      if (r <= 0.6 * l) return 1;
      if (l <= 0.6 * r) return 0;
    }
    const [l, r] = d.parts.map((part) => uses.get(keyOf(part)).size);
    if (l >= 3 && l >= 3 * r) return 0;
    if (r >= 3 && r >= 3 * l) return 1;
    return pick(all, 20, 0.85);
  };
  for (const d of drafts) {
    const { fact, parts } = d;
    let at = -1;
    if (parts.length === 2) {
      at = decide(d);
      if (at >= 0) fact.title = parts[1 - at];
    } else if (parts.length > 2) { // artist, album and title, or a title with dashes
      const last = parts.length - 1;
      const first = sure(parts[0]);
      const end = sure(parts[last]);
      if (first && !end) {
        at = 0;
        fact.title = parts[last];
        if (parts.length === 3 && !fact.album) fact.album = parts[1];
      } else if (end && !first) {
        at = last;
        fact.title = parts.slice(0, last).join(" - ");
      }
    } else if (parts.length === 1 && hasHan(parts[0])) { // "周杰伦 晴天"
      const words = parts[0].split(/\s+/).filter(Boolean);
      if (words.length >= 2) {
        const first = sure(words[0]);
        const end = sure(words[words.length - 1]);
        if (first && !end) [fact.title, fact.artists] = [words.slice(1).join(" "), persons(words[0])];
        else if (end && !first) [fact.title, fact.artists] = [words.slice(0, -1).join(" "), persons(words[words.length - 1])];
      }
    }
    if (at >= 0 && [...parts[at]].length <= 40) fact.artists = persons(parts[at]);
    if (fact.artists.length && !d.good) note(fact.artists);
  }

  const best = new Map(); // one spelling for each artist
  for (const [key, names] of spelling) {
    const usual = [...names].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
    best.set(key, singers.get(key)?.name || usual);
  }
  const habit = new Map(); // artist -> styles in their genre tags
  for (const { fact } of drafts) {
    fact.artists = [...new Set(fact.artists.map((name) => best.get(keyOf(name)) || name))];
    fact.style = match(genreRules, fact.style);
    if (!fact.style) continue;
    for (const name of fact.artists) {
      if (!habit.has(name)) habit.set(name, new Map());
      habit.get(name).set(fact.style, (habit.get(name).get(fact.style) || 0) + 1);
    }
  }

  const found = new Map();
  for (const d of drafts) {
    const { fact, song } = d;
    const change = edits[song.id] || {};
    fact.title = change.title || fact.title;
    fact.album = change.album || fact.album;
    if (change.artist) fact.artists = persons(change.artist);
    classify(d, habit);
    const whole = (fact.artists.length && edits[artistKey(fact.artists[0])]) || {};
    fact.style = change.style || whole.style || fact.style;
    fact.language = change.language || whole.language || fact.language;
    if (KINDS.includes(change.kind)) fact.kind = change.kind;
    if (fact.kind === "歌曲") fact.kind = "";
    fact.scenes = scenesOf(fact, song.path);
    found.set(song.id, fact);
  }
  return found;
}
