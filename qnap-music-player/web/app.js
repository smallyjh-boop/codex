import { SubsonicClient, SubsonicError, md5 } from "./api.js";
import { FACETS, Library, cache, downloadSongs, updateSongs, hires, lossless, qualityText } from "./library.js";
import { Player, SAFARI } from "./player.js";
import { NativePlayer, SavedOnPhone, deviceFiles, pcApp, phoneApp } from "./native.js";
import { CHOICES, Local, MixedClient, isLocal } from "./local.js";
import { createHome } from "./home.js";
import { createCenter } from "./center.js";
import { coverNames, drawMissing, drawnCover } from "./covers.js";
import { bindQueueOrder, bindSleep, bindSwipes, createSongMenu } from "./more.js";
import { createLyrics } from "./lyrics.js";
import { BANDS, PRESETS, RANGE, WebEqualizer, keepEqualizer, readEqualizer } from "./eq.js";
import { eink, wipe } from "./eink.js";
import { Playlists } from "./playlists.js";
import { history } from "./recommend.js";
import { SavedInBrowser, estimateBytes } from "./saved.js";
import { EVEN_KEY, Loudness, volumeWorks } from "./loudness.js";
import { bindCast } from "./cast.js";
import { FOLLOW_KEY, Places } from "./place.js";

const $ = (id) => document.getElementById(id);
const SESSION_KEY = "qmp.session";
const STEREO_KEY = "qmp.stereo";
const QUALITY_KEY = "qmp.quality";
const VOLUME_KEY = "qmp.volume";
const FADE_KEY = "qmp.fade";
const AUTOPLAY_KEY = "qmp.autoplay";
const VIEW_KEY = "qmp.view";
const STACK_KEY = "qmp.stack";
const ENDLESS_KEY = "qmp.endless";
const SAVE_QUALITY_KEY = "qmp.saveQuality";
const BIG_SAVE = 2e9; // bytes; more than this needs a second tap
const phone = window.matchMedia("(max-width: 860px)");

const library = new Library();
const player = phoneApp ? new NativePlayer() : new Player($("audio"));
const saved = (player.saved = phoneApp ? new SavedOnPhone() : new SavedInBrowser(player));
const playlists = new Playlists();
const places = new Places(player, { phoneApp, pcApp });
// Android plays what its decoders know; most phones know all of these.
const local = new Local(deviceFiles, (type) => Boolean(phoneApp) || $("audio").canPlayType(type) !== "");
const onDevice = { has: (id) => isLocal(id) || saved.has(id) }; // plays without the NAS
const installed = phoneApp || pcApp; // knows two NAS addresses

const emptyFilters = () => ({
  ...Object.fromEntries(FACETS.map((name) => [name, new Set()])),
  list: null, // a playlist or suggestion: { name, songs, ids, playlist }
  saved: null,
  text: ""
});

const state = {
  client: null,
  nas: [], // songs of the NAS; the library also holds those of this device
  marks: null, // what of them is known, see updateSongs
  filters: emptyFilters(),
  sort: "created",
  descending: false,
  facet: "sorts", // which side panel is open; none beside artists and albums
  letter: "",
  wall: "", // "artist" or "album": their tiles are shown instead of songs
  inside: false, // only the albums of the artist that is open
  trail: [], // where “back” leads
  many: null, // tiles chosen together
  tidy: null, // what the server says about tidying the library
  admin: false,
  view: [], // songs currently listed
  picking: false, // choosing several songs; nothing is selected otherwise
  openSort: "", // the category whose choices show under the row on a phone
  stack: localStorage.getItem(STACK_KEY) === "1", // choices of several categories narrow each other
  listPage: 0,
  pageSize: Number(localStorage.getItem("qmp.page-size")) || 100,
  selected: new Set(), // song ids; survives filter changes
  anchor: -1, // last ticked row, for shift-click ranges
  loading: false
};

// --- small helpers

const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" };
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (char) => ENTITIES[char]);

const icon = (name) => `<svg><use href="#i-${name}" /></svg>`;
const number = (value) => value.toLocaleString("zh-CN");

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

const formatSize = (bytes) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`;

function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => ($("toast").hidden = true), 3500);
}

// No answer, or the proxy in front of Navidrome (or the app) says it is down.
const unreachable = (error) => error instanceof TypeError || /HTTP 50[234]/.test(error?.message);

function errorMessage(error) {
  if (unreachable(error)) return "连不上服务器，请检查网络。";
  if (error?.code === 40) return "用户名或密码错误。";
  return error?.message || "发生未知错误";
}

// Draws only the rows on screen, so 50,000 songs scroll like 50.
class VirtualList {
  constructor(element, renderRow) {
    this.element = element;
    this.renderRow = renderRow;
    this.items = [];
    this.offset = 0; // number of the first item, when only one page is shown
    this.body = document.createElement("div");
    this.body.className = "rows";
    element.append(this.body);
    element.addEventListener("scroll", () => this.draw(), { passive: true });
    new ResizeObserver(() => this.draw(true)).observe(element);
  }

  show(items, { keepScroll = false, offset = 0 } = {}) {
    this.items = items;
    this.offset = offset;
    if (!keepScroll) this.element.scrollTop = 0;
    this.draw(true);
  }

  rowHeight() {
    return parseFloat(getComputedStyle(this.element).getPropertyValue("--row")) || 44;
  }

  draw(force = false) {
    const row = this.rowHeight();
    const first = Math.max(0, Math.floor(this.element.scrollTop / row) - 8);
    const last = Math.min(
      this.items.length,
      Math.ceil((this.element.scrollTop + this.element.clientHeight) / row) + 8
    );
    if (!force && first === this.first && last === this.last) return;
    this.first = first;
    this.last = last;
    // Redrawing replaces the focused control; put focus back where it was.
    const active = this.body.contains(document.activeElement) ? document.activeElement : null;
    const focusRow = active?.closest("[data-i]")?.dataset.i;
    const focusControl = active?.dataset.act;
    this.body.style.height = `${this.items.length * row}px`;
    let html = "";
    for (let i = first; i < last; i += 1) html += this.renderRow(this.items[i], i + this.offset, i * row);
    this.body.innerHTML = html;
    if (focusRow !== undefined && focusControl) {
      this.body
        .querySelector(`[data-i="${focusRow}"] [data-act="${focusControl}"]`)
        ?.focus({ preventScroll: true });
    }
  }

  reveal(index) {
    const row = this.rowHeight();
    this.element.scrollTop = Math.max(0, index * row - this.element.clientHeight / 2);
    this.draw(true);
  }
}

// --- song list

const picture = (art, size, title, singer, lazy = true) =>
  `<img src="${escapeHtml(state.client?.coverUrl(art, size, true) || drawnCover(title, singer, size < 128))}" ${coverNames(title, singer, escapeHtml)} alt=""${lazy ? ' loading="lazy"' : ""} />`;
const coverImage = (song) => `<span class="thumb">${picture(song.coverArt, 96, song.title, song.artist, false)}</span>`;
const savedMark = '<svg class="saved" role="img" aria-label="在本机"><use href="#i-saved" /></svg>';

const tickMark = (on, label) =>
  `<button type="button" class="tick" data-act="tick" role="checkbox" aria-checked="${on}" aria-label="${escapeHtml(label)}">${icon("check")}</button>`;

const songList = new VirtualList($("song-list"), (song, i, top) => {
  const selected = state.selected.has(song.id);
  const current = player.current?.id === song.id;
  const link = (facet, value, text) =>
    text
      ? `<button type="button" class="link" data-act="filter-${facet}" data-facet="${facet}" data-value="${escapeHtml(value)}">${escapeHtml(text)}</button>`
      : "";
  return `<div class="row song${selected ? " selected" : ""}${current ? " current" : ""}" data-i="${i}" style="top:${top}px">
    ${tickMark(selected, `选择 ${song.title}`)}
    ${coverImage(song)}<button type="button" class="title" data-act="play">${lossless(song) ? `<i class="mark">${hires(song) ? "Hi-Res" : "无损"}</i>` : ""}<b>${onDevice.has(song.id) ? savedMark : ""}${escapeHtml(song.title)}</b><small>${escapeHtml([song.artist, song.album].filter(Boolean).join(" · "))}</small></button>
    <span class="wide">${link("artist", song.artists[0] || "", song.artist)}</span>
    <span class="wide">${link("album", song.albumId, song.album)}</span>
    <span class="wide">${link("genre", song.genres[0] || "", song.genres.join("、"))}</span>
    <span class="wide number">${song.year || ""}</span>
    <span class="number">${formatTime(song.duration)}</span>
    <button type="button" class="icon star" data-act="star" aria-pressed="${song.starred}" aria-label="收藏 ${escapeHtml(song.title)}">${icon("heart")}</button>
    <button type="button" class="icon menu" data-act="menu" aria-label="${escapeHtml(song.title)}的更多操作">${icon("more")}</button>
  </div>`;
});

const queueList = new VirtualList($("queue-list"), (song, i, top) => {
  const current = i === player.index;
  return `<div class="row${current ? " current" : ""}" data-i="${i}" style="top:${top}px">
    <button type="button" class="title" data-act="jump"><b>${escapeHtml(song.title)}</b><small>${escapeHtml(song.artist)}</small></button>
    <span class="number">${formatTime(song.duration)}</span>
    <button type="button" class="icon grip" data-act="drag" aria-label="调整 ${escapeHtml(song.title)} 的位置">${icon("grip")}</button>
    <button type="button" class="icon" data-act="remove" aria-label="从队列移除 ${escapeHtml(song.title)}">${icon("close")}</button>
  </div>`;
});

// Recomputes the list after any change to filters, sorting or the library.
function refreshView({ keepScroll = false } = {}) {
  state.view = library.view(state.filters, state.sort, state.descending);
  state.anchor = -1;
  const last = Math.max(0, Math.ceil(state.view.length / state.pageSize) - 1);
  state.listPage = keepScroll ? Math.min(state.listPage, last) : 0;
  showListPage(state.listPage, { keepScroll });
  $("song-list").classList.toggle("empty", !state.view.length && !state.loading);
  renderToolbar();
  renderFacets();
  renderFilters();
  renderOpened();
  renderWall({ keepScroll });
}

function showListPage(page, { keepScroll = false } = {}) {
  state.listPage = page;
  const offset = page * state.pageSize;
  songList.show(state.view.slice(offset, offset + state.pageSize), { keepScroll, offset });
  const pages = Math.ceil(state.view.length / state.pageSize);
  $("pager").hidden = state.view.length <= 50; // the smallest page
  $("page-back").disabled = page === 0;
  $("page-on").disabled = page >= pages - 1;
  $("page-size").value = String(state.pageSize);
  const near = [0, page - 1, page, page + 1, pages - 1].filter((n) => n >= 0 && n < pages);
  $("page-numbers").innerHTML = [...new Set(near)]
    .map((n, i, all) => {
      const gap = i && n - all[i - 1] > 1 ? "<i>…</i>" : "";
      return `${gap}<button type="button" data-page="${n}" aria-label="第 ${n + 1} 页"${n === page ? ' aria-current="page"' : ""}>${n + 1}</button>`;
    })
    .join("");
}

// What the big buttons act on: the ticked songs, or everything listed.
function targetSongs() {
  if (!state.selected.size) return state.view;
  const listed = state.view.filter((song) => state.selected.has(song.id));
  if (listed.length === state.selected.size) return listed;
  // Songs ticked under another filter follow in library order.
  const shown = new Set(listed);
  return listed.concat(
    library.order(state.sort).filter((song) => state.selected.has(song.id) && !shown.has(song))
  );
}

function renderToolbar() {
  const total = state.view.length;
  const picked = state.selected.size;
  document.querySelector(".songs").classList.toggle("picking", state.picking);
  $("select-mode").setAttribute("aria-pressed", String(state.picking));
  $("select-mode").textContent = state.picking ? "取消" : "多选";
  let listed = 0;
  if (picked) for (const song of state.view) if (state.selected.has(song.id)) listed += 1;
  $("select-all").checked = total > 0 && listed === total;
  $("select-all").indeterminate = listed > 0 && listed < total;
  $("select-all").disabled = !total;
  if (!state.loading) {
    $("count").textContent = picked ? `已选 ${number(picked)} / ${number(total)} 首` : `${number(total)} 首`;
  }
  $("count").classList.toggle("said", phone.matches && !state.picking && !state.loading && total > 0);
  $("play-list").querySelector("span").textContent = picked ? "播放所选" : phone.matches && total ? `播放 ${number(total)} 首` : "播放全部";
  $("shuffle-list").hidden = picked > 0; // then under “更多”
  $("play-list").disabled = $("shuffle-list").disabled = !total && !picked;
  document.querySelectorAll("[data-selection]").forEach((button) => (button.hidden = !picked));
  if (!picked) $("more-actions").open = false;
  const { list } = state.filters;
  $("take-from-list").hidden = !picked || !list?.playlist || list.playlist.readonly;
  $("save-as-list").hidden = !list || Boolean(list.playlist) || picked > 0;
  $("sort").querySelector('[value="list"]').hidden = !list;
  const mine = picked > 0 && [...state.selected].every(isLocal);
  $("edit-selection").hidden = !picked || !(mine || (state.admin && state.tidy));
  $("save-on-watch").hidden = !picked || !phoneApp || mine;
  $("save-selection").textContent = mine ? "从本机列表移除" : selectionSaved() ? "删除缓存" : "缓存";
  document.querySelector(".toolbar").classList.toggle("picking", picked > 0);
  $("sort").querySelector('[value="created"]').textContent = state.filters.album.size === 1 ? "曲目顺序" : "最近添加";
  $("sort").value = state.sort;
  document.querySelectorAll("[data-sort]").forEach((button) => {
    const active = button.dataset.sort === state.sort;
    button.dataset.direction = active ? (state.descending ? "down" : "up") : "";
  });
}

function selectionSaved() {
  if (!state.selected.size) return false;
  for (const id of state.selected) if (!onDevice.has(id)) return false;
  return true;
}

function toggleAll() {
  state.picking = true;
  const allListed = state.view.length && state.view.every((song) => state.selected.has(song.id));
  for (const song of state.view) {
    if (allListed) state.selected.delete(song.id);
    else state.selected.add(song.id);
  }
  songList.draw(true);
  renderToolbar();
}

function clearSelection() {
  state.picking = false;
  state.selected.clear();
  songList.draw(true);
  renderToolbar();
}

function tick(index, range) {
  const song = state.view[index];
  const select = !state.selected.has(song.id);
  const from = range && state.anchor >= 0 ? Math.min(state.anchor, index) : index;
  const to = range && state.anchor >= 0 ? Math.max(state.anchor, index) : index;
  for (let i = from; i <= to; i += 1) {
    if (select) state.selected.add(state.view[i].id);
    else state.selected.delete(state.view[i].id);
  }
  state.anchor = index;
  songList.draw(true);
  renderToolbar();
}

// “我的收藏” and “不想听的” hold whatever is marked now; other filters stay.
function followMarks() {
  const { list } = state.filters;
  if (!list?.pick) return false;
  const songs = library.songs.filter(list.pick);
  state.filters.list = { ...list, songs, ids: new Set(songs.map((song) => song.id)) };
  return true;
}

function marksChanged() {
  renderPlayer();
  if (followMarks()) refreshView({ keepScroll: true });
  else songList.draw(true);
  if (state.page === "lists") home.render();
}

async function star(songs, starred) {
  const ids = songs.map((song) => song.id);
  const apply = (value) => {
    for (const id of ids) {
      const song = library.byId.get(id);
      if (song) song.starred = value;
    }
    marksChanged();
  };
  apply(starred);
  try {
    await state.client.setStarred(ids, starred);
    if (ids.length > 1) toast(`${starred ? "已收藏" : "已取消收藏"} ${number(ids.length)} 首`);
  } catch (error) {
    apply(!starred);
    toast(errorMessage(error));
  }
}

// --- categories

const facetNames = { sorts: "分类", kind: "内容", language: "语种", genre: "风格", scene: "场景", quality: "音质", year: "年代", artist: "歌手", album: "专辑", folder: "目录" };
const SORTS = ["kind", "language", "genre", "scene", "quality", "year"]; // short enough to show whole

const facetList = new VirtualList($("facet-list"), (entry, i, top) => {
  const active = state.filters[state.facet]?.has(entry.value); // no such filter while the short categories show
  return `<div class="row${active ? " selected" : ""}" data-i="${i}" style="top:${top}px">
    ${tickMark(active, `同时选择 ${entry.label}`)}
    <button type="button" class="title" data-act="only"><b>${escapeHtml(entry.label)}</b>${entry.detail ? `<small>${escapeHtml(entry.detail)}</small>` : ""}</button>
    <span class="number">${number(entry.count)}</span>
  </div>`;
});

function renderFacets({ keepScroll = true } = {}) {
  const head = opened();
  const picks = ["artist", "album"].find((name) => state.filters[name].size);
  if (!state.facet && !state.wall && !picks) state.facet = "sorts"; // left the artists or albums, by a search say
  const here = state.facet ? "" : state.inside ? "artist" : state.wall || head?.kind || picks;
  document.querySelectorAll("#facet-tabs [data-facet]").forEach((button) => {
    const name = button.dataset.facet;
    const picked = (name === "sorts" ? SORTS : [name]).reduce((sum, item) => sum + state.filters[item].size, 0);
    const page = name === "artist" || name === "album";
    const label = name === "sorts" && phone.matches ? "歌曲" : facetNames[name]; // its categories have a row of their own
    button.textContent = picked > (page ? 1 : 0) && label !== "歌曲" ? `${label} ${picked}` : label;
    button.classList.toggle("picked", picked > 0);
    const on = page ? here === name : name === state.facet;
    button.setAttribute("aria-pressed", String(on));
  });
  $("app-view").classList.toggle("whole", !state.facet);
  $("facet-stack").setAttribute("aria-pressed", String(state.stack));
  $("only-saved").setAttribute("aria-pressed", String(Boolean(state.filters.saved)));
  renderSortBar();
  if (!state.facet || (phone.matches && !panelOpen())) return; // drawn when opened
  const sorts = state.facet === "sorts";
  $("facet-panel").classList.toggle("sorting", sorts);
  $("sorts").hidden = !sorts;
  $("facet-list").hidden = sorts;
  $("facet-done").textContent = `看 ${number(state.view.length)} 首`;
  if (sorts) {
    renderSorts();
    return;
  }
  const query = $("facet-search").value.trim().toLowerCase();
  let entries = library.facet(state.facet, around());
  if (query) {
    entries = entries.filter((entry) => `${entry.label}\n${entry.detail}`.toLowerCase().includes(query));
  }
  $("facet-search").placeholder = `查找${facetNames[state.facet]}`;
  $("facet-search").setAttribute("aria-label", `查找${facetNames[state.facet]}`);
  facetList.show(entries, { keepScroll });
}

// What a choice is counted in: without stacking it starts anew, whatever is chosen now.
const around = () => (state.stack ? state.filters : { ...state.filters, ...Object.fromEntries(FACETS.map((name) => [name, new Set()])) });

const wide = new Set(); // categories shown with all their choices
function choices(name) {
  const { filters } = state;
  const any = filters.list || filters.saved || filters.text.trim();
  const entries = library.facet(name, around()).filter((entry) => entry.value || (name !== "year" && name !== "scene"));
  entries.sort((a, b) => !a.value - !b.value); // "未分类" last
  // The usual kind is what “全部” lists; it is a choice of its own only within a search or a list.
  const spare = name === "kind" && !any && !filters.kind.has("歌曲");
  return { useful: entries.length > 1 || filters[name].size > 0, entries: entries.filter((entry) => !spare || entry.value !== "歌曲") };
}
function chipsOf(name, entries, most) {
  const chosen = state.filters[name];
  const shown = wide.has(name) ? entries : entries.filter((entry, i) => i < most || chosen.has(entry.value));
  const chips = shown.map(
    (entry) => `<button type="button" data-facet="${name}" data-value="${escapeHtml(entry.value)}" aria-pressed="${chosen.has(entry.value)}">${escapeHtml(entry.label)}<small>${number(entry.count)}</small></button>`
  );
  if (shown.length < entries.length) chips.push(`<button type="button" class="link" data-more="${name}">更多 ${entries.length - shown.length} 个</button>`);
  return chips;
}
function renderSorts() {
  const every = `<button type="button" id="show-all" aria-pressed="${!filtered()}">全部<small>${number(library.facet("kind", emptyFilters()).find((entry) => entry.value === "歌曲")?.count || 0)}</small></button>`;
  $("sorts").innerHTML = SORTS.map((name) => {
    const { useful, entries } = choices(name);
    if (!useful && name !== "kind") return "";
    const chips = chipsOf(name, entries, 13);
    if (name === "kind") chips.unshift(every);
    return `<h3>${facetNames[name]}</h3><div>${chips.join("")}</div>`;
  }).join("");
}

// On a phone the same choices are a row above the songs. A category opens below
// the row, so the list is always in sight and changes with every tap.
const BAR = ["language", "genre", "scene", "year", "quality", "kind"];
function renderSortBar() {
  const here = phone.matches && state.facet === "sorts" && !state.wall;
  $("sort-bar").hidden = !here;
  if (!here) state.openSort = "";
  const { filters } = state;
  if (here) {
    const at = $("sort-bar").scrollLeft;
    $("sort-bar").innerHTML = `<button type="button" data-every aria-pressed="${!filtered()}">全部</button>` + BAR.map((name) => {
      const chosen = [...filters[name]].map((value) => library.labelFor(name, value));
      const open = state.openSort === name;
      if (!chosen.length && !open && !choices(name).useful) return "";
      const text = chosen.length > 2 ? `${chosen[0]}等 ${chosen.length} 个` : chosen.join("、") || facetNames[name];
      const clear = chosen.length ? `<button type="button" class="off" data-off="${name}" aria-label="不限${facetNames[name]}">${icon("close")}</button>` : "";
      return `<span class="${chosen.length ? "chosen" : ""}${open ? " open" : ""}"><button type="button" data-open="${name}" aria-expanded="${open}">${escapeHtml(text)}${chosen.length ? "" : icon("down")}</button>${clear}</span>`;
    }).join("");
    $("sort-bar").scrollLeft = at;
  }
  const name = state.openSort;
  $("sort-more").hidden = !name;
  if (!name) return;
  const others = FACETS.filter((one) => one !== name && filters[one].size).flatMap((one) => [...filters[one]].map((value) => library.labelFor(one, value)));
  const both = others.length || state.stack
    ? `<label class="both"><input type="checkbox" data-both${state.stack ? " checked" : ""} />${others.length ? `同时还要是“${escapeHtml(others.slice(0, 2).join("、"))}”` : "几类一起选"}</label>`
    : "";
  $("sort-more").innerHTML = chipsOf(name, choices(name).entries, 8).join("") + both;
}

const filtered = () => FACETS.some((name) => state.filters[name].size) || Boolean(state.filters.list || state.filters.saved || state.filters.text.trim());

const panelOpen = () => $("facet-panel").classList.contains("open");

function openPanel(open) {
  $("facet-panel").classList.toggle("open", open);
  $("scrim").hidden = !open;
  renderFacets({ keepScroll: false });
}

function chooseFacet(name, value, { add = false } = {}) {
  const chosen = state.filters[name];
  // Several of one category add up to more songs. Another category starts anew,
  // unless the listener wants to narrow things down.
  if (!state.stack) for (const other of FACETS) if (other !== name) state.filters[other].clear();
  const only = chosen.size === 1 && chosen.has(value);
  if (add) {
    if (chosen.has(value)) chosen.delete(value);
    else chosen.add(value);
  } else {
    chosen.clear();
    if (!only) chosen.add(value); // a second click clears it
  }
  refreshView();
}

function renderFilters() {
  const head = opened(); // is named above the list
  const chips = FACETS.flatMap((name) =>
    (name === head?.kind || (SORTS.includes(name) && !$("sort-bar").hidden) ? [] : [...state.filters[name]]).map(
      (value) =>
        `<button type="button" data-facet="${name}" data-value="${escapeHtml(value)}" aria-label="取消筛选 ${escapeHtml(library.labelFor(name, value))}">${escapeHtml(library.labelFor(name, value))}${icon("close")}</button>`
    )
  );
  if (state.filters.list) {
    chips.unshift(`<button type="button" data-list aria-label="关闭 ${escapeHtml(state.filters.list.name)}">${escapeHtml(state.filters.list.name)}${icon("close")}</button>`);
  }
  if (chips.length) chips.push('<button type="button" class="clear" data-clear>清除筛选</button>');
  $("active-filters").hidden = !chips.length;
  $("active-filters").innerHTML = chips.join("");
}

// --- artists and albums: pages of tiles; one that is open is a list of songs

const WALL_KEY = "qmp.wall.";
const WALLS = {
  artist: { name: "歌手", unit: "位歌手", sorts: { count: "歌多的在前", name: "按名字", created: "最近添加" } },
  album: { name: "专辑", unit: "张专辑", sorts: { count: "歌多的在前", name: "按名字", singer: "按歌手", year: "新的在前", created: "最近添加" } }
};
let tiles = [];
let across = 0;

const wallList = new VirtualList($("tiles"), (row, i, top) =>
  `<div class="tiles" style="top:${top}px;grid-template-columns:repeat(${across},minmax(0,1fr))">${row.map((one, n) => tile(one, i * across + n)).join("")}</div>`
);

function tile(one, i) {
  const artist = state.wall === "artist";
  const songs = `${number(one.songs.length)} 首`;
  const detail = artist
    ? [songs, one.albums.size && `${number(one.albums.size)} 张专辑`]
    : [state.inside ? "" : one.singer, one.year || "", songs];
  const cover = one.cover ? picture(one.cover, 300, one.label, artist ? "" : one.singer) : "";
  const on = Boolean(state.many?.has(one.value));
  return `<article class="tile${artist ? " round-tile" : ""}" data-i="${i}" aria-current="${on}">
    ${state.many ? `<span class="tick" style="display:grid" aria-checked="${on}">${icon("check")}</span>` : ""}
    <button type="button" class="cover${artist ? " round" : ""}" data-act="cover" tabindex="-1" aria-hidden="true">${cover}</button>
    <button type="button" class="title" data-act="open"><b>${escapeHtml(one.label)}</b><small>${escapeHtml(detail.filter(Boolean).join(" · "))}</small></button>
  </article>`;
}

// The one artist or album whose songs are listed.
function opened() {
  const { album, artist } = state.filters;
  if (album.size === 1) return { kind: "album", value: [...album][0] };
  if (artist.size === 1 && !album.size) return { kind: "artist", value: [...artist][0] };
  return null;
}

function renderOpened() {
  const head = !state.wall || state.inside ? opened() : null;
  $("opened").hidden = !head;
  if (!head) return ($("opened").innerHTML = "");
  const only = { ...emptyFilters(), [head.kind]: new Set([head.value]) };
  const one = library.tiles(head.kind, only).find((item) => item.value === head.value);
  const label = library.labelFor(head.kind, head.value);
  const songs = one?.songs || [];
  const minutes = Math.round(songs.reduce((sum, song) => sum + song.duration, 0) / 60);
  const singer = songs.find((song) => song.artist === one.singer)?.artists[0];
  const about =
    head.kind === "album"
      ? [singer ? `<button type="button" class="link" data-act="singer" data-value="${escapeHtml(singer)}">${escapeHtml(one.singer)}</button>` : escapeHtml(one?.singer), one?.year || "", `${number(songs.length)} 首`, `${number(minutes)} 分钟`]
      : [];
  const part = (act, text, on) => `<button type="button" class="button" data-act="${act}" aria-pressed="${on}">${text}</button>`;
  $("opened").innerHTML = `<button type="button" class="icon" data-act="back" aria-label="返回">${icon("back")}</button>
    <span class="cover${head.kind === "artist" ? " round" : ""}">${one?.cover ? picture(one.cover, 300, label, head.kind === "artist" ? "" : one.singer, false) : ""}</span>
    <div class="what"><h2>${escapeHtml(label)}</h2>${
      head.kind === "album"
        ? `<p>${about.filter(Boolean).join(" · ")}</p>`
        : `<div class="parts">${part("songs", `歌曲 ${number(songs.length)}`, !state.wall)}${one?.albums.size ? part("albums", `专辑 ${number(one.albums.size)}`, Boolean(state.wall)) : ""}</div>`
    }</div>`;
}

function renderWall({ keepScroll = true } = {}) {
  const { wall } = state;
  document.querySelector(".songs").classList.toggle("walled", Boolean(wall));
  $("wall").hidden = !wall;
  if (!wall) return;
  const { unit, name, sorts } = WALLS[wall];
  const by = state.inside ? "year" : localStorage.getItem(WALL_KEY + wall) || "count";
  $("wall-sort").innerHTML = Object.entries(sorts).map(([key, text]) => `<option value="${key}">${text}</option>`).join("");
  $("wall-sort").value = by;
  $("wall-sort").hidden = $("wall-many").hidden = $("wall-search").hidden = state.inside;
  $("wall-search").placeholder = `查找${name}`;
  $("wall-search").setAttribute("aria-label", `查找${name}`);
  let found = library.tiles(wall, state.inside ? state.filters : around());
  if (state.inside) found = found.filter((one) => one.named);
  const all = found;
  const query = $("wall-search").value.trim().toLowerCase();
  if (query) found = found.filter((one) => `${one.label}\n${one.singer}`.toLowerCase().includes(query));
  const letters = new Set(found.map((one) => library.letter(one.label)));
  if (!letters.has(state.letter)) state.letter = "";
  $("letters").hidden = state.inside || found.length < 30 && !state.letter;
  $("letters").innerHTML = [...letters]
    .sort()
    .map((letter) => `<button type="button" data-letter="${letter}" aria-pressed="${letter === state.letter}">${letter}</button>`)
    .join("");
  if (state.letter) found = found.filter((one) => library.letter(one.label) === state.letter);
  tiles = library.sortTiles(found, by);
  // Says when these are not all: a playlist, a search or other choices are still on.
  const within = state.inside ? "" : [state.filters.list?.name, state.filters.text.trim() && `“${state.filters.text.trim()}”`, state.filters.saved && "本机"].filter(Boolean).join("、");
  $("wall-count").textContent = `${within ? `${within}里的 ` : ""}${number(tiles.length)} ${unit}`;
  $("wall-empty").hidden = tiles.length > 0 || state.loading;
  $("wall-many").setAttribute("aria-pressed", String(Boolean(state.many)));
  $("wall-many").textContent = state.many ? "取消" : "多选";
  $("wall-go").hidden = !state.many?.size;
  if (state.many?.size) {
    const songs = new Set(all.filter((one) => state.many.has(one.value)).flatMap((one) => one.songs));
    $("wall-go").textContent = `看 ${number(songs.size)} 首`;
  }
  layTiles({ keepScroll });
}

// As many beside each other as fit.
function layTiles({ keepScroll = true } = {}) {
  const box = $("tiles");
  const width = box.clientWidth - (phone.matches ? 24 : 32);
  if (!state.wall || width <= 0) return;
  const gap = phone.matches ? 12 : 18;
  across = Math.max(state.wall === "artist" ? 3 : 2, Math.floor((width + gap) / (168 + gap)));
  box.style.setProperty("--gap", `${gap}px`);
  box.style.setProperty("--row", `${Math.floor((width - gap * (across - 1)) / across) + 64}px`);
  const rows = [];
  for (let i = 0; i < tiles.length; i += across) rows.push(tiles.slice(i, i + across));
  wallList.show(rows, { keepScroll });
}

const place = () => ({
  ...state.filters,
  ...Object.fromEntries(FACETS.map((name) => [name, new Set(state.filters[name])]))
});
// Remembers what is shown now, so “back” can show it again.
function leaveMark() {
  const { facet, wall, inside, letter, sort, descending, listPage } = state;
  state.trail.push({ facet, wall, inside, letter, sort, descending, listPage, filters: place(), find: $("wall-search").value, at: [$("tiles").scrollTop, $("song-list").scrollTop] });
  if (state.trail.length > 30) state.trail.shift();
}

function stepBack() {
  const kind = opened()?.kind;
  const last = state.trail.pop();
  if (!last) return kind && showWall(kind);
  const { find, at, listPage, ...rest } = last;
  Object.assign(state, rest, { many: null });
  $("search").value = state.filters.text;
  $("wall-search").value = find;
  refreshView();
  if (listPage) showListPage(Math.min(listPage, Math.max(0, Math.ceil(state.view.length / state.pageSize) - 1)));
  $("tiles").scrollTop = at[0];
  $("song-list").scrollTop = at[1];
}

function showWall(kind, { inside = false } = {}) {
  if (!inside) {
    state.trail = [];
    state.letter = "";
    $("wall-search").value = "";
    // Another category starts anew.
    for (const name of FACETS) if (!state.stack || name === kind) state.filters[name].clear();
  }
  Object.assign(state, { wall: kind, inside, facet: "", many: null });
  if (panelOpen()) $("facet-panel").classList.remove("open"), ($("scrim").hidden = true);
  refreshView();
}

function openOne(kind, values) {
  const now = opened();
  if (!state.wall && values.length === 1 && now?.kind === kind && now.value === values[0]) return;
  leaveMark();
  for (const name of FACETS) if (!state.stack || name === kind || state.inside || kind === "album") state.filters[name].clear();
  for (const value of values) state.filters[kind].add(value);
  Object.assign(state, { wall: "", inside: false, facet: "", many: null, descending: false });
  if (state.sort !== "list") state.sort = "created"; // an album then comes in track order
  refreshView();
}

function bindWall() {
  new ResizeObserver(() => layTiles()).observe($("tiles"));
  $("tiles").addEventListener("click", (event) => {
    const one = tiles[event.target.closest("[data-i]")?.dataset.i];
    if (!one) return;
    if (!state.many) return openOne(state.wall, [one.value]);
    state.many.delete(one.value) || state.many.add(one.value);
    renderWall();
  });
  $("wall-many").addEventListener("click", () => {
    state.many = state.many ? null : new Set();
    renderWall();
  });
  $("wall-go").addEventListener("click", () => openOne(state.wall, [...state.many]));
  $("wall-search").addEventListener("input", () => renderWall({ keepScroll: false }));
  $("wall-sort").addEventListener("change", () => {
    localStorage.setItem(WALL_KEY + state.wall, $("wall-sort").value);
    renderWall({ keepScroll: false });
  });
  $("letters").addEventListener("click", (event) => {
    const { letter } = event.target.closest("button")?.dataset || {};
    if (!letter) return;
    state.letter = letter === state.letter ? "" : letter;
    renderWall({ keepScroll: false });
  });
  $("opened").addEventListener("click", (event) => {
    const { act, value } = event.target.closest("[data-act]")?.dataset || {};
    if (act === "back") stepBack();
    if (act === "singer") openOne("artist", [value]);
    if (act === "albums" && !state.wall) showWall("album", { inside: true });
    if (act === "songs" && state.wall) {
      Object.assign(state, { wall: "", inside: false });
      refreshView();
    }
  });
}

// --- pages: suggestions, songs, playlists

function showView(name) {
  state.page = name;
  localStorage.setItem(VIEW_KEY, name);
  $("app-view").dataset.view = name;
  $("home-view").hidden = name !== "home";
  $("lists-view").hidden = name !== "lists";
  document.querySelectorAll("[data-view]").forEach((button) => {
    if (button.dataset.view === name) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  if (name === "songs") {
    songList.draw(true);
    renderFacets();
  } else home.render();
}

// Shows a playlist or suggestion in the song list, where everything works as usual.
function openList(list, { stay = false } = {}) {
  const old = state.filters;
  if (!stay) Object.assign(state, { wall: "", inside: false, trail: [] });
  state.filters = { ...emptyFilters(), list: { ...list, ids: new Set(list.songs.map((song) => song.id)) } };
  if (stay) Object.assign(state.filters, { text: old.text, saved: old.saved });
  else {
    $("search").value = "";
    state.sort = "list";
    state.descending = false;
    state.selected.clear();
  }
  refreshView({ keepScroll: stay });
  if (!stay) showView("songs");
}

function closeList() {
  state.filters.list = null;
  if (state.sort === "list") state.sort = "created";
}

const home = createHome({
  state,
  library,
  playlists,
  ui: {
    escapeHtml,
    icon,
    number,
    toast,
    errorMessage,
    cover: (song, size) => picture(song.coverArt, size, song.title, song.artist),
    open: openList,
    play: ({ songs }) => {
      player.shuffle = false;
      player.play(songs.map((song) => library.byId.get(song.id) || song));
      renderControls();
    }
  }
});

const takeFromList = (ids) =>
  home.run(() => playlists.take(state.filters.list.playlist, ids), `已移出 ${number(ids.size)} 首`);

// Everything of one singer or album, from wherever the listener is.
function visit(kind, value) {
  openPlayer(false);
  $("queue-panel").hidden = true;
  closeList();
  $("search").value = state.filters.text = "";
  showView("songs");
  openOne(kind, [value]);
}

async function showAlike(song) {
  if (state.picks) toast("正在挑相似的歌…");
  const list = await home.alike(song);
  openPlayer(false);
  openList(list);
}

const openSongMenu = createSongMenu({ $, escapeHtml }, (song) => {
  const mine = isLocal(song.id);
  const { list } = state.filters;
  const [artist] = song.artists;
  return [
    { name: "下一首播放", run: () => (player.add([song], { next: true }), toast(`接下来播放《${song.title}》`)) },
    { name: "加入队列", run: () => (player.add([song]), toast("已加到队列最后")) },
    { name: "加到歌单", run: () => home.addTo([song]) },
    list?.playlist && !list.playlist.readonly && { name: "移出这个歌单", run: () => takeFromList(new Set([song.id])) },
    { name: mine ? "从本机列表移除" : onDevice.has(song.id) ? "删除缓存" : "缓存", run: () => saveSelection([song]) },
    phoneApp && !mine && { name: "发到手表", run: () => saved.addOnWatch([song]) },
    artist && { name: "这位歌手的歌", detail: artist, run: () => visit("artist", artist) },
    song.album && { name: "这张专辑", detail: song.album, run: () => visit("album", song.albumId) },
    { name: "相似歌曲", run: () => showAlike(song) },
    { name: song.rating === 1 ? "可以再推荐" : "不想听这首", run: () => dislike(song) },
    (mine || (state.admin && state.tidy)) && { name: "改信息", run: () => openEdit([song]) }
  ].filter(Boolean);
});

function bindPages() {
  document.querySelectorAll("[data-view]").forEach((button) => {
    if (button.tagName === "BUTTON") button.addEventListener("click", () => showView(button.dataset.view));
  });
  $("add-to-list").addEventListener("click", () => {
    home.addTo(targetSongs());
    clearSelection();
  });
  $("shuffle-picked").addEventListener("click", () => $("shuffle-list").click());
  // A tap anywhere closes an open “更多”.
  document.addEventListener("click", (event) => {
    for (const one of document.querySelectorAll("details.drop[open]")) if (!event.target.closest("summary") || !one.contains(event.target)) one.open = false;
  });
  $("save-as-list").addEventListener("click", () => {
    const { list } = state.filters;
    home.saveAs(list.name, list.songs);
  });
  $("take-from-list").addEventListener("click", () => {
    const ids = new Set(state.selected);
    clearSelection();
    takeFromList(ids);
  });
  // An open playlist follows changes made here or on another device.
  playlists.addEventListener("change", () => {
    const id = state.filters.list?.playlist?.id;
    if (!id) return;
    const list = playlists.all.find((item) => item.id === id);
    if (list) openList({ ...list, playlist: list }, { stay: true });
    else {
      closeList();
      refreshView();
    }
  });
}

async function syncPlaylists() {
  try {
    await playlists.refresh();
    await home.shareToday();
    await home.mix();
  } catch (error) {
    if (!unreachable(error)) toast(errorMessage(error));
  }
}

// --- songs saved on this device

let bigSave = ""; // the large selection that was already warned about

function saveSelection(all = targetSongs()) {
  const songs = all.filter((song) => !isLocal(song.id));
  if (!songs.length) {
    removeLocal(all);
    return;
  }
  if (all.every((song) => onDevice.has(song.id))) {
    removeSaved(songs);
    return;
  }
  const rate = Number($("save-quality").value);
  const bytes = estimateBytes(songs.filter((song) => !saved.has(song.id)), rate);
  const key = `${songs.length}|${rate}|${Math.round(bytes)}`;
  if (bytes > BIG_SAVE && bigSave !== key) {
    bigSave = key;
    toast(`这些歌大约要 ${formatSize(bytes)}，再点一次“缓存”就开始。`);
    return;
  }
  bigSave = "";
  saved.add(songs, rate);
  clearSelection();
}

async function removeLocal(songs) {
  clearSelection();
  await local.remove(songs.map((song) => song.id));
  toast(deviceFiles ? `已从列表移除 ${number(songs.length)} 首，文件还在。` : `已删除浏览器里的 ${number(songs.length)} 首，原来的文件还在。`);
}

async function removeSaved(songs) {
  try {
    await saved.remove(songs.map((song) => song.id));
    toast(`已删除 ${number(songs.length)} 首的缓存`);
    clearSelection();
  } catch {
    toast("删除缓存失败。");
  }
}

function showSaving() {
  $("saving").hidden = !saved.total;
  $("saving-text").textContent = `正在缓存 ${number(saved.done)} / ${number(saved.total)} 首`;
}

function renderSaved() {
  $("offline-saved").hidden = !saved.size && !local.size;
  $("saved-status").textContent = saved.size ? `已缓存 ${number(saved.size)} 首 · ${formatSize(saved.bytes)}` : "还没有缓存歌曲";
  $("saved-clear").hidden = !saved.size;
  center.say("saved", saved.size ? `${number(saved.size)} 首` : "");
  $("saved-clear").textContent = clearing ? "确定删除" : "全部删除";
  $("logout").textContent = state.client?.alone ? "连接 NAS" : saved.size ? "退出并删除缓存" : "退出登录";
}

let clearing = 0; // timer; a second tap until then deletes, also while songs are still being saved
function askClearing(on) {
  clearTimeout(clearing);
  clearing = on ? setTimeout(() => askClearing(false), 5000) : 0;
  renderSaved();
}

function bindSaved() {
  $("save-quality").value = localStorage.getItem(SAVE_QUALITY_KEY) || "320";
  $("save-quality").addEventListener("change", () => localStorage.setItem(SAVE_QUALITY_KEY, $("save-quality").value));
  $("save-selection").addEventListener("click", () => saveSelection());
  $("save-on-watch").addEventListener("click", () => {
    saved.addOnWatch(targetSongs().filter((song) => !isLocal(song.id)));
    clearSelection();
  });
  saved.addEventListener("watch", ({ detail }) =>
    toast(
      {
        sent: "已发给手表，手表会自己下载。",
        missing: "没有找到装了 QNAP Music 的手表。",
        failed: "没有发到手表，请再试一次。"
      }[detail]
    )
  );
  $("saving-stop").addEventListener("click", () => saved.stop());
  $("saved-clear").addEventListener("click", async () => {
    if (!clearing) return askClearing(true);
    await saved.clear();
    askClearing(false);
    toast("本机缓存已删除，NAS 上的歌还在。");
  });
  const onlySaved = (on) => {
    state.filters.saved = on ? onDevice : null;
    refreshView();
  };
  $("only-saved").addEventListener("click", () => onlySaved(!state.filters.saved));
  $("offline-saved").addEventListener("click", () => onlySaved(true));

  // Many songs may finish within a second; draw once.
  let drawing;
  saved.addEventListener("change", () => {
    clearTimeout(drawing);
    drawing = setTimeout(() => {
      if (state.filters.saved) refreshView({ keepScroll: true });
      else {
        songList.draw(true);
        renderToolbar();
      }
      renderSaved();
    }, 100);
  });
  saved.addEventListener("progress", showSaving);
  saved.addEventListener("finished", ({ detail }) => {
    const done = detail.saved ? `已缓存 ${number(detail.saved)} 首。` : "";
    const problem = detail.stopped
      ? "已停止。"
      : detail.problem === "space"
        ? "本机空间不够，后面的没有缓存。"
        : detail.problem === "network"
          ? "连不上 NAS，下次打开会接着缓存。"
          : detail.problem === "storage"
            ? "这个浏览器不允许保存（可能是无痕模式）。"
            : detail.failed
              ? `${number(detail.failed)} 首没有成功。`
              : "";
    toast(done + problem);
  });
}

// --- music files of this device

const renderLocal = async () => {
  center.say("local", local.size ? `${number(local.size)} 首` : "");
  const phone = Boolean(phoneApp);
  $("local-hint").textContent = deviceFiles
    ? `${phone ? "手机" : "电脑"}里的音乐也能放进来，自动认歌手、分类，断网照样听。文件留在原处，不改动。`
    : "选好的歌会复制一份到这个浏览器里，自动认歌手、分类，断网照样听。";
  $("local-phone").hidden = !phone;
  $("local-folder").hidden = !deviceFiles && !("webkitdirectory" in $("local-input"));
  const text = [];
  if (local.total > 0) text.push(`正在读取 ${number(local.done)} / ${number(local.total)} 首`);
  else if (local.total) text.push("正在找歌…");
  else if (local.size) text.push(`本机音乐 ${number(local.size)} 首`);
  if (local.unplayable) text.push(`有 ${number(local.unplayable)} 首这台设备放不了，没有列出`);
  $("local-status").textContent = text.join("，");
  const roots = deviceFiles ? await deviceFiles.roots() : [];
  $("local-scan").hidden = !roots.length;
  $("local-phone").hidden = !phone || roots.some((root) => root.id === "phone");
  $("local-roots").innerHTML = roots
    .map((root) => `<div class="setting"><span class="what"><b>${escapeHtml(root.name)}</b></span><button type="button" class="button" data-root="${escapeHtml(root.id)}">移除</button></div>`)
    .join("");
};

function bindLocal() {
  $("login-alone").addEventListener("click", enterAlone);
  const input = $("local-input");
  const pick = (kind) => async () => {
    if (deviceFiles) {
      await local.pick(kind);
      renderLocal();
      return;
    }
    input.webkitdirectory = kind === "folder";
    // Phones only offer files whose type they know, so none is asked for there.
    input.accept = kind === "folder" || /iPhone|iPad|Android/.test(navigator.userAgent) ? "" : "audio/*,.lrc,.flac,.ogg,.opus,.m4a";
    input.click();
  };
  $("local-phone").addEventListener("click", pick("phone"));
  $("local-folder").addEventListener("click", pick("folder"));
  $("local-files").addEventListener("click", pick("files"));
  $("local-scan").addEventListener("click", () => local.scan());
  input.addEventListener("change", async () => {
    const files = [...input.files];
    input.value = "";
    if (files.length) await local.add(files);
  });
  $("local-roots").addEventListener("click", async (event) => {
    const { root } = event.target.closest("[data-root]")?.dataset || {};
    if (!root) return;
    await local.drop(root);
    renderLocal();
  });
  // Files can also be dropped on the window.
  document.addEventListener("dragover", (event) => event.preventDefault());
  document.addEventListener("drop", async (event) => {
    event.preventDefault();
    const files = [...(event.dataTransfer?.files || [])];
    if (!state.client || !files.length) return;
    if (!deviceFiles) await local.add(files);
    else if (deviceFiles.dropped && (await deviceFiles.dropped(files))) await local.scan();
  });
  local.addEventListener("change", () => {
    if (!state.client) return;
    showSongs();
    for (const id of state.selected) if (!library.byId.has(id)) state.selected.delete(id);
    refreshView({ keepScroll: true });
    home.render();
    if (player.current) renderPlayer();
  });
  local.addEventListener("progress", () => $("menu").open && renderLocal());
  local.addEventListener("finished", ({ detail }) => {
    if (state.client) syncPlaylists();
    const problem = {
      space: "本机空间不够，后面的没有加进来。",
      storage: "这个浏览器不允许保存（可能是无痕模式）。",
      scan: "没能读取本机的文件，请检查权限。"
    }[detail.problem];
    const rare = detail.rare ? `${number(detail.rare)} 首 APE、WMA、DSD 之类的要靠 NAS 转换，本机放不了，没有加。` : "";
    if (detail.added || problem) toast([detail.added && `加进来 ${number(detail.added)} 首，已自动分类。`, detail.failed && `${number(detail.failed)} 首读不了。`, problem, detail.added && rare].filter(Boolean).join(""));
    if ($("menu").open) renderLocal();
  });
}

// --- player bar and queue

const playing = () => library.byId.get(player.current.id) || player.current;

function renderPlayer() {
  const song = player.current;
  $("player").hidden = !song;
  if (!song) openPlayer(false);
  if (!song) {
    document.title = "QNAP Music";
    return;
  }
  const known = library.byId.get(song.id) || song;
  $("go-artist").hidden = !known.artists?.length;
  $("go-album").hidden = !known.album || !known.albumId;
  $("player-title").textContent = song.title;
  $("player-artist").textContent = song.artist;
  $("player-star").setAttribute("aria-pressed", String(known.starred));
  $("dislike").setAttribute("aria-pressed", String(known.rating === 1));
  const size = $("player").classList.contains("full") ? 600 : 128;
  const cover = state.client.coverUrl(known.coverArt, size, true) || drawnCover(song.title, song.artist, size === 128);
  if ($("player-cover").dataset.for !== `${song.id}|${size}`) {
    $("player-cover").dataset.for = `${song.id}|${size}`;
    Object.assign($("player-cover").dataset, { title: song.title, singer: song.artist });
    $("player-cover").src = cover;
  }
  $("player-quality").hidden = !known.suffix;
  $("player-quality").textContent = qualityText(known);
  $("player-quality").classList.toggle("best", lossless(known));
  document.title = `${song.title} · ${song.artist}`;
  lyrics.track();
}

const lyrics = createLyrics({ $, state, player, escapeHtml });

const playerOpen = () => $("player").classList.contains("full");

function openPlayer(open) {
  if (open === playerOpen()) return;
  $("player").classList.toggle("full", open);
  if (player.current) renderPlayer();
  lyrics.render();
}

// Back to the player page, where the queue was opened from there.
let queueFromPlayer = false;
function showQueue(open) {
  $("queue-panel").hidden = !open;
  if (open) {
    queueFromPlayer = playerOpen();
    openPlayer(false);
    renderQueue({ reveal: true });
  } else if (queueFromPlayer && player.current) openPlayer(true);
}

drawMissing(document);

const cast = bindCast({ $, toast, escapeHtml, library, phoneApp, pcApp, errorMessage }, player);

let controls = "";
function renderControls() {
  // The phone reports often; e-ink must not redraw for nothing.
  const now = [player.playing, player.shuffle, player.repeat].join();
  if (now === controls) return;
  controls = now;
  $("play").innerHTML = icon(player.playing ? "pause" : "play");
  $("play").setAttribute("aria-label", player.playing ? "暂停" : "播放");
  $("shuffle").setAttribute("aria-pressed", String(player.shuffle));
  $("repeat").setAttribute("aria-pressed", String(player.repeat !== "off"));
  $("repeat").setAttribute("aria-label", { off: "不循环", all: "列表循环", one: "单曲循环" }[player.repeat]);
  $("repeat").classList.toggle("one", player.repeat === "one");
}

// A song marked "不想听" is skipped now and never suggested again; the NAS
// remembers it as one star, for all devices.
async function dislike(song = library.byId.get(player.current.id)) {
  if (!song) return;
  const before = song.rating;
  song.rating = before === 1 ? 0 : 1;
  marksChanged();
  toast(song.rating ? "以后不再推荐这首。" : "可以再推荐这首了。");
  if (song.rating && player.current?.id === song.id) player.next();
  try {
    await state.client.setRating(song.id, song.rating);
    saveLibrary();
  } catch (error) {
    song.rating = before;
    marksChanged();
    toast(errorMessage(error));
  }
}

// Learns from what is played and what is skipped, and keeps the music going.
function followListening() {
  // The song playing now. Positions stop arriving while a phone is locked, so
  // a skip is judged by the clock.
  let heard = null;
  let sharing = 0;
  const note = (id, skipped) => {
    history.add(id, skipped);
    clearTimeout(sharing);
    sharing = setTimeout(() => state.client && history.share(state.client), 20_000);
  };
  const settle = () => {
    if (!heard?.duration) return;
    const song = library.byId.get(heard.id);
    const enough = heard.position >= Math.min(heard.duration / 2, 240);
    if (enough) {
      note(heard.id, false);
      if (song) {
        const change = { plays: (song.plays || 0) + 1, played: new Date().toISOString() };
        Object.assign(song, change);
        if (isLocal(song.id)) local.note([song.id], change);
      }
    } else if (heard.position > 1 && Date.now() - heard.since < 30_000) note(heard.id, true);
  };
  player.addEventListener("time", () => {
    if (player.playing && heard) Object.assign(heard, { position: Math.max(heard.position, player.position), duration: player.duration });
  });
  player.addEventListener("track", () => {
    const id = player.current?.id;
    if (heard?.id !== id) settle();
    heard = id ? { id, position: 0, duration: 0, since: Date.now() } : null;
    if (!id || player.repeat !== "off" || localStorage.getItem(ENDLESS_KEY) === "off") return;
    if (player.index < player.queue.length - 1 || !library.songs.length) return;
    // After the events of this change, so that the queue is settled.
    setTimeout(() => {
      if (player.current?.id !== id || player.index !== player.queue.length - 1) return;
      let end = id;
      home.goOn([...player.queue], (songs) => {
        // Not when the listener has started something else meanwhile.
        if (player.queue[player.queue.length - 1]?.id !== end || player.repeat !== "off" || localStorage.getItem(ENDLESS_KEY) === "off" || !songs.length) return false;
        player.add(songs);
        end = player.queue[player.queue.length - 1].id;
        return true;
      });
    });
  });
}

let seeking = false;
let minute = -1; // shown on e-ink, where each change is a refresh
function renderTime(event) {
  const { position, duration } = player;
  if (eink.on) {
    const now = Math.floor(position / 60);
    if (event?.type === "time" && now === minute && !player.jumped) return;
    minute = now;
    player.jumped = false;
  }
  $("time").textContent = `${formatTime(position)} / ${formatTime(duration)}`;
  if (seeking) return;
  const progress = duration ? Math.min(1, position / duration) : 0;
  $("seek").value = String(Math.round(progress * 1000));
  $("seek").style.setProperty("--progress", `${progress * 100}%`);
}

function renderQueue({ reveal = false } = {}) {
  $("queue-count").textContent = `${number(player.queue.length)} 首`;
  if ($("queue-panel").hidden) return;
  queueList.show(player.queue, { keepScroll: true });
  if (reveal) queueList.reveal(Math.max(0, player.index));
}

function bindPlayer() {
  player.addEventListener("track", () => {
    renderPlayer();
    renderControls();
    renderTime();
    songList.draw(true);
    renderQueue();
  });
  player.addEventListener("queue", () => renderQueue());
  player.addEventListener("state", renderControls);
  player.addEventListener("time", renderTime);
  if (!phoneApp) {
    player.addEventListener("track", rememberQueue);
    player.addEventListener("queue", rememberQueue);
    player.addEventListener("state", rememberPosition);
    let lastSaved = 0;
    player.addEventListener("time", () => {
      if (!player.playing || Date.now() - lastSaved < 5000) return;
      lastSaved = Date.now();
      rememberPosition();
    });
  }
  player.addEventListener("unreachable", ({ detail }) => {
    showOffline(true);
    toast(detail.skip ? "连不上 NAS，先放已缓存的歌。" : "连不上 NAS，后面没有已缓存的歌。");
  });
  player.addEventListener("blocked", () => toast("浏览器阻止了自动播放，请点播放按钮。"));
  player.addEventListener("failed", ({ detail: { song, skip, said } }) => {
    toast(`《${song.title}》播放失败${skip ? "，已跳到下一首" : ""}。`);
    // The app of the phone tells the NAS itself, also with the screen off.
    if (song.id && !isLocal(song.id)) state.client.tellFailed(song.id, said, places.name).catch(() => {});
  });

  $("play").addEventListener("click", () => player.toggle());
  $("next").addEventListener("click", () => player.next());
  $("previous").addEventListener("click", () => player.previous());
  $("shuffle").addEventListener("click", () => player.toggleShuffle());
  $("repeat").addEventListener("click", () => {
    player.cycleRepeat();
    toast($("repeat").getAttribute("aria-label"));
  });
  $("player-open").addEventListener("click", () => openPlayer(!playerOpen()));
  $("player-close").addEventListener("click", () => openPlayer(false));
  document.querySelector(".now div").addEventListener("click", () => phone.matches && openPlayer(true));
  $("similar").addEventListener("click", async () => {
    const song = library.byId.get(player.current.id);
    if (!song || $("similar").disabled) return;
    $("similar").disabled = true;
    await showAlike(song);
    $("similar").disabled = false;
  });
  $("go-artist").addEventListener("click", () => visit("artist", playing().artists[0]));
  $("go-album").addEventListener("click", () => visit("album", playing().albumId));
  $("player-add").addEventListener("click", () => home.addTo([library.byId.get(player.current.id) || player.current]));
  $("dislike").addEventListener("click", () => dislike());
  followListening();
  $("player-star").addEventListener("click", () => {
    const song = library.byId.get(player.current.id) || player.current;
    star([song], !song.starred);
  });

  // Follow the thumb while dragging; seek once on release.
  $("seek").addEventListener("input", () => {
    seeking = true;
    $("seek").style.setProperty("--progress", `${$("seek").value / 10}%`);
  });
  $("seek").addEventListener("change", () => {
    seeking = false;
    player.seek(($("seek").value / 1000) * player.duration);
  });

  const volume = Number(localStorage.getItem(VOLUME_KEY) ?? 0.8);
  $("volume").value = String(volume);
  setVolume();
  $("volume").addEventListener("input", () => {
    localStorage.setItem(VOLUME_KEY, $("volume").value);
    setVolume();
  });

  $("open-queue").addEventListener("click", () => showQueue($("queue-panel").hidden));
  $("queue-close").addEventListener("click", () => showQueue(false));
  $("queue-save").addEventListener("click", () => player.queue.length && home.saveAs("", player.queue));
  bindQueueOrder(queueList, player);
  bindSleep({ $, toast }, player);
  // The words are scrolled and the bar is dragged, so only the song itself is swiped.
  bindSwipes(document.querySelector(".now"), (step) => (step > 0 ? player.next() : player.previous()));
  $("queue-clear").addEventListener("click", () => {
    player.reset();
    showQueue(false);
  });
  $("queue-list").addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    const index = Number(event.target.closest("[data-i]")?.dataset.i);
    if (action === "jump") player.jump(index);
    if (action === "remove") player.remove(index);
  });
}

// --- library loading

const cacheKey = () => `${state.client.baseUrl.origin}|${state.client.username}`;

async function saveLibrary() {
  if (state.client) await cache.write(cacheKey(), { songs: state.nas, stamp: library.stamp, marks: state.marks });
}

function showSongs(nas = state.nas) {
  state.nas = nas;
  library.setSongs(Local.merge(nas, local.songs));
  followMarks();
}

let tidying;

// Files renamed on the NAS may have a new id; what this device has saved goes along.
let savedOpen = null;
async function followRenamed(client) {
  await savedOpen; // too early, no song would seem to be saved here
  const gone = [...saved.sizes.keys()].filter((id) => !library.byId.has(id));
  for (let i = 0; i < gone.length; i += 200) {
    const now = await client.movedSongs(gone.slice(i, i + 200));
    const pairs = Object.entries(now).filter(([from, to]) => client === state.client && saved.has(from) && library.byId.has(to));
    if (pairs.length) await saved.move(pairs);
  }
}

// Shows the cached list at once, then updates it if the server rescanned.
async function loadLibrary({ force = false } = {}) {
  if (state.loading) return;
  const client = state.client;
  state.loading = true;
  $("refresh").disabled = true;
  try {
    if (!state.nas.length && !client.alone) {
      const known = await cache.read(cacheKey());
      if (client !== state.client) return;
      if (known?.songs?.length) {
        library.stamp = known.stamp;
        state.marks = known.marks || null;
        showSongs(known.songs);
        state.loading = false;
        refreshView();
        home.render();
        state.loading = true;
      } else {
        $("count").textContent = "正在读取曲库…";
      }
    }

    const [status, server] = await Promise.all([client.scanStatus(), client.serverStatus()]);
    center.know(server);
    // Once a day everything is read again, for play counts from other devices.
    state.admin = Boolean(server?.admin);
    state.ai = Boolean(server?.ai);
    state.picks = Boolean(server?.picks);
    state.mixes = server?.mixes;
    showUpgrade(server?.newer);
    showTidy(server?.tidy);
    const stamp = `6|${server?.tidy?.version || ""}|${status.count}|${status.lastScan}|${server?.tracks || 0}|${server?.hidden.length || 0}|${new Date().toDateString()}`;
    if (force || !state.nas.length || stamp !== library.stamp) {
      // With a list to show already, only what changed is fetched.
      const total = Math.max(1, status.count);
      const news =
        state.nas.length > 0 &&
        (await updateSongs(client, state.nas, library.stamp.startsWith("6|") || !library.stamp ? state.marks : null, (left) => {
          if (client === state.client && left) $("count").textContent = phone.matches ? `更新 ${Math.max(0, Math.floor((1 - left / total) * 100))}%` : `正在更新曲库，还有 ${number(left)} 首`;
        }));
      if (client !== state.client) return;
      state.marks = news ? news.marks : null;
      const songs = news ? news.songs : await downloadSongs(client, status.count, (loaded, total, firstPage) => {
        if (client !== state.client) return;
        // Something to look at while a first load is still running.
        if (firstPage && !state.nas.length) {
          showSongs(firstPage);
          refreshView();
        }
        $("count").textContent = phone.matches
          ? `读取 ${Math.floor((loaded / Math.max(1, total)) * 100)}%`
          : `正在读取曲库 ${number(loaded)} / ${number(total)}`;
      });
      if (client !== state.client) return;
      // Whole-album files whose songs are listed one by one.
      const whole = new Set(server?.hidden);
      showSongs(songs.filter((song) => !whole.has(song.id)));
      library.stamp = status.scanning ? "" : stamp;
      for (const id of state.selected) if (!library.byId.has(id)) state.selected.delete(id);
    } else {
      // Favourites may have changed in another app.
      const starred = await client.starredSongIds();
      if (client !== state.client) return;
      for (const song of state.nas) song.starred = starred.has(song.id);
      showSongs();
    }
    saveLibrary();
    followRenamed(client).catch(() => {});
    showOffline(false);
  } catch (error) {
    if (client !== state.client) return;
    if (unreachable(error)) showOffline(true);
    else toast(errorMessage(error));
  } finally {
    state.loading = false;
    $("refresh").disabled = false;
    if (client === state.client && client) {
      const folders = new Set(library.songs.map((song) => song.folder)).size;
      document.querySelector('[data-facet="folder"]').hidden = folders < 2;
      refreshView({ keepScroll: true });
      renderPlayer();
      if ($("offline").hidden && library.songs.length) syncPlaylists();
      clearTimeout(tidying);
      if (state.tidy?.busy) tidying = setTimeout(loadLibrary, 4000); // better names are on their way
      home.render();
    }
  }
}

function showOffline(offline) {
  $("offline").hidden = !offline;
  if (!offline) return;
  const { tailscale, away } = installed?.network() || {};
  $("offline-tailscale").hidden = !installed || tailscale;
  $("offline-text").textContent = !installed
    ? "连不上 NAS。在外面请先打开 Tailscale。"
    : !away
      ? "连不上 NAS。在外面用，请在设置里填 Tailscale 地址。"
      : tailscale
        ? "连不上 NAS。Tailscale 已打开，请检查 NAS 是否开机。"
        : "连不上 NAS。在外面请打开 Tailscale。";
}

// --- the last queue comes back on the next visit (the phone app keeps its own)

const queueKey = () => `queue|${cacheKey()}`;
const POSITION_KEY = "qmp.position";

function rememberQueue() {
  clearTimeout(rememberQueue.timer);
  rememberQueue.timer = setTimeout(() => {
    if (!state.client) return;
    const { queue, original, index, shuffle } = player;
    cache.write(queueKey(), { queue, original, index, shuffle });
  }, 500);
}

function rememberPosition() {
  if (player.current) {
    localStorage.setItem(POSITION_KEY, JSON.stringify([player.current.id, Math.floor(player.position)]));
  }
}

async function restoreQueue() {
  const client = state.client;
  const last = await cache.read(queueKey());
  if (!last?.queue?.length || client !== state.client || player.current) return;
  const [id, position] = JSON.parse(localStorage.getItem(POSITION_KEY) || "[]");
  player.restore({ ...last, position: last.queue[last.index]?.id === id ? position : 0 });
  if (pcApp && localStorage.getItem(AUTOPLAY_KEY) !== "off") player.start();
}

// Asks the server to rescan (administrators only), then reloads the list.
async function refreshLibrary() {
  $("menu").close();
  if (deviceFiles) local.scan();
  if (state.client.alone) return;
  const client = state.client;
  try {
    await client.startScan();
    $("count").textContent = "正在扫描新歌曲…";
    let status;
    do {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (client !== state.client) return;
      status = await client.scanStatus();
      if (status.scanning) $("count").textContent = `正在扫描 ${number(status.count || 0)} 首…`;
    } while (status.scanning);
  } catch (error) {
    if (error.code !== 50) return toast(errorMessage(error));
  }
  await loadLibrary({ force: true });
  toast(`曲库已更新，共 ${number(library.songs.length)} 首。`);
}

// --- login

function savedSession() {
  try {
    const session = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    if (session?.alone) return session;
    return session?.username && session.token && session.salt ? session : null;
  } catch {
    return null;
  }
}

function enter(client) {
  client.songOf = (id) => library.byId.get(id);
  state.client = player.client = client;
  $("login-view").hidden = true;
  $("app-view").hidden = false;
  $("password").value = "";
  $("route").hidden = Boolean(client.alone) || !$("route").textContent;
  showView(localStorage.getItem(VIEW_KEY) || "home");
  const ready = playlists.open(client).then(loadLibrary);
  lookElsewhere(ready);
  history.share(client);
  if (phoneApp) player.resume({ autoplay: localStorage.getItem(AUTOPLAY_KEY) !== "off" });
  // Known first, so a restored song plays from this device.
  savedOpen = client.alone || saved.open(client);
  Promise.all([savedOpen, local.open()]).then(() => phoneApp || client !== state.client || restoreQueue()).then(() => ready).then(() => client === state.client && cast.resume(client));
}

// --- another device was playing something

function showFollow(other) {
  state.follow = other;
  $("follow").hidden = !other;
  if (!other) return;
  const song = library.byId.get(other.song.id) || other.song;
  $("follow-text").textContent = `${other.name || "另一台设备"} ${other.playing ? "正在放" : "听到"}《${song.title}》 ${formatTime(other.position)}`;
}

async function lookElsewhere(ready) {
  const { client } = state;
  lookElsewhere.asked = Date.now();
  const other = await places.ask(client);
  await ready;
  if (client === state.client) showFollow(other && library.byId.has(other.song.id) ? other : null);
}

function follow() {
  const { ids, index, position, playing: on, asked } = state.follow;
  const songs = ids.map((id) => library.byId.get(id));
  const known = songs.filter(Boolean);
  showFollow(null);
  if (songs[index]) player.take(known, known.indexOf(songs[index]), Math.floor(position + (on ? Math.min(60, (Date.now() - asked) / 1000) : 0)));
}

function bindFollow() {
  $("follow-go").addEventListener("click", follow);
  $("follow-no").addEventListener("click", () => {
    places.decline(state.follow);
    showFollow(null);
  });
  $("follow-on").checked = localStorage.getItem(FOLLOW_KEY) !== "off";
  $("follow-on").addEventListener("change", () => {
    localStorage.setItem(FOLLOW_KEY, $("follow-on").checked ? "on" : "off");
    showFollow(null);
  });
  player.addEventListener("track", () => player.playing && state.follow && showFollow(null)); // something else was chosen
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.client && !player.playing && Date.now() - lookElsewhere.asked > 60_000) lookElsewhere();
  });
}

function showLogin(message = "") {
  $("app-view").hidden = true;
  $("login-view").hidden = false;
  $("login-error").textContent = message;
  $("login-error").hidden = !message;
  if (!installed) askFirstTime();
  else if (!$("address-home").value) findNas("login");
}

// The Android app gets its newer versions from the NAS.
const newerThan = (a, b) => a.split(".").map(Number).reduce((sum, part) => sum * 1000 + part, 0) > b.split(".").map(Number).reduce((sum, part) => sum * 1000 + part, 0);
async function upgradePc(client) {
  const mine = pcApp?.version();
  document.querySelector('[data-tab="app"]').hidden = !mine;
  if (!mine) return;
  $("app-version").textContent = `电脑版 ${mine}`;
  center.say("app", mine);
  const { pathname, search } = new URL(client.appUrl("pc-update"));
  const { status, version, problem } = await pcApp.upgrade(pathname + search);
  $("app-state").textContent =
    {
      none: "已是最新",
      ready: `新版 ${version} 已下载，重新打开就用上`,
      whole: `有新版 ${version}，这次要在 NAS 的“升级和下载 App”里重新下载电脑版`,
      stranger: `有新版 ${version}，但签名和以前的 NAS 不一样，请重新下载电脑版`
    }[status] || `现在查不到新版：${problem}`;
  if (status !== "ready") return;
  center.say("app", `新版 ${version}`);
  offerUpgrade(`电脑版 ${version} 已下载`, "重新打开", () => pcApp.restart());
}

function showUpgrade(newest) {
  if (pcApp) return upgradePc(state.client);
  const mine = phoneApp?.version?.() || "";
  document.querySelector('[data-tab="app"]').hidden = !mine;
  if (!mine) return;
  const news = Boolean(newest) && newerThan(newest, mine);
  $("app-version").textContent = `App 版本 ${mine}`;
  const crash = phoneApp.crash();
  $("app-state").textContent = (news ? `有新版 ${newest}` : "已是最新") + (crash ? `。上次意外退出：${crash}` : "");
  $("app-upgrade").hidden = !news;
  $("app-browser").hidden = !news || !phoneApp.upgradeInBrowser;
  $("app-report").textContent = phoneApp.upgradeReport();
  center.say("app", news ? `有新版 ${newest}` : mine);
  if (news) offerUpgrade(`App 有新版 ${newest}`, "升级", () => $("app-upgrade").click());
}

// Stays until it is done or put off for a day.
const LATER_KEY = "qmp.later";
let offered = null;
function offerUpgrade(text, label, go) {
  const [what, until] = (localStorage.getItem(LATER_KEY) || "|0").split("|");
  if (what === text && Date.now() < Number(until)) return;
  if (offered?.text !== text) $("upgrade-text").textContent = text;
  offered = { text, go };
  $("upgrade-go").textContent = label;
  $("upgrade-bar").hidden = false;
}
$("upgrade-go").addEventListener("click", () => offered.go());
$("upgrade-later").addEventListener("click", () => {
  localStorage.setItem(LATER_KEY, `${offered.text}|${Date.now() + 86_400_000}`);
  $("upgrade-bar").hidden = true;
});

function showTidy(tidy) {
  state.tidy = tidy || null;
  const { songs, named, nameless, doubles = 0, twins = 0, spare = 0, lossless: whole = 0 } = tidy?.report || {};
  $("tidy-status").hidden = !songs;
  $("doubles-setting").hidden = !doubles && !twins;
  $("doubles-more").hidden = !doubles || !state.admin || Boolean(phoneApp);
  $("doubles-text").textContent = `无损 ${number(whole)} 首；有无损又有有损的 ${number(twins)} 首；重复多余的 ${number(doubles)} 首，占 ${(spare / 1e9).toFixed(1)} GB。只是不列出，文件没有动。`;
  if (songs) {
    $("tidy-status").textContent =
      `曲库整理：从文件名认出 ${number(named)} 首的歌手，还有 ${number(nameless)} 首不知道歌手` + (doubles ? `，重复 ${number(doubles)} 首。` : "。");
  }
}

// Correcting what the tidying got wrong; for the administrator.
let editing = [];
let before = {};
const editValues = () => ({
  title: $("edit-song").value.trim(),
  artist: $("edit-artist").value.trim(),
  album: $("edit-album").value.trim(),
  style: $("edit-style").value,
  language: $("edit-language").value,
  kind: $("edit-kind").value
});
function openEdit(songs = targetSongs()) {
  editing = songs;
  const [song] = editing;
  const one = editing.length === 1;
  const same = (value) => (editing.every((item) => value(item) === value(song)) ? value(song) : "");
  $("edit-title").textContent = one ? "改歌曲信息" : `改 ${number(editing.length)} 首歌的信息`;
  $("edit-name").hidden = !one;
  $("edit-song").value = one ? song.title : "";
  $("edit-artist").value = same((item) => item.artists.join(" & "));
  $("edit-album").value = same((item) => item.album);
  const fill = (id, list, value) => {
    $(id).innerHTML = ["", ...list].map((name) => `<option value="${name}">${name || "不改"}</option>`).join("");
    $(id).value = value;
  };
  const choices = state.tidy || CHOICES;
  fill("edit-style", choices.styles, same((item) => item.genres[0] || ""));
  fill("edit-language", choices.languages, same((item) => item.language));
  fill("edit-kind", choices.kinds, same((item) => item.kind));
  const artist = same((item) => item.artists[0] || "");
  $("edit-whole-row").hidden = !artist;
  $("edit-whole-name").textContent = artist;
  $("edit-whole").checked = false;
  const online = same((item) => item.online || "");
  $("edit-online").hidden = !one || !online;
  $("edit-source").textContent = `专辑、年份等来自${online}`;
  before = editValues();
  $("edit-dialog").showModal();
}

async function saveEdit(values) {
  const buttons = $("edit-dialog").querySelectorAll("button");
  buttons.forEach((button) => (button.disabled = true));
  try {
    await state.client.editSongs(editing.map((song) => song.id), values);
    $("edit-dialog").close();
    clearSelection();
    await loadLibrary({ force: true });
    toast("已改好");
  } catch (error) {
    toast(errorMessage(error));
  } finally {
    buttons.forEach((button) => (button.disabled = false));
  }
}

function bindEdit() {
  $("edit-selection").addEventListener("click", () => openEdit());
  $("edit-cancel").addEventListener("click", () => $("edit-dialog").close());
  $("edit-reset").addEventListener("click", () => saveEdit({ reset: true, ...($("edit-whole").checked && { whole: true }) }));
  $("edit-wrong").addEventListener("click", async () => {
    try {
      await state.client.admin("online-no", { id: editing.map((song) => song.id) });
      $("edit-dialog").close();
      clearSelection();
      await loadLibrary({ force: true });
      toast("已去掉网上查到的信息，以后也不再用。");
    } catch (error) {
      toast(errorMessage(error));
    }
  });
  $("edit-form").addEventListener("submit", (event) => {
    event.preventDefault();
    // Only what was changed is fixed by hand; the rest keeps improving by itself.
    const changed = Object.entries(editValues()).filter(([key, value]) => value && value !== before[key]);
    const whole = $("edit-whole").checked && !$("edit-whole-row").hidden;
    if (whole) for (const key of ["style", "language"]) if (editValues()[key]) changed.push([key, editValues()[key]]);
    if (changed.length) saveEdit({ ...Object.fromEntries(changed), ...(whole && { whole }) });
    else $("edit-dialog").close();
  });
  const kept = localStorage.getItem("qmp.doubles");
  library.copies = { show: "all", hide: "two" }[kept] || kept || "two";
  $("copies").value = library.copies;
  $("copies").addEventListener("change", () => {
    library.copies = $("copies").value;
    localStorage.setItem("qmp.doubles", library.copies);
    refreshView();
  });
  $("doubles-list").addEventListener("click", async () => {
    try {
      const { list } = await state.client.admin("doubles");
      const cell = (value) => `"${String(value).replace(/"/g, '""').replace(/^[=+@-]/, "'$&")}"`;
      const rows = list.map((one) => [one.title, one.artist, one.file, `${one.rate}k`, (one.size / 1e6).toFixed(1), one.better, `${one.kept}k`]);
      const text = [["歌名", "歌手", "多余的文件", "码率", "大小 MB", "留下的文件", "码率"], ...rows].map((row) => row.map(cell).join(",")).join("\r\n");
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob(["\ufeff", text], { type: "text/csv" }));
      link.download = "重复的歌.csv";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    } catch (error) {
      toast(errorMessage(error));
    }
  });
}

// A new server has no account yet; the login page then creates it.
let firstTime = false;
async function askFirstTime() {
  try {
    const answer = await fetch("server/setup", { cache: "no-store" });
    firstTime = answer.ok && (await answer.json()).first === true;
  } catch {
    firstTime = false;
  }
  $("first-time").hidden = !firstTime;
  $("web-address").hidden = firstTime;
  $("login-submit").textContent = firstTime ? "创建账号" : "登录";
}

async function createAccount(username, password) {
  const answer = await fetch("server/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password })
  });
  if (!answer.ok) throw new Error((await answer.json()).error);
  firstTime = false;
}

async function login(event) {
  event.preventDefault();
  $("login-error").hidden = true;
  $("login-submit").disabled = true;
  try {
    if (installed) saveAddresses($("address-home").value, $("address-away").value);
    const server = installed ? window.location.origin : $("server-url").value.trim() || window.location.origin;
    const username = $("username").value.trim();
    if (firstTime) await createAccount(username, $("password").value);
    const client = new MixedClient({ baseUrl: server, username, password: $("password").value }, local);
    localStorage.setItem("qmp.server", server);
    localStorage.setItem("qmp.username", username);
    await client.ping();
    // From here on only the derived token is used; the password is dropped.
    const session = client.persistentToken();
    Object.assign(client, session, { password: undefined });
    if ($("remember-login").checked) {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ server, username, ...session }));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
    enter(client);
  } catch (error) {
    showLogin(errorMessage(error));
  } finally {
    $("login-submit").disabled = false;
  }
}

function saveAddresses(home, away) {
  const { error } = installed.setAddresses(home, away);
  if (error === "empty") throw new Error("请至少填一个 NAS 地址。");
  if (error) throw new Error(`${error === "home" ? "在家" : "在外面"}的地址不对，例如 192.168.1.10。`);
}

// Looks for the NAS in the home network and fills in its address; typing one
// always works too.
async function findNas(place) {
  const [field, button, text] = [place === "login" ? "address-home" : "edit-home", `${place}-find`, `${place}-found`].map($);
  if (button.disabled) return;
  const before = field.value;
  button.disabled = true;
  text.textContent = "正在家里的网络中查找…";
  let list = [];
  try {
    list = await installed.find();
  } catch {
    // nothing found
  }
  button.disabled = false;
  const plain = (address) => address.replace(/^http:\/\/(.*):18090$/, "$1");
  if (list.length > 1) {
    text.innerHTML = `找到 ${list.length} 台，选一台：${list
      .map((one) => `<button type="button" class="link" data-address="${escapeHtml(plain(one))}">${escapeHtml(plain(one))}</button>`)
      .join(" ")}`;
    return;
  }
  if (list.length && field.value === before) field.value = plain(list[0]); // not over what was typed meanwhile
  text.textContent = list.length ? `找到了：${plain(list[0])}` : "没找到。请连上家里的 Wi-Fi 再试，或直接填地址。";
}

function bindFind() {
  for (const place of ["login", "edit"]) {
    $(`${place}-find`).addEventListener("click", () => findNas(place));
    $(`${place}-found`).addEventListener("click", ({ target }) => {
      if (target.dataset.address) $(place === "login" ? "address-home" : "edit-home").value = target.dataset.address;
    });
  }
}

// Without a NAS: only the music on this device.
function enterAlone() {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ alone: true }));
  enter(new MixedClient({ baseUrl: window.location.origin, username: "" }, local, true));
  local.open().then(() => local.busy).then(() => {
    if (local.size || !state.client?.alone || $("menu").open) return;
    $("open-menu").click();
    center.show("local");
  });
}

async function resume(session) {
  if (session.alone) return enterAlone();
  const client = new MixedClient({ baseUrl: session.server, ...session }, local);
  enter(client); // the saved list shows at once, also without the NAS
  try {
    await client.ping();
  } catch (error) {
    if (unreachable(error) || client !== state.client) return;
    leave();
    // A rejected token (password changed) must not be tried again.
    showLogin(`自动登录失败：${errorMessage(error)}`);
  }
}

// Back to the login page. What is stored on this device stays.
function leave() {
  localStorage.removeItem(SESSION_KEY);
  $("menu").close();
  $("queue-panel").hidden = true;
  player.reset();
  if (phoneApp) player.logout();
  state.client = player.client = null;
  state.filters = emptyFilters();
  Object.assign(state, { wall: "", inside: false, trail: [], many: null });
  state.selected.clear();
  state.picking = false;
  $("search").value = "";
  state.nas = [];
  state.marks = null;
  showFollow(null);
  library.setSongs([]);
  library.stamp = "";
  playlists.close();
  home.reset();
  openPanel(false);
}

function logout() {
  const { alone } = state.client;
  leave();
  if (alone) return showLogin(); // there is nothing of a NAS to delete
  localStorage.removeItem(POSITION_KEY);
  cache.clear();
  history.clear();
  saved.clear();
  showLogin();
  $("password").focus();
}

// --- wiring

function bindList() {
  $("song-list").addEventListener("click", (event) => {
    const control = event.target.closest("[data-act]");
    const index = Number(event.target.closest("[data-i]")?.dataset.i);
    if (!control) return;
    const action = control.dataset.act;
    if (action === "tick" || (state.picking && action !== "star" && action !== "menu")) tick(index, event.shiftKey);
    else if (action === "play") player.play(state.view, index);
    else if (action === "menu") {
      const song = state.view[index];
      openSongMenu(song, [song.artist, qualityText(song), formatTime(song.duration)].filter(Boolean).join(" · "));
    } else if (action === "star") star([state.view[index]], !state.view[index].starred);
    else {
      const { facet, value } = control.dataset;
      if (facet === "artist" || facet === "album") return openOne(facet, [value]);
      state.facet = SORTS.includes(facet) ? "sorts" : facet;
      state.filters[facet].clear();
      chooseFacet(facet, value);
    }
  });

  $("select-all").addEventListener("change", toggleAll);
  $("select-mode").addEventListener("click", () => {
    if (state.picking) clearSelection();
    else {
      state.picking = true;
      renderToolbar();
    }
  });
  $("pager").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    const { page } = button.dataset;
    const step = button.id === "page-on" ? 1 : -1;
    showListPage(page === undefined ? state.listPage + step : Number(page));
  });
  $("page-size").addEventListener("change", () => {
    const first = state.listPage * state.pageSize;
    state.pageSize = Number($("page-size").value);
    localStorage.setItem("qmp.page-size", state.pageSize);
    showListPage(Math.floor(first / state.pageSize));
  });
  $("play-list").addEventListener("click", () => {
    player.shuffle = false;
    player.play(targetSongs());
    renderControls();
  });
  $("shuffle-list").addEventListener("click", () => player.playShuffled(targetSongs()));
  $("add-queue").addEventListener("click", () => {
    const songs = targetSongs();
    player.add(songs);
    toast(`已加入队列 ${number(songs.length)} 首`);
    clearSelection();
  });
  $("play-next").addEventListener("click", () => {
    const songs = targetSongs();
    player.add(songs, { next: true });
    toast(`接下来播放 ${number(songs.length)} 首`);
    clearSelection();
  });
  $("star-selection").addEventListener("click", () => {
    const songs = targetSongs();
    star(songs, !songs.every((song) => song.starred));
    clearSelection();
  });

  const sortBy = (key) => {
    state.descending = key === state.sort ? !state.descending : false;
    state.sort = key;
    refreshView();
  };
  $("sort").addEventListener("change", () => sortBy($("sort").value));
  document.querySelectorAll("[data-sort]").forEach((button) =>
    button.addEventListener("click", () => sortBy(button.dataset.sort))
  );

  let typing;
  $("search").addEventListener("input", () => {
    clearTimeout(typing);
    // At once: later it would undo a tap on another page.
    if (state.page !== "songs") {
      closeList(); // from another page, search means all songs
      FACETS.forEach((name) => state.filters[name].clear());
      showView("songs");
    }
    if (state.wall) { // it looks for songs
      Object.assign(state, { wall: "", inside: false, trail: [] });
      refreshView();
    }
    typing = setTimeout(() => {
      state.filters.text = $("search").value;
      refreshView();
    }, 120);
  });
}

function bindFacets() {
  document.querySelectorAll("#facet-tabs [data-facet]").forEach((button) =>
    button.addEventListener("click", () => {
      const page = button.dataset.facet;
      if (page === "artist" || page === "album") return showWall(page);
      const same = state.facet === button.dataset.facet;
      if (!state.facet && !state.stack) for (const name of ["artist", "album"]) state.filters[name].clear();
      Object.assign(state, { wall: "", inside: false, trail: [] });
      refreshView();
      state.facet = button.dataset.facet;
      $("facet-search").value = "";
      if (phone.matches && page !== "sorts") openPanel(!(same && panelOpen()));
      else renderFacets({ keepScroll: false });
    })
  );
  const setStack = (on) => {
    state.stack = on;
    localStorage.setItem(STACK_KEY, on ? "1" : "");
    renderFacets();
  };
  $("facet-stack").addEventListener("click", () => {
    setStack(!state.stack);
    toast(state.stack ? "几类条件要同时满足，越选越少。" : "换一类就重新选。");
  });
  const showEvery = () => {
    closeList();
    state.filters = emptyFilters();
    $("search").value = "";
    Object.assign(state, { letter: "", trail: [], openSort: "" });
    if (panelOpen()) openPanel(false);
    refreshView();
  };
  $("sort-bar").addEventListener("click", (event) => {
    const { every, open, off } = event.target.closest("button")?.dataset || {};
    if (every !== undefined) showEvery();
    else if (off) {
      state.filters[off].clear();
      refreshView();
    } else if (open) {
      state.openSort = state.openSort === open ? "" : open;
      renderSortBar();
    }
  });
  $("sort-more").addEventListener("click", (event) => {
    const { facet, value, more } = event.target.closest("button")?.dataset || {};
    if (more) {
      wide.add(more);
      renderSortBar();
    } else if (facet) chooseFacet(facet, value, { add: true });
  });
  $("sort-more").addEventListener("change", (event) => setStack(event.target.checked));
  $("sorts").addEventListener("click", (event) => {
    const { facet, value, more } = event.target.closest("button")?.dataset || {};
    if (event.target.closest("#show-all")) showEvery();
    else if (more) {
      wide.add(more);
      renderSorts();
    } else if (facet) chooseFacet(facet, value, { add: true });
  });
  $("facet-search").addEventListener("input", () => renderFacets({ keepScroll: false }));
  $("facet-done").addEventListener("click", () => openPanel(false));
  $("scrim").addEventListener("click", () => openPanel(false));
  phone.addEventListener("change", () => {
    openPanel(false);
    renderToolbar();
    renderFilters();
  });
  $("facet-list").addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    const entry = facetList.items[event.target.closest("[data-i]")?.dataset.i];
    if (!action || !entry) return;
    const add = action === "tick" || event.ctrlKey || event.metaKey;
    chooseFacet(state.facet, entry.value, { add });
    // One tap on a name is the whole job on a phone.
    if (!add && phone.matches) openPanel(false);
  });
  $("active-filters").addEventListener("click", (event) => {
    const chip = event.target.closest("button");
    if (!chip) return;
    if ("clear" in chip.dataset) {
      FACETS.forEach((name) => state.filters[name].clear());
      state.letter = "";
      state.trail = [];
      closeList();
    } else if ("list" in chip.dataset) closeList();
    else state.filters[chip.dataset.facet].delete(chip.dataset.value);
    refreshView();
  });
}

const center = createCenter({
  $,
  state,
  toast,
  number,
  escapeHtml,
  errorMessage,
  reload: () => loadLibrary({ force: true }),
  pausePlayer: () => player.playing && player.toggle(),
  // The old token no longer works after a change of the own password.
  newPassword(password) {
    const { username, baseUrl } = state.client;
    const session = new SubsonicClient({ baseUrl: baseUrl.origin, username, password }).persistentToken();
    Object.assign(state.client, session);
    if (localStorage.getItem(SESSION_KEY)) {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ server: baseUrl.origin, username, ...session }));
    }
  }
});

// --- equalizer

const webEqualizer = phoneApp ? null : new WebEqualizer($("audio"));
const loudness = phoneApp ? null : new Loudness(player, () => setVolume());
const canSetVolume = Boolean(phoneApp) || volumeWorks();
function setVolume() {
  if (phoneApp) return;
  const level = loudness.level;
  player.audio.volume = Number($("volume").value) * (canSetVolume ? level : 1) * player.entering;
  if (!canSetVolume) webEqualizer.setLevel(level);
}

// Two songs at once need two volumes, which iPhones do not allow.
function bindFade() {
  const tell = (seconds) => {
    if (phoneApp) phoneApp.setFade?.(seconds);
    else player.fade = seconds;
  };
  const able = phoneApp ? Boolean(phoneApp.setFade) : canSetVolume && !SAFARI;
  $("fade-setting").hidden = !able;
  $("fade").value = able ? localStorage.getItem(FADE_KEY) || "0" : "0";
  $("fade").addEventListener("change", () => {
    localStorage.setItem(FADE_KEY, $("fade").value);
    tell(Number($("fade").value));
  });
  player.addEventListener("swap", () => webEqualizer?.follow(player.audio));
  player.addEventListener("volume", setVolume);
  tell(Number($("fade").value));
}

function bindEven() {
  const tell = (on) => (phoneApp ? phoneApp.setEven?.(on) : loudness.set(on));
  $("even").checked = localStorage.getItem(EVEN_KEY) !== "off";
  $("even-setting").hidden = Boolean(phoneApp) && !phoneApp.setEven; // an app from before 0.9.22
  if (!canSetVolume) $("even-hint").textContent = "iPhone 上要同时打开下面的“音效”才有用";
  $("even").addEventListener("change", () => {
    localStorage.setItem(EVEN_KEY, $("even").checked ? "on" : "off");
    tell($("even").checked);
  });
  if (phoneApp) tell($("even").checked);
}

// Surround sound as two channels: the NAS mixes it.
function bindStereo() {
  const tell = (on) => {
    player.stereo = on;
    phoneApp?.setStereo?.(on);
  };
  $("stereo").checked = localStorage.getItem(STEREO_KEY) === "on";
  $("stereo-setting").hidden = Boolean(phoneApp) && !phoneApp.setStereo; // an app from before 0.9.25
  $("stereo").addEventListener("change", () => {
    localStorage.setItem(STEREO_KEY, $("stereo").checked ? "on" : "off");
    player.dropAhead?.();
    tell($("stereo").checked);
  });
  tell($("stereo").checked);
}

function bindEqualizer() {
  let now = readEqualizer();
  const signed = (gain) => (gain > 0 ? `+${gain}` : String(gain));
  const send = () => {
    if (phoneApp) return phoneApp.setEqualizer?.(now.on ? now.gains : []);
    if (!webEqualizer.set(now)) {
      now.on = false;
      toast("这个浏览器不能调音效。");
    }
  };
  const render = () => {
    const name = Object.keys(PRESETS).find((key) => PRESETS[key].every((gain, i) => gain === now.gains[i]));
    $("eq-on").checked = now.on;
    $("now-sound").textContent = now.on ? name || "自己调的" : "关";
    $("eq-presets").innerHTML = Object.keys(PRESETS).map((key) => `<button type="button" class="button" data-preset="${key}" aria-pressed="${key === name}">${key}</button>`).join("");
    $("eq-bands").innerHTML = BANDS.map((band, i) =>
      `<label><span>${band < 1000 ? band : `${band / 1000}k`}</span><input type="range" min="${-RANGE}" max="${RANGE}" step="1" value="${now.gains[i]}" data-band="${i}" aria-label="${band} 赫兹" /><output>${signed(now.gains[i])}</output></label>`
    ).join("");
  };
  const change = (next) => {
    now = { ...now, ...next };
    send();
    keepEqualizer(now);
    $("eq-on").checked = now.on;
  };
  $("eq-on").addEventListener("change", () => (change({ on: $("eq-on").checked }), render()));
  $("eq-presets").addEventListener("click", (event) => {
    const key = event.target.closest("[data-preset]")?.dataset.preset;
    if (key) (change({ on: true, gains: PRESETS[key] }), render());
  });
  $("eq-bands").addEventListener("input", (event) => {
    const gains = [...now.gains];
    gains[event.target.dataset.band] = Number(event.target.value);
    event.target.nextElementSibling.textContent = signed(Number(event.target.value));
    change({ on: true, gains });
  });
  $("eq-bands").addEventListener("change", render);
  $("eq-open").addEventListener("click", () => {
    $("open-menu").click();
    center.show("sound");
  });
  render();
  if (!now.on) return;
  if (phoneApp) send();
  else player.audio.addEventListener("play", send, { once: true }); // sound needs a tap first
}

function bindEink() {
  const render = () => {
    $("eink").value = eink.mode;
    $("eink-size").value = String(eink.size);
    $("eink-size-setting").hidden = $("wipe").hidden = !eink.on;
    center.say("look", eink.on ? "墨水屏" : "");
    $("eink-hint").textContent = eink.detected ? "认出这是墨水屏" : "黑白、无动画、大字，列表一划翻一页";
  };
  const change = () => {
    eink.set($("eink").value, Number($("eink-size").value));
    render();
    refreshView({ keepScroll: true });
    if (player.current) renderTime();
  };
  $("eink").addEventListener("change", change);
  $("eink-size").addEventListener("change", change);
  $("wipe").addEventListener("click", wipe);
  render();
}

function bindMenu() {
  for (const id of ["app-browse", "upgrade-browse"]) $(id).addEventListener("click", () => phoneApp.upgradeInBrowser());
  $("app-allow").addEventListener("click", () => phoneApp.allowUpgrade());
  $("app-upgrade").addEventListener("click", async () => {
    const say = (text) => ($("app-state").textContent = $("upgrade-text").textContent = text);
    $("app-upgrade").disabled = $("upgrade-go").disabled = true;
    say("正在准备…");
    try {
      const { sum } = await state.client.app("android");
      if (!sum) throw new Error("NAS 现在下载不到新版，过一会儿再试。");
      phoneApp.upgrade(sum);
    } catch (error) {
      say(errorMessage(error));
    }
    $("app-upgrade").disabled = $("upgrade-go").disabled = false;
  });
  player.addEventListener("upgrade", ({ detail }) => {
    $("app-state").textContent = $("upgrade-text").textContent = {
      loading: `已下载 ${detail.percent}%`,
      installing: "下载好了，正在安装，装好后请重新打开",
      ready: "请在弹出的窗口点“安装”；问到时允许 QNAP Music 安装应用。没弹出来就用浏览器下载",
      refused: "系统还没允许 QNAP Music 安装应用。点“去允许”，打开后回来会接着装",
      nopage: "这台设备没有允许安装的那一页，请用浏览器下载",
      stopped: "没有安装，想装时再点“升级”",
      space: "存储空间不够，装不下",
      signature: "这个 App 不是从你的 NAS 装的，要先卸载再装",
      blocked: "系统的安装窗口打不开，请用浏览器下载",
      browser: "已交给浏览器，下载好了点开它安装",
      nobrowser: "这台设备没有浏览器，请用电脑打开播放器网页，下载安卓 App 后拷过来安装",
      failed: "没有成功，请再试一次，或用浏览器下载"
    }[detail.status];
    if (offered) {
      const refused = detail.status === "refused";
      $("upgrade-go").textContent = refused ? "去允许" : "升级";
      offered.go = refused ? () => phoneApp.allowUpgrade() : () => $("app-upgrade").click();
    }
    if (["ready", "refused", "nopage", "blocked", "failed"].includes(detail.status)) $("upgrade-browse").hidden = !phoneApp?.upgradeInBrowser;
  });
  player.quality = localStorage.getItem(QUALITY_KEY) || "auto";
  $("quality").value = player.quality;
  const sayQuality = () => center.say("play", $("quality").selectedOptions[0]?.textContent.replace(/（.*/, ""));
  sayQuality();
  $("endless").checked = localStorage.getItem(ENDLESS_KEY) !== "off";
  $("endless").addEventListener("change", () => localStorage.setItem(ENDLESS_KEY, $("endless").checked ? "on" : "off"));
  $("quality").addEventListener("change", () => {
    player.quality = $("quality").value;
    localStorage.setItem(QUALITY_KEY, player.quality);
    sayQuality();
    toast("从下一首开始生效。");
  });
  $("open-menu").addEventListener("click", () => {
    $("library-status").textContent = `共 ${number(library.songs.length)} 首歌曲`;
    const { alone } = state.client;
    $("account").textContent = alone ? "没有连 NAS，只听本机的歌" : state.client.username;
    const row = (name) => document.querySelector(`[data-tab="${name}"]`);
    row("saved").hidden = alone;
    row("address").hidden = alone || !installed;
    $("refresh").hidden = alone && !deviceFiles;
    renderSaved();
    renderLocal();
    center.open();
    $("menu").showModal();
  });
  $("refresh").addEventListener("click", refreshLibrary);
  $("logout").addEventListener("click", logout);
}

// Closes whatever is open; false when there is nothing left to close.
function goBack() {
  if ($("menu").open) center.back() || $("menu").close();
  else if ($("edit-dialog").open) $("edit-dialog").close();
  else if ($("stopped-dialog").open) $("stopped-dialog").close();
  else if ($("name-dialog").open) $("name-dialog").close();
  else if ($("pick-dialog").open) $("pick-dialog").close();
  else if (document.querySelector("dialog[open]")) document.querySelector("dialog[open]").close();
  else if (document.querySelector("details.drop[open]")) document.querySelector("details.drop[open]").open = false;
  else if (panelOpen()) openPanel(false);
  else if (state.openSort && $("queue-panel").hidden && !playerOpen()) {
    state.openSort = "";
    renderSortBar();
  } else if (!$("queue-panel").hidden) showQueue(false);
  else if (playerOpen()) openPlayer(false);
  else if (state.picking) clearSelection();
  else if (state.page === "songs" && state.many) {
    state.many = null;
    renderWall();
  } else if (state.page === "songs" && (state.trail.length || (opened() && !state.facet))) stepBack();
  else if (state.filters.list) {
    const from = state.filters.list.playlist || state.filters.list.fixed ? "lists" : "home";
    closeList();
    refreshView();
    showView(from);
  } else return false;
  return true;
}

// Parts that exist only in the phone and PC apps: two NAS addresses and auto-play.
function bindInstalled() {
  if (!installed) return;
  for (const id of ["nas-addresses", "autoplay-setting"]) $(id).hidden = false;
  $("web-address").hidden = true;
  // Starting the music by itself again would only stop the app again.
  const stopped = phoneApp?.stopped();
  if (stopped) {
    player.wary = true;
    $("stopped-text").textContent = stopped;
    if (!phoneApp.told()) $("stopped-dialog").showModal();
  }
  $("volume").hidden = Boolean(phoneApp); // the phone's own volume keys

  const render = (network) => {
    const text = (address, ms, name) =>
      !address ? "没有填" : `${network.active === name ? "使用中 · " : ""}${ms >= 0 ? `${ms} 毫秒` : ms === undefined ? "检测中" : "连不上"}`;
    $("route-home").textContent = text(network.home, network.homeMs, "home");
    $("route-away").textContent = text(network.away, network.awayMs, "away");
    $("route").hidden = Boolean(state.client?.alone);
    $("route").textContent = { home: "在家", away: "Tailscale", none: "未连接" }[network.active];
    center.say("address", $("route").textContent);
  };
  const network = installed.network();
  $("address-home").value = $("edit-home").value = network.home;
  $("address-away").value = $("edit-away").value = network.away;
  render(network);
  if (pcApp) {
    player.away = network.active === "away";
    pcApp.onNetwork((now) => {
      player.away = now.active === "away";
      player.emit("network", now);
    });
  }
  player.addEventListener("network", ({ detail }) => {
    render(detail);
    if (!state.client || state.client.alone) return;
    if (detail.active === "none") showOffline(true);
    else if (!$("offline").hidden) loadLibrary();
  });

  $("autoplay").checked = localStorage.getItem(AUTOPLAY_KEY) !== "off";
  $("autoplay").addEventListener("change", () =>
    localStorage.setItem(AUTOPLAY_KEY, $("autoplay").checked ? "on" : "off")
  );
  $("route-check").addEventListener("click", () => {
    $("route-home").textContent = $("route-away").textContent = "检测中";
    installed.recheck();
  });
  $("route-tailscale").addEventListener("click", () => installed.openTailscale());
  $("offline-tailscale").addEventListener("click", () => installed.openTailscale());
  $("route-edit").addEventListener("click", () => ($("route-form").hidden = !$("route-form").hidden));
  $("route-form").addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      saveAddresses($("edit-home").value, $("edit-away").value);
      $("route-form").hidden = true;
      installed.recheck();
    } catch (error) {
      toast(error.message);
    }
  });
  bindFind();
  window.qnapBack = goBack;
}

function bindKeys() {
  document.addEventListener("keydown", (event) => {
    if (!state.client || $("menu").open) return;
    if (event.key === "Escape") {
      goBack();
      return;
    }
    const target = event.target;
    if (target.matches("input:not([type=checkbox]), select, textarea")) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      if (!$("select-all").checked) toggleAll();
    } else if (event.key === " " && !target.matches("button, input")) {
      event.preventDefault();
      player.toggle();
    } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && player.current && !document.querySelector("dialog[open]")) {
      event.preventDefault();
      const step = event.key === "ArrowRight" ? 1 : -1;
      if (!event.ctrlKey && !event.metaKey) player.seek(player.position + 5 * step);
      else if (step > 0) player.next();
      else player.previous();
    } else if (event.key === "/") {
      event.preventDefault();
      $("search").focus();
    }
  });
}

$("server-url").value = localStorage.getItem("qmp.server") || window.location.origin;
$("username").value = localStorage.getItem("qmp.username") || "";
$("login-form").addEventListener("submit", login);
bindPages();
bindEdit();
bindPlayer();
bindList();
bindFacets();
bindWall();
bindMenu();
bindEink();
bindEqualizer();
bindSaved();
bindLocal();
bindInstalled();
bindFollow();
bindEven();
bindStereo();
bindFade();
bindKeys();
$("offline-retry").addEventListener("click", () => loadLibrary());

const session = savedSession();
if (session) resume(session);
else showLogin();

// The app may stay open for days as well.
if (phoneApp) {
  let asked = Date.now();
  const look = async () => {
    if (document.hidden || !state.client || state.client.alone || Date.now() - asked < 30 * 60_000) return;
    asked = Date.now();
    const server = await state.client.serverStatus().catch(() => null);
    if (server) showUpgrade(server.newer);
  };
  document.addEventListener("visibilitychange", look);
  setInterval(look, 10 * 60_000);
}

// A page may stay open for days while the NAS brings itself up to date.
if (!installed) {
  let first = "";
  let touched = 0; // just opened: the newer page may come at once
  let looking = false;
  const newPage = () => {
    const idle = Date.now() - touched > 5 * 60_000 && !player.playing && !state.picking && !document.querySelector("dialog[open]");
    if (idle && savedSession()) return location.reload();
    offerUpgrade("播放器升级了，刷新后用上新版，播放列表会留着。", "刷新", () => location.reload());
  };
  const look = async () => {
    if (looking || document.hidden) return;
    looking = true;
    try {
      const now = (await fetch("./", { method: "HEAD", cache: "no-store" })).headers.get("X-Version");
      first ||= now || "";
      if (now && now !== first) newPage();
    } catch {
      // the NAS cannot be reached; there is another time
    }
    looking = false;
  };
  for (const kind of ["pointerdown", "keydown"]) document.addEventListener(kind, () => (touched = Date.now()), true);
  document.addEventListener("visibilitychange", look);
  setInterval(look, 10 * 60_000);
  look();
  navigator.serviceWorker?.addEventListener("message", (event) => event.data === "updated" && newPage());
}
if (!installed && "serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}
if (md5("a") !== "0cc175b9c0f1b6a831c399e269772661") console.error("MD5 self-test failed");
