// The start page with suggestions, and the page with playlists. Both only pick
// songs; showing, selecting and playing them is the song list's job (app.js).

import { isLocal } from "./local.js";
import { makeMixes, weekOf } from "./mixes.js";
import { findSongs } from "./import.js";
import { TODAY } from "./playlists.js";
import { PER_LIST, Taste, allowed, daily, fromWish, fromWords, more, portrait, proposals, shelves, similar } from "./recommend.js";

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
  let smart = { key: "", lists: [] }; // what the AI service made for today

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
    const images = [...found.values()].map((song) => ui.cover(song, 300));
    return images.length < count ? images.slice(0, 1).join("") : images.join("");
  };

  const reason = () => {
    // Those of today's list, so it is not always the same two.
    const liked = new Set(currentTaste().topArtists(30));
    const names = [...new Set(today.flatMap((song) => song.artists))].filter((name) => liked.has(name)).slice(0, 2);
    return names.length ? `因为你爱听${names.join("、")}` : "多听、多点收藏，推荐会越来越合口味";
  };

  const card = (list, i) => `<article class="card" data-i="${i}">
    <button type="button" class="cover" data-act="open" aria-label="打开${escapeHtml(list.name)}">${covers(list.songs, 1)}</button>
    <button type="button" class="icon play small" data-act="play" aria-label="播放${escapeHtml(list.name)}">${icon("play")}</button>
    <button type="button" class="title" data-act="open"><b>${escapeHtml(list.name)}</b><small>${escapeHtml(list.detail)}</small></button>
  </article>`;

  // --- the AI service, when the owner of the NAS has set one up

  // Lets it choose from songs that the rules found; [] when it cannot.
  async function choose(kind, songs, { wait = 60, ...params } = {}) {
    const { client } = state;
    songs = songs.filter((song) => !isLocal(song.id)).slice(0, kind === "mix" ? 300 : 200);
    if (!state.picks || songs.length < 10) return [];
    let timer;
    try {
      const late = new Promise((_, fail) => (timer = setTimeout(() => fail(new Error("late")), wait * 1000)));
      const lists = await Promise.race([client.pick({ kind, id: songs.map((song) => song.id), about: portrait(currentTaste()), ...params }), late]);
      if (client !== state.client) return [];
      return lists.map((list) => ({ ...list, songs: list.ids.map((id) => library.byId.get(id)).filter((song) => song && allowed(song)) })).filter((list) => list.songs.length);
    } catch {
      return []; // the rules' choice is still there
    } finally {
      clearTimeout(timer);
    }
  }

  // Today's list and a few with a theme, once a day; the NAS remembers them for
  // the other devices.
  async function askForToday() {
    const day = localDate();
    const key = `${day}|${state.client.username}`;
    if (!state.picks || smart.key === key) return;
    const { songs, known } = proposals(currentTaste(), key);
    const lists = await choose("day", songs, { known, day, wait: 150 });
    if (!lists.length) return;
    smart = { key, lists };
    drawnFor = "";
    renderHome();
  }

  // The chosen songs; the rules fill up what is missing.
  function todaysSongs(seed) {
    const plain = daily(currentTaste(), seed);
    const first = smart.key === seed ? smart.lists[0].songs : [];
    if (first.length < 10) return plain;
    const used = new Set(first);
    return [...first, ...plain.filter((song) => !used.has(song))].slice(0, PER_LIST);
  }

  async function alike(song) {
    const name = `和《${song.title}》相似`;
    const [list] = await choose("like", similar(currentTaste(), song, 150).slice(1), { seed: song.id, count: 40, wait: 45 });
    if (!list || list.songs.length < 5) return { name, songs: similar(currentTaste(), song) };
    return { name, songs: [song, ...list.songs.filter((item) => item !== song)] };
  }

  // What follows when the queue ends. The rules' first songs come at once: with
  // the screen off this page may not live to hear the answer of the AI service.
  async function goOn(queue, add) {
    const found = more(currentTaste(), queue, 80);
    if (!state.picks) return add(found.slice(0, 15));
    const first = found.slice(0, 3);
    if (!add(first)) return;
    const [list] = await choose("next", found.slice(3), { seed: queue.slice(-5).map((song) => song.id), count: 12, wait: 45 });
    add(list?.songs.length >= 5 ? list.songs : found.slice(3, 15));
  }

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
    today = stored?.songs.length ? stored.songs : todaysSongs(seed);
    const [first, ...themes] = smart.key === seed ? smart.lists : [];
    const detail = first?.detail && first.songs[0]?.id === today[0]?.id ? first.detail : reason();
    shown = [{ name: TODAY, detail, songs: today }, ...themes.filter((list) => list.name && list.songs.length >= 5), ...shelves(currentTaste(), seed)];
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
    const asked = askForToday();
    const songs = await playlists.today(localDate(), async () => {
      await asked;
      return state.client ? todaysSongs(`${localDate()}|${state.client.username}`).filter((song) => !isLocal(song.id)) : [];
    });
    if (!songs.length) return;
    if (songs.map((song) => song.id).join() === today.map((song) => song.id).join()) return;
    drawnFor = "";
    renderHome();
  }

  // --- playlists of what they love, once a week

  const MIXED = "qmp.mixed"; // the week this device last did it, so deleted ones stay away
  let mixing = false;
  async function mix(again = false) {
    if (!state.mixes || state.client?.alone || mixing || !library.stamp) return false;
    const week = weekOf();
    const key = `${week}|${state.client.username}`;
    if (!again && localStorage.getItem(MIXED) === key) return false;
    mixing = true;
    renderLists();
    try {
      const made = await playlists.mix(week, () => makeMixes(currentTaste(), (songs) => choose("mix", songs.filter((song) => !isLocal(song.id)), { wait: 150 })), again);
      if (made || playlists.mixes.length) localStorage.setItem(MIXED, key);
      return made;
    } finally {
      mixing = false;
      renderLists();
    }
  }

  $("mixes-on").addEventListener("change", async ({ target }) => {
    const on = target.checked;
    const worked = await run(async () => {
      await state.client.mix(on);
      state.mixes = on;
      if (!on) await playlists.unmix();
    }, on ? "" : "已关掉，自动整理的歌单已撤走。");
    if (!worked) target.checked = Boolean(state.mixes);
    renderLists();
    if (worked && on) await again();
  });
  const again = () =>
    run(async () => {
      ui.toast(state.picks ? "正在让 AI 整理，要一会儿。" : "正在整理…");
      const made = await mix(true);
      ui.toast(made ? "整理好了" : "收藏或常听的歌还不到 20 首，先多听听。");
    });
  $("mixes-again").addEventListener("click", again);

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
    let name = "";
    // The AI service is only asked about what the rules do not understand.
    if (missing.length && state.ai) {
      $("ask").setAttribute("aria-busy", "true");
      try {
        const meant = await state.client.wish(text);
        const wish = fromWish(currentTaste(), meant);
        // Conditions only go so far: it then listens, so to say, to what they found.
        const wide = state.picks ? fromWish(currentTaste(), { ...meant, count: 200 }).songs : [];
        const from = wide.length >= 10 ? wide : proposals(currentTaste(), String(Math.random())).songs;
        const [list] = await choose("wish", from, { text, count: meant.count || 30, wait: 60 });
        if (list) ({ songs, name, missing } = { ...list, missing: [] });
        else if (wish.songs.length) ({ songs, said, missing } = { ...wish, missing: [] });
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
    ui.open({ name: name || said.join(" · ") || text, songs });
  });

  // --- playlists

  // Always on top; filled with what is marked at that moment.
  const fixed = [
    { name: "我的收藏", mark: "heart", pick: (song) => song.starred, fixed: true },
    { name: "最近听过", mark: "clock", songs: () => library.songs.filter((song) => song.played).sort((a, b) => (Date.parse(b.played) || 0) - (Date.parse(a.played) || 0)).slice(0, 200), fixed: true },
    { name: "不想听的", mark: "block", pick: (song) => song.rating === 1, fixed: true }
  ];
  const marked = (list) => (list.songs ? list.songs() : library.songs.filter(list.pick));
  function renderLists() {
    if ($("lists-view").hidden) return;
    const lists = playlists.own;
    $("fixed-lists").innerHTML = fixed
      .map(
        (list, i) => `<article class="list-row" data-i="${i}">
          <button type="button" class="cover sign" data-act="open" tabindex="-1" aria-hidden="true">${icon(list.mark)}</button>
          <button type="button" class="title" data-act="open"><b>${list.name}</b><small>${number(marked(list).length)} 首</small></button>
          ${list.mark === "block" ? "" : `<button type="button" class="icon" data-act="play" aria-label="播放${list.name}">${icon("play")}</button>`}
        </article>`
      )
      .join("");
    const mixes = playlists.mixes;
    $("mixes-part").hidden = state.mixes === undefined || Boolean(state.client?.alone);
    $("mixes-on").checked = Boolean(state.mixes);
    $("mixes-again").hidden = !state.mixes;
    $("mixes-again").disabled = mixing;
    $("mixes-again").textContent = mixing ? "正在整理…" : "重新整理";
    $("lists-empty").hidden = lists.length > 0;
    $("mixes").innerHTML = rows(mixes);
    $("lists").innerHTML = rows(lists);
  }
  const rows = (lists) =>
    lists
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

  $("fixed-lists").addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    if (!action) return;
    const kind = fixed[event.target.closest("[data-i]").dataset.i];
    const list = { ...kind, songs: marked(kind) };
    if (!list.songs.length) return ui.toast({ heart: "点歌曲旁边的心形就能收藏。", clock: "听过一半的歌会记在这里。", block: "播放页的“更多”里可以标记不想听。" }[list.mark]);
    if (action === "play") ui.play(list);
    else ui.open(list);
  });

  for (const kind of ["lists", "mixes"]) $(kind).addEventListener("click", (event) => {
    const action = event.target.closest("[data-act]")?.dataset.act;
    const list = playlists[kind === "lists" ? "own" : "mixes"][event.target.closest("[data-i]")?.dataset.i];
    if (!action || !list) return;
    if (action === "play" && list.songs.length) ui.play({ ...list, playlist: list });
    if (action === "open") ui.open({ ...list, playlist: list });
    if (action === "edit") editName(list);
  });
  $("new-list").addEventListener("click", () => editName(null, []));

  // --- a list of names from another app

  let found = null;
  const forget = () => {
    found = null;
    $("import-go").textContent = "找歌";
    $("import-found").textContent = "";
    $("import-missing").hidden = true;
  };
  $("import-open").addEventListener("click", () => {
    $("import-text").value = "";
    forget();
    $("import-dialog").showModal();
  });
  $("import-cancel").addEventListener("click", () => $("import-dialog").close());
  $("import-text").addEventListener("input", forget);
  $("import-file").addEventListener("click", () => $("import-input").click());
  $("import-input").addEventListener("change", async () => {
    const [file] = $("import-input").files;
    $("import-input").value = "";
    if (!file) return;
    const bytes = await file.arrayBuffer();
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder("gb18030").decode(bytes); // from an older Windows program
    }
    forget();
    $("import-text").value = text;
  });
  $("import-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (found) {
      $("import-dialog").close();
      return editName(null, found);
    }
    const { songs, missing } = findSongs($("import-text").value, library.songs);
    if (!songs.length && !missing.length) return ui.toast("先把歌名贴进来，每行一首。");
    $("import-found").textContent = `找到 ${number(songs.length)} 首${missing.length ? `，曲库里没有 ${number(missing.length)} 首` : ""}。`;
    $("import-missing").hidden = !missing.length;
    $("import-missing").querySelector("summary").textContent = "看看没有的是哪些";
    $("import-missing").querySelector("pre").textContent = missing.join("\n");
    if (!songs.length) return;
    found = songs;
    $("import-go").textContent = "存成歌单";
  });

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
    if (list) await run(() => playlists.rename(list, name), playlists.isMix(list) ? "已改名，以后不再自动更换" : "已改名");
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
      smart = { key: "", lists: [] };
      $("today").hidden = true;
      $("shelves").innerHTML = "";
    },
    taste: currentTaste,
    alike,
    goOn,
    shareToday,
    mix,
    addTo,
    saveAs: (name, songs) => editName(null, songs, name),
    run
  };
}
