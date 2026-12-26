// Plays on a television or loudspeaker at home. The NAS does the playing (see
// server/cast.go) and goes on with this page closed; while it does, the usual
// buttons of the player control it: the methods of the player are replaced and
// come back afterwards.

import { isLocal } from "./local.js";

const HERE_KEY = "qmp.cast"; // this device started it, so it takes the control up again
const SONGS = 1500;
const BEFORE = 100;
const REPLACED = ["playing", "position", "duration", "load", "start", "toggle", "seek", "setSleep", "cycleRepeat", "emit", "recover", "receive"];

export function bindCast({ $, toast, escapeHtml, library, phoneApp, pcApp, errorMessage }, player) {
  let on = null; // { name, serial, map, queue, … } while something plays elsewhere
  let last = Promise.resolve(); // orders arrive one after the other
  let timer = 0;
  let looks = 0;

  const show = () => {
    $("cast-button").setAttribute("aria-pressed", String(Boolean(on)));
    $("cast-text").textContent = on ? on.name : "";
    $("cast-now").textContent = on ? `正在“${on.name}”上播放。关掉这个页面也会接着放。` : "歌由 NAS 直接送到电视或音箱，手机锁屏也不会停。";
    $("cast-stop").hidden = !on;
    $("cast-airplay").hidden = Boolean(on || phoneApp || pcApp || !player.audio?.webkitShowPlaybackTargetPicker);
    $("cast-volume-row").hidden = !on || !(on.volume >= 0);
    if (on?.volume >= 0 && document.activeElement !== $("cast-volume")) $("cast-volume").value = String(on.volume);
    for (const button of $("cast-list").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.id === on?.screen));
  };

  // The songs around the current one that are on the NAS, and where they are in the queue.
  const part = () => {
    const from = Math.max(0, player.index - BEFORE);
    const map = [];
    for (let i = from; i < player.queue.length && map.length < SONGS; i += 1) if (!isLocal(player.queue[i].id)) map.push(i);
    const index = map.findIndex((i) => i >= player.index);
    return { map, index, songs: map.map((i) => player.queue[i].id).join(",") };
  };

  function order(name, params = {}) {
    const mine = on;
    const serial = name === "state" ? undefined : (mine.serial += 1);
    const client = player.client;
    last = last
      .then(() => client.cast(name, { ...params, serial }))
      .then((view) => on === mine && (!view.on || view.serial === mine.serial) && take(view))
      .catch((error) => on === mine && name !== "state" && toast(errorMessage(error)));
    return last;
  }

  function sendQueue(position, autoplay = true) {
    const { map, index, songs } = part();
    if (index < 0) {
      toast("本机音乐不在 NAS 上，投不了屏。");
      return;
    }
    Object.assign(on, { map, queue: player.queue });
    if (map[index] !== player.index) player.index = map[index];
    order("queue", { songs, index, position, paused: autoplay ? undefined : 1 });
  }

  const expect = (change) => Object.assign(on, change, { at: Date.now() });
  const replacements = {
    load({ autoplay = true } = {}) {
      if (!player.current) return;
      const known = on.queue === player.queue ? on.map.indexOf(player.index) : -1;
      expect({ playing: autoplay, moving: false, position: 0, duration: 0 });
      if (known >= 0) order("jump", { index: known, paused: autoplay ? undefined : 1 });
      else sendQueue(0, autoplay);
      player.emit("track");
    },
    start() {
      expect({ playing: true });
      order("play");
      player.emit("state");
    },
    toggle() {
      if (!player.current) return;
      if (!on.playing) return replacements.start();
      expect({ position: player.position, playing: false, moving: false });
      order("pause");
      player.emit("state");
    },
    seek(seconds) {
      player.jumped = true;
      if (!player.current) return;
      const position = Math.max(0, Math.min(seconds, player.duration || seconds));
      expect({ position });
      order("seek", { position });
      player.emit("time");
    },
    setSleep({ minutes = 0, song = false } = {}) {
      player.sleep = song ? { song } : minutes ? { at: Date.now() + minutes * 60_000 } : null;
      order("sleep", { seconds: minutes * 60, song });
      player.emit("sleep");
    },
    cycleRepeat() {
      Object.getPrototypeOf(player).cycleRepeat.call(player);
      order("repeat", { repeat: player.repeat });
    },
    emit(name, detail) {
      Object.getPrototypeOf(player).emit.call(player, name, detail);
      if (name !== "queue" || !on || on.queue === player.queue) return;
      if (player.queue.length) sendQueue();
      else stop();
    },
    recover() {},
    // The phone itself is silent; its other news still count.
    receive(event) {
      if (!["state", "ready", "queue"].includes(event.type)) Object.getPrototypeOf(player).receive.call(player, event);
    }
  };

  function attach(view, map) {
    if (!on && player.playing) player.toggle();
    if (on) detachMethods();
    on = { ...view, map, queue: player.queue, at: Date.now() };
    localStorage.setItem(HERE_KEY, "on");
    if ("connected" in player) player.connected = false;
    const read = {
      playing: () => on.playing,
      position: () => Math.min(on.position + (on.moving ? Math.min(12, (Date.now() - on.at) / 1000) : 0), on.duration || Infinity),
      duration: () => on.duration || player.current?.duration || 0
    };
    for (const [name, get] of Object.entries(read)) Object.defineProperty(player, name, { get, configurable: true });
    for (const [name, value] of Object.entries(replacements)) {
      if (name !== "receive" || player.receive) Object.defineProperty(player, name, { value, configurable: true, writable: true });
    }
    clearInterval(timer);
    timer = setInterval(() => {
      looks += 1;
      if (on.playing) player.emit("time");
      if (looks % (document.hidden ? 20 : 4) === 0) order("state");
    }, 500);
    take(view);
    player.emit("track");
  }

  function detachMethods() {
    for (const name of REPLACED) delete player[name];
    clearInterval(timer);
  }

  // Back to this device, paused at the same place.
  function detach(problem) {
    const { position } = player;
    detachMethods();
    on = null;
    localStorage.removeItem(HERE_KEY);
    player.sleep = null;
    if ("connected" in player) Object.assign(player, { connected: true, adopting: false });
    if (player.current) {
      player.load({ autoplay: false });
      player.seek(position);
    }
    player.emit("queue");
    player.emit("state");
    player.emit("sleep");
    show();
    if (problem) toast(problem);
  }

  function take(view) {
    if (!view.on) return detach(view.problem);
    const { problem } = on;
    Object.assign(on, view, { at: Date.now() });
    const index = on.map[view.index];
    if (index !== undefined && index !== player.index && on.queue === player.queue) {
      player.index = index;
      player.emit("track");
      player.emit("queue");
    }
    const { sleep = 0 } = view;
    if (Boolean(sleep) !== Boolean(player.sleep) || sleep < 0 !== Boolean(player.sleep?.song)) {
      player.sleep = sleep < 0 ? { song: true } : sleep ? { at: Date.now() + sleep * 1000 } : null;
      player.emit("sleep");
    }
    if (view.problem && view.problem !== problem) toast(view.problem);
    player.emit("state");
    player.emit("time");
    show();
  }

  function stop() {
    const { client } = player;
    client?.cast("stop").catch(() => {});
    detach();
  }

  // The address of the NAS that a television can reach, as far as this device knows.
  const base = () => (phoneApp || pcApp)?.network().home || player.client.baseUrl.origin;

  async function start(button) {
    const { map, index, songs } = part();
    if (!player.current) return toast("先放一首歌，再投屏。");
    if (index < 0) return toast("本机音乐不在 NAS 上，投不了屏。");
    const { position, playing } = player;
    const same = map[index] === player.index;
    button.disabled = true;
    try {
      const view = await player.client.cast("start", {
        screen: button.dataset.id, songs, index, position: same ? Math.floor(position) : 0, repeat: player.repeat, base: base(), serial: 1
      });
      if (playing && !on) player.toggle();
      if (!same) player.index = map[index];
      attach(view, map);
      $("cast-dialog").close();
      toast(`在“${view.name}”上播放。`);
    } catch (error) {
      toast(errorMessage(error));
    } finally {
      button.disabled = false;
    }
  }

  async function find() {
    $("cast-again").disabled = true;
    $("cast-hint").textContent = "正在找家里的电视和音箱…";
    try {
      const app = phoneApp || pcApp;
      const places = (await Promise.race([app?.findScreens?.() || [], new Promise((resolve) => setTimeout(() => resolve([]), 6000))])) || [];
      const { screens } = await player.client.cast("find", { found: places.join(" "), base: base() });
      $("cast-list").innerHTML = screens
        .map(({ id, name, model }) => `<button type="button" data-id="${escapeHtml(id)}" aria-pressed="false"><b>${escapeHtml(name)}</b>${model ? `<span>${escapeHtml(model)}</span>` : ""}</button>`)
        .join("");
      $("cast-hint").textContent = screens.length
        ? ""
        : app
          ? "没找到。请看看电视或音箱是不是开着、和 NAS 在同一个网络里，并且支持隔空播放（AirPlay）或 DLNA 投屏。"
          : "没找到。请在家里用手机 App 或电脑版打开这里找一次，找到后网页上也能用。";
    } catch (error) {
      $("cast-hint").textContent = error.code === 0 || error.code === 70 ? "NAS 还是旧版本，请先升级 NAS。" : errorMessage(error);
    }
    $("cast-again").disabled = false;
    show();
  }

  $("cast-button").addEventListener("click", () => {
    show();
    $("cast-dialog").showModal();
    find();
  });
  $("cast-list").addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (button) start(button);
  });
  $("cast-volume").addEventListener("change", () => {
    if (!on) return;
    on.volume = Number($("cast-volume").value);
    order("volume", { volume: on.volume });
  });
  $("cast-stop").addEventListener("click", () => {
    stop();
    $("cast-dialog").close();
  });
  // Safari sends the sound itself then; the system asks where to.
  $("cast-airplay").addEventListener("click", () => {
    if (!player.current) return toast("先放一首歌，再投屏。");
    $("cast-dialog").close();
    player.audio.webkitShowPlaybackTargetPicker();
  });
  $("cast-again").addEventListener("click", find);
  $("cast-close").addEventListener("click", () => $("cast-dialog").close());
  document.addEventListener("visibilitychange", () => on && !document.hidden && order("state"));

  return {
    // After the page was closed: takes up what this device started.
    async resume(client) {
      if (on || client.alone || localStorage.getItem(HERE_KEY) !== "on") return;
      const view = await client.cast("state", { ids: 1 }).catch(() => null);
      if (!view || on || client !== player.client) return;
      const songs = view.on ? view.ids.map((id) => library.byId.get(id)) : [];
      if (!songs[view.index]) return localStorage.removeItem(HERE_KEY);
      const known = songs.filter(Boolean);
      const map = songs.map((song) => (song ? known.indexOf(song) : undefined));
      if (player.playing) player.toggle();
      Object.assign(player, { queue: known, original: known, index: map[view.index], repeat: view.repeat, shuffle: false });
      attach(view, map);
      player.emit("queue");
    }
  };
}
