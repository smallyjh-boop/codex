// Reads names, length, cover and words out of a music file: MP3, AAC, FLAC,
// M4A, OGG, Opus and WAV. Only the needed parts are read, through
// read(start, length) -> Promise<Uint8Array>.

const latin = new TextDecoder("windows-1252"); // Chinese in old tags is repaired later, see tidy.js
const utf8 = new TextDecoder("utf-8");
const MOST = 16e6; // a tag larger than this is not read

const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const u32le = (b, i) => ((b[i + 3] << 24) | (b[i + 2] << 16) | (b[i + 1] << 8) | b[i]) >>> 0;
const u16 = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => (b[i + 1] << 8) | b[i];
const word = (b, i, n = 4) => String.fromCharCode(...b.subarray(i, i + n));
const safe = (b, i) => ((b[i] & 127) << 21) | ((b[i + 1] & 127) << 14) | ((b[i + 2] & 127) << 7) | (b[i + 3] & 127);
const first = (text) => (text || "").split("\0")[0].trim();
const yearOf = (text) => Number((/(19|20)\d\d/.exec(text || "") || [0])[0]);
const picture = (type, bytes) => ({ type: /png/i.test(type) ? "image/png" : "image/jpeg", bytes: bytes.slice() });

// The usual numbered genres; the rest of the list is hardly ever used.
const GENRES = "Blues,Classic Rock,Country,Dance,Disco,Funk,Grunge,Hip-Hop,Jazz,Metal,New Age,Oldies,Other,Pop,R&B,Rap,Reggae,Rock,Techno,Industrial,Alternative,Ska,Death Metal,Pranks,Soundtrack,Euro-Techno,Ambient,Trip-Hop,Vocal,Jazz+Funk,Fusion,Trance,Classical,Instrumental,Acid,House,Game,Sound Clip,Gospel,Noise,Alternative Rock,Bass,Soul,Punk,Space,Meditative,Instrumental Pop,Instrumental Rock,Ethnic,Gothic,Darkwave,Techno-Industrial,Electronic,Pop-Folk,Eurodance".split(",");
const genreOf = (text) => {
  const [, digits, rest] = /^\(?(\d+)\)?(.*)$/.exec(text || "") || [];
  return digits === undefined ? text || "" : rest || GENRES[digits] || "";
};

// --- ID3, in front of MP3 files

function decode(kind, bytes) {
  if (kind === 3) return utf8.decode(bytes);
  if (kind === 0) return latin.decode(bytes);
  const little = bytes[0] === 0xff && bytes[1] === 0xfe;
  const mark = little || (bytes[0] === 0xfe && bytes[1] === 0xff);
  return new TextDecoder(little ? "utf-16le" : "utf-16be").decode(mark ? bytes.subarray(2) : bytes);
}

// Where a text ends that is followed by something else.
function endOf(kind, bytes, from) {
  if (kind === 0 || kind === 3) {
    const at = bytes.indexOf(0, from);
    return at < 0 ? [bytes.length, bytes.length] : [at, at + 1];
  }
  for (let i = from; i + 1 < bytes.length; i += 2) if (!bytes[i] && !bytes[i + 1]) return [i, i + 2];
  return [bytes.length, bytes.length];
}

const joined = (bytes) => { // takes out the zeros put in after 255
  const out = new Uint8Array(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    out[n++] = bytes[i];
    if (bytes[i] === 255 && bytes[i + 1] === 0) i += 1;
  }
  return out.subarray(0, n);
};

const FRAMES = {
  TIT2: "title", TT2: "title", TPE1: "artist", TP1: "artist", TPE2: "band", TP2: "band", TALB: "album", TAL: "album", TCON: "genre", TCO: "genre",
  TYER: "year", TYE: "year", TDRC: "year", TDRL: "year", TRCK: "track", TRK: "track", TPOS: "disc", TPA: "disc"
};

function id3(bytes, info) {
  const version = bytes[3];
  let body = bytes.subarray(10, 10 + safe(bytes, 6));
  if (bytes[5] & 0x80 && version < 4) body = joined(body);
  const short = version === 2;
  let i = 0;
  if (bytes[5] & 0x40 && !short) i = version === 4 ? safe(body, 0) : u32(body, 0) + 4;
  while (i + (short ? 6 : 10) <= body.length && body[i]) {
    const name = word(body, i, short ? 3 : 4);
    const size = short ? (body[i + 3] << 16) | u16(body, i + 4) : version === 4 ? safe(body, i + 4) : u32(body, i + 4);
    const flags = short ? 0 : body[i + 9];
    i += short ? 6 : 10;
    let data = body.subarray(i, i + size);
    i += size;
    if (!size || (version === 4 && flags & 0x0c)) continue; // packed or encrypted
    if (version === 4 && flags & 1) data = data.subarray(4);
    if (version === 4 && flags & 2) data = joined(data);
    const kind = data[0];
    if (FRAMES[name]) info[FRAMES[name]] = info[FRAMES[name]] || first(decode(kind, data.subarray(1)));
    else if (name === "USLT" || name === "ULT") {
      const [, from] = endOf(kind, data, 4);
      info.lyrics = info.lyrics || decode(kind, data.subarray(from)).replace(/\0+$/, "");
    } else if ((name === "APIC" || name === "PIC") && !info.cover) {
      const [end, next] = name === "PIC" ? [4, 4] : endOf(0, data, 1);
      const [, from] = endOf(kind, data, next + 1);
      if (from < data.length) info.cover = picture(word(data, 1, end - 1), data.subarray(from));
    }
  }
}

const RATES = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
};
async function mp3(read, size, from, info) {
  const b = await read(from, 16384);
  for (let i = 0; i + 200 < b.length; i += 1) {
    if (b[i] !== 255 || (b[i + 1] & 0xe6) !== 0xe2) continue;
    const version = (b[i + 1] >> 3) & 3; // 3: MPEG 1, 2: MPEG 2, 0: MPEG 2.5
    const rate = (RATES[version === 3 ? 1 : 2][b[i + 2] >> 4] || 0) * 1000;
    const hertz = ([44100, 48000, 32000][(b[i + 2] >> 2) & 3] || 0) / { 3: 1, 2: 2, 0: 4 }[version];
    if (version === 1 || !rate || !hertz) continue;
    const samples = version === 3 ? 1152 : 576;
    const next = i + Math.floor((samples / 8) * (rate / hertz)) + ((b[i + 2] >> 1) & 1);
    if (next + 1 < b.length && (b[next] !== 255 || (b[next + 1] & 0xe6) !== 0xe2)) continue; // not a real start
    const mono = b[i + 3] >> 6 === 3;
    const at = i + 4 + (version === 3 ? (mono ? 17 : 32) : mono ? 9 : 17);
    let frames = 0;
    if (/Xing|Info/.test(word(b, at)) && b[at + 7] & 1) frames = u32(b, at + 8);
    else if (word(b, i + 36) === "VBRI") frames = u32(b, i + 50);
    info.duration = frames ? (frames * samples) / hertz : ((size - from - i) * 8) / rate;
    info.bitRate = Math.round(frames ? ((size - from) * 8) / info.duration / 1000 : rate / 1000);
    info.rate = hertz;
    return;
  }
}

async function id3v1(read, size, info) {
  if (size < 128) return;
  const b = await read(size - 128, 128);
  if (word(b, 0, 3) !== "TAG") return;
  const text = (from, n) => first(latin.decode(b.subarray(from, from + n)));
  for (const [name, value] of Object.entries({ title: text(3, 30), artist: text(33, 30), album: text(63, 30), year: text(93, 4), genre: GENRES[b[127]] })) {
    info[name] = info[name] || value;
  }
}

// --- comments of FLAC, OGG and Opus

const COMMENTS = { title: "title", artist: "artist", albumartist: "band", album: "album", genre: "genre", date: "year", year: "year", tracknumber: "track", discnumber: "disc", lyrics: "lyrics", unsyncedlyrics: "lyrics", unsyncedlyric: "lyrics" };

function flacPicture(b, info) {
  let i = 4;
  const n = u32(b, i);
  const type = word(b, i + 4, n);
  i += 4 + n;
  i += 4 + u32(b, i) + 16;
  const size = u32(b, i);
  if (!info.cover && size) info.cover = picture(type, b.subarray(i + 4, i + 4 + size));
}

function comments(b, info) {
  let i = 4 + u32le(b, 0);
  const count = u32le(b, i);
  i += 4;
  for (let n = 0; n < count && i + 4 <= b.length; n += 1) {
    const size = u32le(b, i);
    const text = utf8.decode(b.subarray(i + 4, i + 4 + size));
    i += 4 + size;
    const at = text.indexOf("=");
    const key = text.slice(0, at).toLowerCase().replace(/ /g, "");
    const name = COMMENTS[key];
    const value = text.slice(at + 1).trim();
    if (key === "metadata_block_picture") {
      try {
        flacPicture(Uint8Array.from(atob(value), (char) => char.charCodeAt(0)), info);
      } catch {
        // a damaged picture
      }
    } else if (name === "artist" && info.artist) info.artist += `;${value}`;
    else if (name) info[name] = info[name] || value;
  }
}

async function flac(read, size, from, info) {
  for (let at = from + 4, last = false; !last && at + 4 < size; ) {
    const head = await read(at, 4);
    last = head[0] >= 128;
    const kind = head[0] & 127;
    const length = (head[1] << 16) | u16(head, 2);
    if ((kind === 0 || kind === 4 || (kind === 6 && !info.cover)) && length < MOST) {
      const b = await read(at + 4, length);
      if (kind === 0) {
        info.rate = (b[10] << 12) | (b[11] << 4) | (b[12] >> 4);
        info.bits = (((b[12] & 1) << 4) | (b[13] >> 4)) + 1;
        info.duration = ((b[13] & 15) * 2 ** 32 + u32(b, 14)) / info.rate;
      } else if (kind === 4) comments(b, info);
      else flacPicture(b, info);
    }
    at += 4 + length;
  }
}

async function ogg(read, size, info) {
  // The second packet holds the comments; it can go over several pages.
  const packets = [];
  let part = [];
  for (let at = 0; packets.length < 2 && at + 27 < size && at < MOST; ) {
    const head = await read(at, 282);
    if (word(head, 0) !== "OggS") return;
    const table = head.subarray(27, 27 + head[26]);
    const length = table.reduce((sum, n) => sum + n, 0);
    const body = await read(at + 27 + head[26], length);
    let from = 0;
    let to = 0;
    for (const n of table) {
      to += n;
      if (n === 255) continue;
      part.push(body.subarray(from, to));
      packets.push(part);
      part = [];
      from = to;
    }
    part.push(body.subarray(from, to));
    at += 27 + head[26] + length;
  }
  const [start, notes] = packets.map((parts) => {
    const whole = new Uint8Array(parts.reduce((sum, one) => sum + one.length, 0));
    let at = 0;
    for (const one of parts) {
      whole.set(one, at);
      at += one.length;
    }
    return whole;
  });
  if (!notes) return;
  const opus = word(start, 0) === "Opus";
  info.codec = opus ? "opus" : word(start, 1, 4) === "FLAC" ? "flac" : "vorbis";
  if (info.codec === "flac") comments(notes.subarray(4), info);
  else comments(notes.subarray(opus ? 8 : 7), info);
  info.rate = opus ? 48000 : info.codec === "vorbis" ? u32le(start, 12) : 0;
  const tail = await read(Math.max(0, size - 65536), Math.min(size, 65536));
  for (let i = tail.length - 27; i >= 0 && info.rate; i -= 1) {
    if (tail[i] !== 79 || word(tail, i) !== "OggS") continue;
    info.duration = (u32le(tail, i + 6) + u32le(tail, i + 10) * 2 ** 32 - (opus ? u16le(start, 10) : 0)) / info.rate;
    break;
  }
}

// --- M4A

const ITEMS = { "\u00a9nam": "title", "\u00a9ART": "artist", aART: "band", "\u00a9alb": "album", "\u00a9gen": "genre", "\u00a9day": "year", "\u00a9lyr": "lyrics" };

function* boxes(b, from = 0, to = b.length) {
  for (let i = from; i + 8 <= to; ) {
    const size = u32(b, i) || to - i;
    if (size < 8) return;
    yield [word(b, i + 4), i + 8, Math.min(i + size, to)];
    i += size;
  }
}
function find(b, path, from, to) {
  for (const [name, start, end] of boxes(b, from, to)) {
    if (name !== path[0]) continue;
    const inside = name === "meta" && word(b, start + 4) !== "hdlr" ? start + 4 : start;
    return path.length === 1 ? [inside, end] : find(b, path.slice(1), inside, end);
  }
  return null;
}

async function m4a(read, size, info) {
  for (let at = 0; at + 8 < size; ) {
    const head = await read(at, 16);
    let length = u32(head, 0) || size - at;
    if (length === 1) length = u32(head, 8) * 2 ** 32 + u32(head, 12);
    if (length < 8) return;
    if (word(head, 4) !== "moov" || length > MOST * 2) {
      at += length;
      continue;
    }
    const b = await read(at + 8, length - 8);
    const time = find(b, ["mvhd"]);
    if (time) {
      const long = b[time[0]] === 1 ? 8 : 0;
      const scale = u32(b, time[0] + 12 + long);
      info.duration = (long ? u32(b, time[0] + 24) * 2 ** 32 + u32(b, time[0] + 28) : u32(b, time[0] + 16)) / scale;
    }
    for (const [name, from, to] of boxes(b)) {
      if (name !== "trak") continue;
      const list = find(b, ["mdia", "minf", "stbl", "stsd"], from, to);
      const codec = list && word(b, list[0] + 12);
      if (codec === "alac" || codec === "mp4a" || codec === "fLaC" || codec === "enca") {
        info.codec = codec;
        info.rate = u16(b, list[0] + 40) || 0;
        const alac = codec === "alac" && find(b, ["alac"], list[0] + 44, list[1]);
        if (alac) [info.bits, info.rate] = [b[alac[0] + 9], u32(b, alac[0] + 24)];
        break;
      }
    }
    const list = find(b, ["udta", "meta", "ilst"]);
    if (!list) return;
    for (const [name, from, to] of boxes(b, ...list)) {
      const data = find(b, ["data"], from, to);
      if (!data) continue;
      const value = b.subarray(data[0] + 8, data[1]);
      if (ITEMS[name]) info[ITEMS[name]] = info[ITEMS[name]] || utf8.decode(value).trim();
      else if (name === "gnre") info.genre = info.genre || GENRES[u16(value, 0) - 1] || "";
      else if (name === "trkn") info.track = String(u16(value, 2));
      else if (name === "disk") info.disc = String(u16(value, 2));
      else if (name === "covr" && !info.cover) info.cover = picture(value[0] === 0x89 ? "png" : "jpeg", value);
    }
    return;
  }
}

async function wav(read, size, info) {
  let speed = 0;
  for (let at = 12; at + 8 < size; ) {
    const head = await read(at, 8);
    const name = word(head, 0);
    const length = u32le(head, 4);
    if (name === "fmt ") {
      const b = await read(at + 8, 16);
      [info.rate, speed, info.bits] = [u32le(b, 4), u32le(b, 8), u16le(b, 14)];
    } else if (name === "data" && speed) info.duration = Math.min(length, size - at) / speed;
    else if (/^id3 $/i.test(name) && length < MOST) id3(await read(at + 8, length), info);
    else if (name === "LIST" && length < 1e6) {
      const b = await read(at + 8, length);
      if (word(b, 0) === "INFO") {
        for (let i = 4; i + 8 <= b.length; ) {
          const n = u32le(b, i + 4);
          const key = { INAM: "title", IART: "artist", IPRD: "album", IGNR: "genre", ICRD: "year" }[word(b, i)];
          // Written in the letters of the system: UTF-8 today, GBK before.
          const bytes = b.subarray(i + 8, i + 8 + n);
          const text = utf8.decode(bytes);
          if (key) info[key] = info[key] || first(text.includes("\ufffd") ? latin.decode(bytes) : text);
          i += 8 + n + (n % 2);
        }
      }
    }
    at += 8 + length + (length % 2);
  }
}

// Returns { title, artist, album, genre, year, track, disc, duration, bitRate,
// rate, bits, codec, lyrics, cover: { type, bytes } }; "" or 0 where unknown.
export async function readTags(read, size) {
  const info = {};
  let from = 0;
  let head = await read(0, 16);
  while (word(head, 0, 3) === "ID3" && head[3] < 5) {
    const length = 10 + safe(head, 6);
    if (length < MOST) id3(await read(from, length), info);
    from += length;
    if (from + 16 > size) break;
    head = await read(from, 16);
  }
  const name = word(head, 0);
  if (name === "fLaC") {
    info.codec = "flac";
    await flac(read, size, from, info);
  } else if (name === "OggS") await ogg(read, size, info);
  else if (word(head, 4) === "ftyp") await m4a(read, size, info);
  else if (name === "RIFF") {
    info.codec = "wav";
    await wav(read, size, info);
  } else if (head[0] === 255 && (head[1] & 0xf6) === 0xf0) info.codec = "aac";
  else {
    await mp3(read, size, from, info);
    info.codec = info.duration ? "mp3" : "";
    await id3v1(read, size, info);
  }
  const duration = Number.isFinite(info.duration) && info.duration > 0 ? info.duration : 0;
  return {
    title: info.title || "", artist: info.artist || info.band || "", album: info.album || "", genre: genreOf(info.genre), year: yearOf(info.year),
    track: parseInt(info.track, 10) || 0, disc: parseInt(info.disc, 10) || 0, duration,
    bitRate: info.bitRate || (duration ? Math.round((size * 8) / duration / 1000) : 0), rate: info.rate || 0, bits: info.bits || 0,
    codec: info.codec || "", lyrics: info.lyrics || "", cover: info.cover || null
  };
}
