// The start page with suggestions, and the page with playlists. Both only pick
// songs; showing, selecting and playing them is the song list's job (app.js).

import { isLocal } from "./local.js";
import { TODAY } from "./playlists.js";
import { Taste, daily, fromWish, fromWords, shelves } from "./recommend.js";

const $ = (id) => document.getElementById(id);
const localDate = () => {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
};

// ui: { escapeHtml, icon, number, toast, errorMessage, open(list), play(list), cover(song, size), online() }
export function createHome({ state, library, playlists, ui }) {
  const { escapeHtml, icon, number } = ui;
  let shown = []; // the lists behind the cards
  let taste = null;
  let drawnFor = ""; // library and day the suggestions were made for
  let today = [];

  const currentTaste = () => {
    if (!taste || taste.songs !== library.music || Date.now() - taste.now > 600_000) taste = new Taste(library.music);
    return taste;
  };

  const covers = (songs, count) => {
    const found = new Map();
    for (const song of songs) {
      if (song.coverArt && !found.has(song.albumId)) found.set(song.albumId, song);
      if (found.size === count) break;
    }
    const images = [...found.values()].map((song) => `<img src="${escapeHtml(ui.cover(song, 300))}" alt="" loading="lazy" />`);
    return images.length < count ? images.slice(0, 1).join("") : images.join("");
  };

  const reason = () => {
    const names = currentTaste().topArtists(2);
    return names.length ? `因为你爱听${names.join("、")}` : "多听、多点收藏，推荐会越来越合口味";
  };

  const card = (list, i) => `<article class="card" data-i="${i}">
    <button type="button" class="cover" data-act="open" aria-label="打开${escapeHtml(list.name)}">${covers(list.songs, 1)}</button>
    <button type="button" class="icon play small" data-act="play" aria-label="播放${escapeHtml(list.name)}">${icon("play")}</button>
    <button type="button" class="title" data-act="open"><b>${escapeHtml(list.name)}</b><small>${escapeHtml(list.detail)}</small></button>
  </article>`;

  // --- start page

  function renderHome() {
    if ($("home-view").hidden) return;
    const hour = new Date().getHours();
    $("greeting").textContent = hour < 5 ? "夜深了" : hour < 11 ? "早上好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : "晚上好";
    if (!library.songs.length) return;
    const key = `${localDate()}|${library.stamp}|${library.songs.length}`;
    if (key === drawnFor) return;
    drawnFor = key;
    const seed = `${localDate()}|${state.client.username}`;
    const stored = playlists.all.find((list) => playlists.isToday(list) && list.comment.endsWith(localDate()));
    today = stored?.songs.length ? stored.songs : daily(currentTaste(), seed);
    shown = [{ name: TODAY, detail: reason(), songs: today }, ...shelves(currentTaste(), seed)];
    $("today").innerHTML = `<div class="mosaic">${covers(today, 4)}</div>
      <div class="today-text"><h2>${TODAY}</h2><p>${escapeHtml(shown[0].detail)}</p>
        <div class="today-actions">
          <button type="button" class="button primary" data-act="play">${icon("play")}播放</button>
          <button type="button" class="button" data-act="open">看 ${number(today.length)} 首</button>
        </div></div>`;
    $("today").hidden = false;
    $("shelves").innerHTML = shown.slice(1).map((list, i) => card(list, i + 1)).join("");
  }

  // Once a day the list goes to the NAS, so the phone, PC and watch agree.
  async function shareToday() {
    if (!library.songs.length || !library.stamp || state.client.alone) return;
    const choose = () => daily(currentTaste(), `${localDate()}|${state.client.username}`).filter((song) => !isLocal(song.id));
    const songs = await playlists.today(localDate(), choose);
    if (songs.map((song) => song.id).join() === today.map((song) => song.id).join()) return;
    drawnFor = "";
    renderHome();
  }

  $("home-view").addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    if (!action) return;
    const list = shown[event.target.closest("[data-i]")?.dataset.i || 0];
    if (action === "play") ui.play(list);
    if (action === "open") ui.open(list);
  });

  $("ask-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const text = $("ask").value.trim();
    if (!text) return;
    let { songs, said, missing } = fromWords(currentTaste(), text);
    // The AI service is only asked about what the rules do not understand.
    if (missing.length && state.ai) {
      $("ask").setAttribute("aria-busy", "true");
      try {
        const wish = fromWish(currentTaste(), await state.client.wish(text));
        if (wish.songs.length) ({ songs, said, missing } = { ...wish, missing: [] });
      } catch {
        // the rules' answer is still there
      } finally {
        $("ask").removeAttribute("aria-busy");
      }
    }
    if (!songs.length) {
      ui.toast(missing.length ? `曲库里没找到和“${missing.join("、")}”有关的歌。` : "没有符合条件的歌，换个说法试试。");
      return;
    }
    $("ask").blur();
    if (missing.length) ui.toast(`没听懂“${missing.join("、")}”，按其他条件挑的。`);
    ui.open({ name: said.join(" · ") || text, songs });
  });

  // --- playlists

  // Always on top; filled with what is marked at that moment.
  const fixed = [
    { name: "我的收藏", mark: "heart", pick: (song) => song.starred, fixed: true },
    { name: "不想听的", mark: "block", pick: (song) => song.rating === 1, fixed: true }
  ];
  const marked = (list) => library.songs.filter(list.pick);
  function renderLists() {
    if ($("lists-view").hidden) return;
    const lists = playlists.own;
    $("fixed-lists").innerHTML = fixed
      .map(
        (list, i) => `<article class="list-row" data-i="${i}">
          <button type="button" class="cover sign" data-act="open" tabindex="-1" aria-hidden="true">${icon(list.mark)}</button>
          <button type="button" class="title" data-act="open"><b>${list.name}</b><small>${number(marked(list).length)} 首</small></button>
          ${i ? "" : `<button type="button" class="icon" data-act="play" aria-label="播放${list.name}">${icon("play")}</button>`}
        </article>`
      )
      .join("");
    $("lists-empty").hidden = lists.length > 0;
    $("lists").innerHTML = lists
      .map((list, i) => {
        const minutes = Math.round(list.songs.reduce((sum, song) => sum + song.duration, 0) / 60);
        return `<article class="list-row" data-i="${i}">
          <button type="button" class="cover" data-act="open" tabindex="-1" aria-hidden="true">${covers(list.songs, 1)}</button>
          <button type="button" class="title" data-act="open"><b>${escapeHtml(list.name)}</b><small>${list.device && !state.client.alone ? "只在本机 · " : ""}${number(list.songs.length)} 首 · ${number(minutes)} 分钟</small></button>
          <button type="button" class="icon" data-act="play" aria-label="播放${escapeHtml(list.name)}">${icon("play")}</button>
          ${list.readonly ? "" : `<button type="button" class="icon" data-act="edit" aria-label="修改${escapeHtml(list.name)}">${icon("edit")}</button>`}
        </article>`;
      })
      .join("");
  }

  $("fixed-lists").addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    if (!action) return;
    const kind = fixed[event.target.closest("[data-i]").dataset.i];
    const list = { ...kind, songs: marked(kind) };
    if (!list.songs.length) return ui.toast(list.mark === "heart" ? "点歌曲旁边的心形就能收藏。" : "播放页的“更多”里可以标记不想听。");
    if (action === "play") ui.play(list);
    else ui.open(list);
  });

  $("lists").addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    const list = playlists.own[event.target.closest("[data-i]")?.dataset.i];
    if (!action || !list) return;
    if (action === "play" && list.songs.length) ui.play({ ...list, playlist: list });
    if (action === "open") ui.open({ ...list, playlist: list });
    if (action === "edit") editName(list);
  });
  $("new-list").addEventListener("click", () => editName(null, []));

  // --- naming, for new and existing playlists

  let editing = null;
  function editName(list, songs, suggestion = "") {
    editing = { list, songs };
    $("name-title").textContent = list ? "修改歌单" : "新建歌单";
    $("list-name").value = list?.name || suggestion;
    $("list-delete").hidden = !list;
    $("list-delete").textContent = "删除歌单";
    $("name-dialog").showModal();
    $("list-name").select();
  }

  async function run(action, done) {
    try {
      await action();
      if (done) ui.toast(done);
      return true;
    } catch (error) {
      ui.toast(ui.errorMessage(error));
      return false;
    }
  }

  $("name-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $("list-name").value.trim();
    if (!name) return;
    const { list, songs } = editing;
    $("name-dialog").close();
    if (list) await run(() => playlists.rename(list, name), "已改名");
    else await run(() => playlists.create(name, songs), songs.length ? `已存成歌单“${name}”，${number(songs.length)} 首` : "歌单已建好");
  });
  $("name-cancel").addEventListener("click", () => $("name-dialog").close());
  $("list-delete").addEventListener("click", async () => {
    if ($("list-delete").textContent === "删除歌单") {
      $("list-delete").textContent = "确定删除";
      return;
    }
    $("name-dialog").close();
    await run(() => playlists.remove(editing.list), "歌单已删除，歌还在曲库里。");
  });

  // --- adding songs to a playlist

  let adding = [];
  function addTo(songs) {
    adding = songs;
    const lists = playlists.own.filter((list) => !list.readonly);
    if (!lists.length) return editName(null, songs);
    $("pick-title").textContent = `把 ${number(songs.length)} 首加到`;
    $("pick-lists").innerHTML = lists
      .map((list) => `<button type="button" data-id="${escapeHtml(list.id)}"><b>${escapeHtml(list.name)}</b><small>${number(list.songs.length)} 首</small></button>`)
      .join("");
    $("pick-dialog").showModal();
  }
  $("pick-lists").addEventListener("click", async (event) => {
    const id = event.target.closest("[data-id]")?.dataset.id;
    const list = playlists.all.find((item) => item.id === id);
    if (!list) return;
    $("pick-dialog").close();
    let added = 0;
    if (await run(async () => (added = await playlists.add(list, adding)))) {
      ui.toast(added ? `已加到“${list.name}” ${number(added)} 首` : `“${list.name}”里已经有了`);
    }
  });
  $("pick-new").addEventListener("click", () => {
    $("pick-dialog").close();
    editName(null, adding);
  });
  $("pick-cancel").addEventListener("click", () => $("pick-dialog").close());

  playlists.addEventListener("change", renderLists);

  return {
    render() {
      renderHome();
      renderLists();
    },
    renew() {
      taste = null;
      drawnFor = "";
      renderHome();
    },
    reset() {
      taste = null;
      drawnFor = "";
      shown = [];
      $("today").hidden = true;
      $("shelves").innerHTML = "";
    },
    taste: currentTaste,
    shareToday,
    addTo,
    saveAs: (name, songs) => editName(null, songs, name),
    run
  };
}
