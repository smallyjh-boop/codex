// The words on the player page: the line being sung stays in the middle, a tap
// on a line goes there, and scrolling by hand pauses the following for a moment.
import { eink } from "./eink.js";
import { cache } from "./library.js";

const PAUSE = 4000;
const SHIFTS = "qmp.lyrics.shift"; // { song id: seconds }, only for songs that were set
const OPEN = "qmp.lyrics";

export const timeline = (lyrics, shift = 0) => lyrics.line.map((line) => (line.start || 0) / 1000 - (lyrics.offset || 0) / 1000 + shift);

// The last line that has begun; -1 before the first.
export function lineAt(times, position) {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (times[middle] <= position) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export function createLyrics({ $, state, player, escapeHtml }) {
  const box = $("lyrics");
  const list = $("lyrics-lines");
  let wanted = localStorage.getItem(OPEN) === "on";
  let songId = "";
  let lyrics = null;
  let times = [];
  let current = -1;
  let free = 0; // until then the reader scrolls
  let timer = 0;

  const shifts = () => JSON.parse(localStorage.getItem(SHIFTS) || "{}");
  const visible = () => wanted && $("player").classList.contains("full") && !document.hidden;

  function show(text) {
    lyrics = null;
    list.innerHTML = `<p class="hint">${text}</p>`;
    $("lyrics-shift").hidden = true;
  }

  function put(found) {
    lyrics = found;
    current = -1;
    if (!found) return show("没有找到歌词");
    list.innerHTML = found.line.map((line, i) => `<button type="button" data-line="${i}"${found.synced ? "" : " disabled"}>${escapeHtml(line.value) || "♪"}</button>`).join("");
    list.classList.toggle("plain", !found.synced);
    $("lyrics-shift").hidden = !found.synced;
    times = timeline(found, shifts()[songId] || 0);
    list.scrollTop = 0;
    free = 0;
    follow();
  }

  async function load() {
    const id = player.current?.id;
    if (!id || !visible() || id === songId) return;
    songId = id;
    show("正在找歌词…");
    const kept = await cache.read(`lyrics:${id}`);
    if (songId !== id) return;
    if (kept) put(kept);
    try {
      const all = await state.client.lyrics(id);
      if (songId !== id) return;
      const found = all.find((one) => one.synced) || all[0] || null;
      if (found) cache.write(`lyrics:${id}`, found);
      if (JSON.stringify(found) !== JSON.stringify(kept)) put(found);
    } catch {
      if (songId !== id || kept) return;
      show("连不上 NAS，看不到歌词");
      songId = ""; // tried again when the page opens
    }
  }

  function follow() {
    if (!lyrics?.synced || !visible()) return;
    const now = lineAt(times, player.position + 0.15);
    if (now !== current) {
      list.children[current]?.removeAttribute("aria-current");
      list.children[now]?.setAttribute("aria-current", "true");
      current = now;
    } else if (free !== -1) return;
    if (Date.now() < free) return;
    free = 0;
    const line = list.children[Math.max(0, now)];
    if (!line) return;
    if (eink.on) {
      // The page only turns when the line leaves it.
      const top = line.offsetTop - list.scrollTop;
      if (top < 0 || top + line.offsetHeight > list.clientHeight) list.scrollTop = line.offsetTop - 8;
      return;
    }
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const to = line.offsetTop - list.clientHeight / 2 + line.offsetHeight / 2;
    list.scrollTo({ top: to, behavior: calm ? "auto" : "smooth" });
  }

  function render() {
    const open = wanted && $("player").classList.contains("full");
    $("player").classList.toggle("words", open);
    box.hidden = !open;
    $("lyrics-open").setAttribute("aria-pressed", String(wanted));
    clearInterval(timer);
    if (!open) return;
    timer = setInterval(follow, 200); // positions arrive only once a second on phones
    load();
    follow();
  }

  $("lyrics-open").addEventListener("click", () => {
    wanted = !wanted;
    localStorage.setItem(OPEN, wanted ? "on" : "off");
    free = -1;
    render();
  });
  list.addEventListener("click", (event) => {
    const line = event.target.closest("[data-line]");
    if (!line || !lyrics?.synced) return;
    free = 0;
    player.seek(Math.max(0, times[line.dataset.line]));
    follow();
  });
  for (const kind of ["wheel", "touchmove"]) list.addEventListener(kind, () => (free = Date.now() + PAUSE), { passive: true });
  $("lyrics-shift").addEventListener("click", (event) => {
    const step = Number(event.target.closest("[data-shift]")?.dataset.shift);
    if (!step || !lyrics) return;
    const all = shifts();
    const next = Math.round(((all[songId] || 0) + step) * 10) / 10;
    if (next) all[songId] = next;
    else delete all[songId];
    localStorage.setItem(SHIFTS, JSON.stringify(all));
    times = timeline(lyrics, next);
    $("lyrics-shifted").textContent = next ? `${next > 0 ? "晚" : "早"} ${Math.abs(next)} 秒` : "歌词快慢";
    free = -1;
    follow();
  });
  document.addEventListener("visibilitychange", () => visible() && (load(), follow()));

  return {
    render,
    track() {
      if (player.current?.id === songId) return;
      const shift = shifts()[player.current?.id] || 0;
      $("lyrics-shifted").textContent = shift ? `${shift > 0 ? "晚" : "早"} ${Math.abs(shift)} 秒` : "歌词快慢";
      if (visible()) load();
    }
  };
}
