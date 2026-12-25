// Subsonic API client.

export class SubsonicError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SubsonicError";
    this.code = code;
  }
}

function encodeUtf8(value) {
  return new TextEncoder().encode(value);
}

// Written out, because Math.sin may be a little off on some devices.
const CONSTANTS = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391
];

export function md5(value) {
  const input = typeof value === "string" ? encodeUtf8(value) : value;
  const bitLength = input.length * 8;
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64;
  const bytes = new Uint8Array(paddedLength);
  bytes.set(input);
  bytes[input.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 0x100000000), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const shifts = [
    7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21
  ];

  for (let offset = 0; offset < bytes.length; offset += 64) {
    const words = Array.from({ length: 16 }, (_, index) =>
      view.getUint32(offset + index * 4, true)
    );
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let index = 0; index < 64; index += 1) {
      let f;
      let g;
      if (index < 16) {
        f = (b & c) | (~b & d);
        g = index;
      } else if (index < 32) {
        f = (d & b) | (~d & c);
        g = (5 * index + 1) % 16;
      } else if (index < 48) {
        f = b ^ c ^ d;
        g = (3 * index + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * index) % 16;
      }

      const sum = (a + f + CONSTANTS[index] + words[g]) >>> 0;
      const rotation = shifts[(index >> 4) * 4 + (index % 4)];
      const next = (b + ((sum << rotation) | (sum >>> (32 - rotation)))) >>> 0;
      a = d;
      d = c;
      c = b;
      b = next;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  return [a0, b0, c0, d0]
    .flatMap((word) => [
      word & 0xff,
      (word >>> 8) & 0xff,
      (word >>> 16) & 0xff,
      (word >>> 24) & 0xff
    ])
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomSalt(length = 12) {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const values = crypto.getRandomValues(new Uint8Array(length));
  return [...values].map((value) => alphabet[value % alphabet.length]).join("");
}

export class SubsonicClient {
  // Either a password (fresh salt per request) or a saved token+salt pair.
  constructor({ baseUrl, username, password, token, salt }) {
    this.baseUrl = new URL(baseUrl || window.location.origin);
    this.username = username;
    this.password = password;
    this.token = token;
    this.salt = salt;
  }

  // A token+salt that stays valid until the password changes; the password
  // itself is never stored.
  persistentToken() {
    if (this.token) return { token: this.token, salt: this.salt };
    const salt = randomSalt(16);
    return { token: md5(`${this.password}${salt}`), salt };
  }

  authParams() {
    const salt = this.token ? this.salt : randomSalt();
    return {
      u: this.username,
      t: this.token || md5(`${this.password}${salt}`),
      s: salt,
      v: "1.16.1",
      c: "QnapMusicWeb",
      f: "json"
    };
  }

  endpoint(method, params = {}) {
    const url = new URL(this.baseUrl);
    const root = url.pathname.replace(/\/rest\/?$/i, "").replace(/\/+$/, "");
    url.pathname = `${root}/rest/${method}.view`;
    url.search = "";
    for (const [key, value] of Object.entries({
      ...this.authParams(),
      ...params
    })) {
      // Arrays become repeated parameters (star?id=1&id=2).
      for (const item of [value].flat()) {
        if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
      }
    }
    return url;
  }

  async request(method, params = {}, inBody = false, more = {}) {
    const address = this.endpoint(method, params);
    const body = inBody ? new URLSearchParams(address.search) : undefined;
    if (inBody) address.search = "";
    const response = await fetch(address, {
      ...(inBody && { method: "POST", body }),
      ...more,
      credentials: "omit",
      headers: { Accept: "application/json" }
    });

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      if (!response.ok) {
        throw new SubsonicError(`服务器返回 HTTP ${response.status}`, response.status);
      }
      throw new SubsonicError("服务器未返回有效的 Subsonic JSON 响应");
    }

    const answer = payload["subsonic-response"];
    if (!answer) {
      if (!response.ok) {
        throw new SubsonicError(`服务器返回 HTTP ${response.status}`, response.status);
      }
      throw new SubsonicError("响应不是 Subsonic 格式");
    }
    if (answer.status === "failed") {
      throw new SubsonicError(
        answer.error?.message || "Subsonic 请求失败",
        answer.error?.code
      );
    }
    if (!response.ok) {
      throw new SubsonicError(`服务器返回 HTTP ${response.status}`, response.status);
    }
    return answer;
  }

  async ping() {
    return this.request("ping");
  }

  // An empty query returns every song, page by page.
  async songPage(offset, size, folder) {
    const result = await this.request("search3", {
      query: "",
      songCount: size,
      songOffset: offset,
      albumCount: 0,
      artistCount: 0,
      musicFolderId: folder
    });
    return result.searchResult3?.song || [];
  }

  // Songs that changed since the marks of last time, or null when the server is
  // too old for that. { marks, groups, songs, left, token }, see server/changes.go.
  async changedSongs(folder, marks, token) {
    try {
      return (await this.request("qnapSongs", { musicFolderId: folder, marks, token }, true)).qnapSongs || null;
    } catch (error) {
      if (error instanceof SubsonicError) return null;
      throw error;
    }
  }

  // LUFS by id, of those that can be measured. The first time takes a few seconds.
  async loudness(ids) {
    return (await this.request("qnapLoudness", { ids: ids.join(",") })).qnapLoudness?.levels || {};
  }

  // A song that had to be skipped; the NAS looks at the file, see server/failed.go.
  tellFailed(id, said, device) {
    return this.request("qnapFailed", { id, said, device }, true);
  }

  // What was played and skipped, see history in web/recommend.js; null from an older NAS.
  async heard(params) {
    try {
      return (await this.request("qnapHeard", params, true)).qnapHeard || null;
    } catch (error) {
      if (error instanceof SubsonicError) return null;
      throw error;
    }
  }

  // Playing on a television or loudspeaker, see web/cast.js.
  async cast(order, params = {}) {
    return (await this.request("qnapCast", { do: order, ...params }, true)).qnapCast;
  }

  // See web/place.js. Has to arrive even when the page is being closed.
  tellPlace(place) {
    return this.request("qnapPlace", place, true, { keepalive: true });
  }

  async otherPlace(device) {
    return (await this.request("qnapPlace", { device }, true)).qnapPlace?.other || null;
  }

  async starredSongIds() {
    const result = await this.request("getStarred2");
    return new Set((result.starred2?.song || []).map((song) => song.id));
  }

  // Batches keep the request URL short.
  async setStarred(ids, starred) {
    for (let start = 0; start < ids.length; start += 100) {
      await this.request(starred ? "star" : "unstar", { id: ids.slice(start, start + 100) });
    }
  }

  // One star means "do not suggest this"; 0 takes it back.
  setRating(id, rating) {
    return this.request("setRating", { id, rating });
  }

  async folders() {
    return (await this.request("getMusicFolders")).musicFolders?.musicFolder || [];
  }

  // Only our own server knows this; a plain Navidrome does not.
  // { admin, tracks, hidden: [song id], tidy }
  async serverStatus() {
    try {
      return (await this.request("qnapStatus")).qnapStatus || null;
    } catch (error) {
      if (error instanceof SubsonicError) return null;
      throw error;
    }
  }

  // Songs whose files were renamed on the NAS: { id from before: id now }.
  async movedSongs(ids) {
    try {
      return (await this.request("qnapMoved", { id: ids })).qnapMoved?.songs || {};
    } catch (error) {
      if (error instanceof SubsonicError) return {};
      throw error;
    }
  }

  // [{ synced, offset, line: [{ start, value }] }], from the file or the internet.
  async lyrics(id) {
    return (await this.request("getLyricsBySongId", { id })).lyricsList?.structuredLyrics || [];
  }

  // The newest app the NAS can give: { version, sum }.
  async app(kind) {
    return (await this.request("qnapApp", { kind })).qnapApp || {};
  }
  appUrl(kind) {
    return this.endpoint("qnapApp", { kind, get: 1 }).toString();
  }

  // What a sentence means, from the AI service set up on the NAS.
  async wish(text) {
    return (await this.request("qnapWish", { text })).qnapWish;
  }

  // Lets the AI service choose from the songs the rules propose: [{ name, detail, ids }].
  // Whether playlists are made for this account every week.
  mix(on) {
    return this.request("qnapMix", { on });
  }

  async pick(params) {
    return (await this.request("qnapPick", params, true)).qnapPick.lists;
  }

  // Changes the information shown for songs; the files stay as they are.
  async editSongs(ids, values) {
    const SIZE = 150; // keeps the address short enough
    for (let i = 0; i < ids.length; i += SIZE) {
      await this.request("qnapEdit", { id: ids.slice(i, i + SIZE), more: i + SIZE < ids.length, ...values });
    }
  }

  // The settings of our own server: do is "" to look, or what to change. Sent in
  // the body because it can hold a password.
  async admin(order = "", params = {}) {
    return (await this.request("qnapAdmin", { do: order, ...params }, true)).qnapAdmin;
  }

  // --- playlists

  async playlists() {
    return (await this.request("getPlaylists")).playlists?.playlist || [];
  }

  async playlist(id) {
    return (await this.request("getPlaylist", { id })).playlist;
  }

  // Creates a playlist, or replaces the songs of an existing one; returns its id.
  async createPlaylist(name, ids, playlistId) {
    const first = ids.slice(0, 100);
    const target = playlistId ? { playlistId } : { name };
    const { playlist } = await this.request("createPlaylist", { ...target, songId: first });
    const id = playlist?.id || playlistId;
    await this.addToPlaylist(id, ids.slice(100));
    return id;
  }

  async addToPlaylist(playlistId, ids) {
    for (let start = 0; start < ids.length; start += 100) {
      await this.request("updatePlaylist", { playlistId, songIdToAdd: ids.slice(start, start + 100) });
    }
  }

  // From the end, so earlier positions stay valid between requests.
  async takeFromPlaylist(playlistId, positions) {
    const left = [...positions].sort((a, b) => b - a);
    for (let start = 0; start < left.length; start += 100) {
      await this.request("updatePlaylist", { playlistId, songIndexToRemove: left.slice(start, start + 100) });
    }
  }

  changePlaylist(playlistId, change) {
    return this.request("updatePlaylist", { playlistId, ...change });
  }

  deletePlaylist(id) {
    return this.request("deletePlaylist", { id });
  }

  scrobble(id, submission) {
    return this.request("scrobble", { id, submission, time: Date.now() });
  }

  async scanStatus() {
    return (await this.request("getScanStatus")).scanStatus || {};
  }

  startScan() {
    return this.request("startScan");
  }

  streamUrl(songId, { format, maxBitRate, timeOffset, whole, stereo } = {}) {
    return this.endpoint("stream", {
      id: songId,
      format,
      maxBitRate,
      timeOffset: timeOffset || undefined,
      stereo: stereo ? 1 : undefined,
      whole: whole && format === "lossless" ? 1 : undefined
    }).toString();
  }

  // none: 404 for a song without a cover instead of some picture.
  coverUrl(coverId, size = 600, none = false) {
    if (!coverId) return "";
    return this.endpoint("getCoverArt", { id: coverId, size, none: none ? 1 : undefined }).toString();
  }
}
