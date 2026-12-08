const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
  client: null,
  origin: "",
  recentAlbums: [],
  queue: [],
  queueIndex: -1,
  activePage: "home",
  currentAlbum: null,
  searchTimer: null,
  searchSeq: 0,
  transcoding: false,
  // Transcoded streams cannot be range-seeked; they restart at timeOffset.
  offset: 0
};

const refs = {
  loginView: $("#login-view"),
  appView: $("#app-view"),
  loginForm: $("#login-form"),
  loginError: $("#login-error"),
  loginSubmit: $("#login-submit"),
  serverUrl: $("#server-url"),
  username: $("#username"),
  password: $("#password"),
  serverStatus: $("#server-status"),
  connectionBadge: $("#connection-badge"),
  albumGrid: $("#album-grid"),
  albumCount: $("#album-count"),
  librarySummary: $("#library-summary"),
  searchPage: $("#search-page"),
  searchResults: $("#search-results"),
  searchInput: $("#search-input"),
  homePage: $("#home-page"),
  albumPage: $("#album-page"),
  albumDetail: $("#album-detail"),
  player: $("#player"),
  audio: $("#audio"),
  playerCover: $("#player-cover"),
  playerTitle: $("#player-title"),
  playerArtist: $("#player-artist"),
  playButton: $("#play-button"),
  previousButton: $("#previous-button"),
  nextButton: $("#next-button"),
  seek: $("#seek"),
  elapsed: $("#elapsed"),
  duration: $("#duration"),
  volume: $("#volume"),
  queuePanel: $("#queue-panel"),
  queueList: $("#queue-list"),
  toast: $("#toast")
};

class SubsonicError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SubsonicError";
    this.code = code;
  }
}

function encodeUtf8(value) {
  return new TextEncoder().encode(value);
}

function md5(value) {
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
  const constants = Array.from({ length: 64 }, (_, index) =>
    Math.floor(Math.abs(Math.sin(index + 1)) * 0x100000000) >>> 0
  );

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

      const sum = (a + f + constants[index] + words[g]) >>> 0;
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

class SubsonicClient {
  constructor({ baseUrl, username, password }) {
    this.baseUrl = new URL(baseUrl || window.location.origin);
    this.username = username;
    this.password = password;
  }

  authParams() {
    const salt = randomSalt();
    return {
      u: this.username,
      t: md5(`${this.password}${salt}`),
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
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
    return url;
  }

  async request(method, params = {}) {
    const response = await fetch(this.endpoint(method, params), {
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

    const body = payload["subsonic-response"];
    if (!body) {
      if (!response.ok) {
        throw new SubsonicError(`服务器返回 HTTP ${response.status}`, response.status);
      }
      throw new SubsonicError("响应不是 Subsonic 格式");
    }
    if (body.status === "failed") {
      throw new SubsonicError(
        body.error?.message || "Subsonic 请求失败",
        body.error?.code
      );
    }
    if (!response.ok) {
      throw new SubsonicError(`服务器返回 HTTP ${response.status}`, response.status);
    }
    return body;
  }

  async ping() {
    return this.request("ping");
  }

  async getRecentAlbums(size = 36) {
    // Subsonic "recent" means recently *played* and is empty on a fresh server.
    const result = await this.request("getAlbumList2", {
      type: "newest",
      size,
      offset: 0
    });
    return result.albumList2?.album || [];
  }

  async getAlbum(id) {
    return this.request("getAlbum", { id });
  }

  async search(query) {
    return this.request("search3", {
      query,
      songCount: 50,
      albumCount: 30,
      artistCount: 20
    });
  }

  streamUrl(songId, { format, maxBitRate, timeOffset } = {}) {
    return this.endpoint("stream", {
      id: songId,
      format,
      maxBitRate,
      timeOffset: timeOffset || undefined
    }).toString();
  }

  coverUrl(coverId, size = 600) {
    if (!coverId) return "";
    return this.endpoint("getCoverArt", { id: coverId, size }).toString();
  }
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const minutes = Math.floor(seconds / 60);
  const remainder = Math.floor(seconds % 60);
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function setLoadingAlbums() {
  refs.albumGrid.innerHTML = Array.from(
    { length: 12 },
    () => '<div class="skeleton" aria-hidden="true"></div>'
  ).join("");
  refs.albumCount.textContent = "";
  refs.librarySummary.textContent = "正在读取最近添加的音乐。";
}

function showToast(message) {
  refs.toast.textContent = message;
  refs.toast.hidden = false;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    refs.toast.hidden = true;
  }, 4200);
}

function errorMessage(error) {
  if (error instanceof TypeError) {
    return "无法连接服务器，请检查地址、网络或 HTTPS 证书。";
  }
  return error?.message || "发生未知错误";
}

function renderAlbums(albums) {
  state.recentAlbums = albums;
  refs.albumGrid.innerHTML = "";
  refs.albumCount.textContent = `${albums.length} 张专辑`;
  refs.librarySummary.textContent = albums.length
    ? "来自你自己的音乐库，没有推荐算法，也没有广告。"
    : "曲库里还没有可显示的专辑。";

  if (!albums.length) {
    refs.albumGrid.innerHTML =
      '<div class="empty-state">索引仍在构建，或曲库中没有匹配的专辑。</div>';
    return;
  }

  for (const album of albums) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "album-card";
    button.dataset.albumId = album.id;
    const cover = state.client.coverUrl(album.coverArt, 500);
    button.innerHTML = `
      <span class="album-cover">
        ${
          cover
            ? `<img src="${escapeHtml(cover)}" alt="" loading="lazy" />`
            : '<span class="album-placeholder">◉</span>'
        }
      </span>
      <span class="album-title">${escapeHtml(album.name || "未命名专辑")}</span>
      <span class="album-artist">${escapeHtml(album.artist || "未知艺术家")}</span>
    `;
    button.addEventListener("click", () => openAlbum(album.id));
    refs.albumGrid.append(button);
  }
}

async function loadHome() {
  setLoadingAlbums();
  try {
    const albums = await state.client.getRecentAlbums();
    renderAlbums(albums);
  } catch (error) {
    refs.albumGrid.innerHTML = `<div class="empty-state">${escapeHtml(
      errorMessage(error)
    )}</div>`;
    refs.librarySummary.textContent = "音乐库暂时不可用。";
    showToast(errorMessage(error));
  }
}

function showPage(page) {
  state.activePage = page;
  refs.homePage.hidden = page !== "home";
  refs.searchPage.hidden = page !== "search";
  refs.albumPage.hidden = page !== "album";

  $$(".nav-item").forEach((item) => {
    item.classList.toggle("active", item.dataset.view === page);
  });

  if (page === "search") {
    setTimeout(() => refs.searchInput.focus(), 0);
  }
  if (page === "queue") {
    openQueue();
  }
}

function renderSongRows(songs) {
  if (!songs.length) {
    return '<div class="empty-state">没有找到歌曲。</div>';
  }
  return `<div class="song-list">${songs
    .map((song, index) => {
      const active = currentSong()?.id === song.id;
      return `
        <button class="song-row ${active ? "active" : ""}" type="button"
          data-song-id="${escapeHtml(song.id)}" data-song-index="${index}">
          <span class="song-index">${String(index + 1).padStart(2, "0")}</span>
          <span class="song-title">${escapeHtml(song.title || song.name || "未知歌曲")}</span>
          <span class="song-subtitle">${escapeHtml(
            song.artist || song.album || ""
          )}</span>
          <span class="song-duration">${formatTime(song.duration || 0)}</span>
        </button>
      `;
    })
    .join("")}</div>`;
}

function bindSongRows(root, songs) {
  $$(".song-row", root).forEach((row) => {
    row.addEventListener("click", () => {
      const index = Number(row.dataset.songIndex);
      playFromQueue(songs, index);
    });
  });
}

async function openAlbum(albumId) {
  showPage("album");
  refs.albumDetail.innerHTML = '<div class="empty-state">正在载入专辑…</div>';
  window.scrollTo({ top: 0, behavior: "smooth" });

  try {
    const body = await state.client.getAlbum(albumId);
    const album = body.album;
    const songs = album.song || [];
    state.currentAlbum = album;
    const cover = state.client.coverUrl(album.coverArt, 900);

    refs.albumDetail.innerHTML = `
      <div class="album-header">
        ${
          cover
            ? `<img src="${escapeHtml(cover)}" alt="${escapeHtml(
                album.name
              )} 封面" />`
            : '<div class="album-hero-placeholder">◉</div>'
        }
        <div>
          <p class="eyebrow">ALBUM</p>
          <h1>${escapeHtml(album.name || "未命名专辑")}</h1>
          <div class="album-meta">
            <span>${escapeHtml(album.artist || "未知艺术家")}</span>
            <span>${album.songCount || songs.length || 0} 首</span>
            <span>${escapeHtml(album.year || "")}</span>
          </div>
          <button id="play-album" class="primary-button" type="button" style="max-width:180px">
            ▶ 播放整张专辑
          </button>
        </div>
      </div>
      ${renderSongRows(songs)}
    `;
    bindSongRows(refs.albumDetail, songs);
    $("#play-album").addEventListener("click", () => {
      if (songs.length) playFromQueue(songs, 0);
    });
  } catch (error) {
    refs.albumDetail.innerHTML = `<div class="empty-state">${escapeHtml(
      errorMessage(error)
    )}</div>`;
    showToast(errorMessage(error));
  }
}

function renderSearch(body) {
  const result = body.searchResult3 || {};
  const songs = result.song || [];
  const albums = result.album || [];
  const artists = result.artist || [];

  if (!songs.length && !albums.length && !artists.length) {
    refs.searchResults.innerHTML =
      '<div class="empty-state">没有匹配结果，试试更短的关键词。</div>';
    return;
  }

  refs.searchResults.innerHTML = `
    ${
      songs.length
        ? `<section class="result-section"><h2>歌曲</h2>${renderSongRows(
            songs
          )}</section>`
        : ""
    }
    ${
      albums.length
        ? `<section class="result-section"><h2>专辑</h2><div class="album-grid">${albums
            .map((album) => {
              const cover = state.client.coverUrl(album.coverArt, 400);
              return `
                <button class="album-card" type="button" data-search-album="${escapeHtml(
                  album.id
                )}">
                  <span class="album-cover">${
                    cover
                      ? `<img src="${escapeHtml(cover)}" loading="lazy" alt="" />`
                      : '<span class="album-placeholder">◉</span>'
                  }</span>
                  <span class="album-title">${escapeHtml(album.name)}</span>
                  <span class="album-artist">${escapeHtml(
                    album.artist || ""
                  )}</span>
                </button>
              `;
            })
            .join("")}</div></section>`
        : ""
    }
    ${
      artists.length
        ? `<section class="result-section"><h2>艺术家</h2><p>${artists
            .map((artist) => escapeHtml(artist.name))
            .join(" · ")}</p></section>`
        : ""
    }
  `;

  bindSongRows(refs.searchResults, songs);
  $$("[data-search-album]", refs.searchResults).forEach((button) => {
    button.addEventListener("click", () =>
      openAlbum(button.dataset.searchAlbum)
    );
  });
}

async function runSearch(query) {
  const trimmed = query.trim();
  if (!trimmed) {
    refs.searchResults.innerHTML =
      '<div class="empty-state">输入关键词搜索歌曲、专辑或艺术家。</div>';
    return;
  }

  showPage("search");
  refs.searchResults.innerHTML = '<div class="empty-state">正在搜索…</div>';
  const seq = ++state.searchSeq;
  try {
    const body = await state.client.search(trimmed);
    if (seq !== state.searchSeq) return; // a newer search superseded this one
    renderSearch(body);
  } catch (error) {
    if (seq !== state.searchSeq) return;
    refs.searchResults.innerHTML = `<div class="empty-state">${escapeHtml(
      errorMessage(error)
    )}</div>`;
  }
}

function currentSong() {
  return state.queue[state.queueIndex] || null;
}

function playFromQueue(queue, index) {
  if (!queue.length || index < 0 || index >= queue.length) return;
  state.queue = queue;
  state.queueIndex = index;
  refs.player.hidden = false;
  loadCurrentSong();
  renderQueue();
}

// Browsers cannot decode APE, DSD, WMA and (outside Safari) ALAC; let
// Navidrome transcode those instead of failing.
const TRANSCODE = { format: "mp3", maxBitRate: 320 };

function browserCanPlay(song) {
  if (!song.contentType) return true;
  return refs.audio.canPlayType(song.contentType) !== "";
}

function loadCurrentSong({ autoplay = true, forceTranscode = false } = {}) {
  const song = currentSong();
  if (!song) return;
  state.transcoding = forceTranscode || !browserCanPlay(song);
  state.offset = 0;

  const cover = state.client.coverUrl(song.coverArt || song.albumId, 300);
  refs.playerCover.src = cover || "icon.svg";
  refs.playerCover.alt = `${song.title || song.name || "歌曲"} 封面`;
  refs.playerTitle.textContent = song.title || song.name || "未知歌曲";
  refs.playerArtist.textContent = song.artist || song.album || "";
  refs.audio.src = state.client.streamUrl(
    song.id,
    state.transcoding ? TRANSCODE : {}
  );
  refs.audio.load();
  refs.duration.textContent = formatTime(song.duration || 0);

  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: song.title || song.name || "未知歌曲",
      artist: song.artist || "",
      album: song.album || "",
      artwork: cover ? [{ src: cover, sizes: "300x300" }] : []
    });
  }

  if (autoplay) {
    refs.audio.play().catch((error) => {
      // Load failures are handled by the audio "error" listener.
      if (error?.name !== "NotAllowedError") return;
      showToast("浏览器阻止了自动播放，请点击播放按钮。");
      updatePlayButton(false);
    });
  }
  renderQueue();
  updateSongHighlights();
}

function playbackPosition() {
  return state.offset + (refs.audio.currentTime || 0);
}

function trackDuration() {
  if (state.transcoding) return currentSong()?.duration || 0;
  const duration = refs.audio.duration;
  return Number.isFinite(duration) && duration > 0
    ? duration
    : currentSong()?.duration || 0;
}

function seekTo(seconds) {
  const song = currentSong();
  const duration = trackDuration();
  if (!song || !duration) return;
  const target = Math.min(Math.max(0, seconds), duration);
  if (!state.transcoding) {
    refs.audio.currentTime = target;
    return;
  }
  state.offset = Math.floor(target);
  refs.audio.src = state.client.streamUrl(song.id, {
    ...TRANSCODE,
    timeOffset: state.offset
  });
  refs.audio.play().catch(() => {});
}

function updatePlayButton(playing) {
  refs.playButton.textContent = playing ? "Ⅱ" : "▶";
  refs.playButton.setAttribute("aria-label", playing ? "暂停" : "播放");
}

function togglePlayback() {
  if (!currentSong()) return;
  if (refs.audio.paused) {
    refs.audio.play().catch((error) => showToast(errorMessage(error)));
  } else {
    refs.audio.pause();
  }
}

function moveQueue(delta) {
  if (!state.queue.length) return;
  let next = state.queueIndex + delta;
  if (next < 0) next = 0;
  if (next >= state.queue.length) {
    refs.audio.pause();
    refs.audio.currentTime = 0;
    return;
  }
  state.queueIndex = next;
  loadCurrentSong();
}

function renderQueue() {
  if (!state.queue.length) {
    refs.queueList.innerHTML =
      '<div class="empty-state">播放队列为空。</div>';
    return;
  }

  refs.queueList.innerHTML = state.queue
    .map(
      (song, index) => `
        <button class="queue-item ${
          index === state.queueIndex ? "active" : ""
        }" type="button" data-queue-index="${index}">
          <span>${index === state.queueIndex ? "▶" : index + 1}</span>
          <span>
            <strong>${escapeHtml(song.title || song.name || "未知歌曲")}</strong><br />
            <small>${escapeHtml(song.artist || song.album || "")}</small>
          </span>
          <small>${formatTime(song.duration || 0)}</small>
        </button>
      `
    )
    .join("");

  $$(".queue-item", refs.queueList).forEach((item) => {
    item.addEventListener("click", () => {
      state.queueIndex = Number(item.dataset.queueIndex);
      loadCurrentSong();
      updateSongHighlights();
    });
  });
}

function updateSongHighlights() {
  const activeId = currentSong()?.id;
  $$(".song-row").forEach((row) => {
    row.classList.toggle("active", row.dataset.songId === activeId);
  });
}

function openQueue() {
  refs.queuePanel.hidden = false;
  renderQueue();
}

function closeQueue() {
  refs.queuePanel.hidden = true;
}

function bindMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const handlers = {
    play: () => refs.audio.play().catch(() => {}),
    pause: () => refs.audio.pause(),
    previoustrack: () => moveQueue(-1),
    nexttrack: () => moveQueue(1),
    seekbackward: () => seekTo(playbackPosition() - 10),
    seekforward: () => seekTo(playbackPosition() + 10),
    seekto: (details) => seekTo(details.seekTime)
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported actions vary by browser.
    }
  }
}

async function connect(server, username, password) {
  refs.loginError.hidden = true;
  refs.loginSubmit.disabled = true;
  refs.loginSubmit.textContent = "正在连接…";

  try {
    const client = new SubsonicClient({
      baseUrl: server || window.location.origin,
      username,
      password
    });
    localStorage.setItem("qmp.server", server);
    localStorage.setItem("qmp.username", username);
    await client.ping();
    state.client = client;
    state.origin = client.baseUrl.origin;

    refs.loginView.hidden = true;
    refs.appView.hidden = false;
    refs.serverStatus.textContent = username;
    refs.connectionBadge.textContent =
      client.baseUrl.hostname === window.location.hostname ? "同源" : "远程";
    refs.password.value = "";
    bindMediaSession();
    await loadHome();
    showPage("home");
  } catch (error) {
    refs.loginError.textContent = errorMessage(error);
    refs.loginError.hidden = false;
  } finally {
    refs.loginSubmit.disabled = false;
    refs.loginSubmit.textContent = "进入音乐库";
  }
}

function logout() {
  state.client = null;
  state.queue = [];
  state.queueIndex = -1;
  refs.audio.pause();
  refs.audio.removeAttribute("src");
  refs.appView.hidden = true;
  refs.player.hidden = true;
  refs.loginView.hidden = false;
  refs.password.focus();
}

function bindUi() {
  refs.serverUrl.value =
    localStorage.getItem("qmp.server") || window.location.origin;
  refs.username.value = localStorage.getItem("qmp.username") || "";

  refs.loginForm.addEventListener("submit", (event) => {
    event.preventDefault();
    connect(refs.serverUrl.value.trim(), refs.username.value.trim(), refs.password.value);
  });

  $("#toggle-password").addEventListener("click", (event) => {
    const visible = refs.password.type === "text";
    refs.password.type = visible ? "password" : "text";
    event.currentTarget.textContent = visible ? "显示" : "隐藏";
  });

  $$(".nav-item").forEach((item) => {
    item.addEventListener("click", () => {
      const view = item.dataset.view;
      if (view === "queue") {
        openQueue();
      } else {
        showPage(view);
        if (view === "search") refs.searchInput.focus();
      }
    });
  });

  $("#search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    runSearch(refs.searchInput.value);
  });

  refs.searchInput.addEventListener("input", () => {
    clearTimeout(state.searchTimer);
    const query = refs.searchInput.value;
    if (query.trim().length >= 2) {
      state.searchTimer = setTimeout(() => runSearch(query), 350);
    }
  });

  $("#album-back").addEventListener("click", () => showPage("home"));
  $("#queue-close").addEventListener("click", closeQueue);
  $("#queue-toggle").addEventListener("click", openQueue);
  $("#logout-button").addEventListener("click", logout);
  $("#mobile-logout").addEventListener("click", logout);

  refs.playButton.addEventListener("click", togglePlayback);
  refs.previousButton.addEventListener("click", () => moveQueue(-1));
  refs.nextButton.addEventListener("click", () => moveQueue(1));

  refs.volume.addEventListener("input", () => {
    refs.audio.volume = Number(refs.volume.value);
  });
  refs.audio.volume = Number(refs.volume.value);

  // Transcoded seeks restart the stream, so wait for release ("change").
  refs.seek.addEventListener("input", () => {
    if (!state.transcoding) seekTo((Number(refs.seek.value) / 1000) * trackDuration());
  });
  refs.seek.addEventListener("change", () => {
    if (state.transcoding) seekTo((Number(refs.seek.value) / 1000) * trackDuration());
  });

  refs.audio.addEventListener("play", () => updatePlayButton(true));
  refs.audio.addEventListener("pause", () => updatePlayButton(false));
  refs.audio.addEventListener("ended", () => moveQueue(1));
  refs.audio.addEventListener("timeupdate", () => {
    const duration = trackDuration();
    const position = playbackPosition();
    refs.elapsed.textContent = formatTime(position);
    if (duration > 0) {
      refs.duration.textContent = formatTime(duration);
      refs.seek.value = String(Math.round((position / duration) * 1000));
    }
  });
  refs.audio.addEventListener("error", () => {
    if (!currentSong()) return;
    if (!state.transcoding) {
      // Original file failed: retry once through server-side transcoding.
      loadCurrentSong({ forceTranscode: true });
      return;
    }
    const song = currentSong()?.title || currentSong()?.name || "当前歌曲";
    showToast(`${song} 播放失败，请检查服务器或网络。`);
    updatePlayButton(false);
  });

  $("#shuffle-recent").addEventListener("click", async () => {
    if (!state.recentAlbums.length) return;
    const album =
      state.recentAlbums[Math.floor(Math.random() * state.recentAlbums.length)];
    try {
      const body = await state.client.getAlbum(album.id);
      const songs = body.album?.song || [];
      if (songs.length) {
        playFromQueue(songs, Math.floor(Math.random() * songs.length));
      }
    } catch (error) {
      showToast(errorMessage(error));
    }
  });
}

async function registerServiceWorker() {
  if ("serviceWorker" in navigator && window.isSecureContext) {
    try {
      await navigator.serviceWorker.register("./sw.js");
    } catch {
      // The application remains usable without offline shell caching.
    }
  }
}

bindUi();
renderQueue();
registerServiceWorker();

if (md5("a") !== "0cc175b9c0f1b6a831c399e269772661") {
  console.error("MD5 self-test failed");
}
