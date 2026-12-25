// The menu of one song, the sleep timer, the order of the queue and swiping to
// the next song. What the actions do belongs to app.js.

// ui: { $, icon, escapeHtml, toast }
export function createSongMenu({ $, escapeHtml }, actionsFor) {
  let actions = [];
  $("song-actions").addEventListener("click", (event) => {
    const button = event.target.closest("[data-do]");
    if (!button) return;
    $("song-dialog").close();
    actions[button.dataset.do].run();
  });
  $("song-cancel").addEventListener("click", () => $("song-dialog").close());
  return (song, about) => {
    actions = actionsFor(song);
    $("song-name").textContent = song.title;
    $("song-about").textContent = about;
    $("song-actions").innerHTML = actions
      .map(({ name, detail }, i) => `<button type="button" data-do="${i}"><b>${escapeHtml(name)}</b>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</button>`)
      .join("");
    $("song-dialog").showModal();
    $("song-actions").scrollTop = 0;
  };
}

export function bindSleep({ $, toast }, player) {
  let set = false; // to tell a timer that ran out from one that was taken back
  const text = () => {
    const { sleep } = player;
    if (!sleep) return "定时";
    return sleep.song ? "放完这首" : `${Math.max(1, Math.ceil((sleep.at - Date.now()) / 60_000))} 分钟`;
  };
  const render = () => {
    const now = text();
    if ($("sleep-text").textContent !== now) $("sleep-text").textContent = now;
    $("sleep-open").setAttribute("aria-pressed", String(Boolean(player.sleep)));
    $("sleep-open").setAttribute("aria-label", player.sleep ? `定时关闭：${now}` : "定时关闭");
  };
  const choose = (choice, said) => {
    set = false;
    $("sleep-dialog").close();
    player.setSleep(choice);
    if (player.sleep) toast(said);
  };
  $("sleep-open").addEventListener("click", () => {
    $("sleep-off").hidden = !player.sleep;
    $("sleep-dialog").showModal();
  });
  $("sleep-choices").addEventListener("click", (event) => {
    const { minutes, song } = event.target.closest("button")?.dataset || {};
    if (song) choose({ song: true }, "放完这首就停。");
    else if (minutes) choose({ minutes: Number(minutes) }, `${minutes} 分钟后停。`);
  });
  $("sleep-off").addEventListener("click", () => choose({}));
  $("sleep-cancel").addEventListener("click", () => $("sleep-dialog").close());
  player.addEventListener("sleep", ({ detail }) => {
    if (detail?.old) toast("这个 App 版本还不能定时，请先在设置里升级 App。");
    if (set && !player.sleep) toast("定时到了，已经停下。");
    set = Boolean(player.sleep);
    render();
  });
  for (const name of ["time", "track"]) player.addEventListener(name, render);
}

// Drags songs of the queue by their handle; arrow keys do the same.
export function bindQueueOrder(list, player) {
  const { element } = list;
  let drag = null;
  const handle = (event) => event.target.closest('[data-act="drag"]')?.closest("[data-i]");
  const follow = () => {
    const row = list.rowHeight();
    const box = element.getBoundingClientRect();
    const edge = Math.min(60, box.height / 4);
    if (drag.y < box.top + edge) element.scrollTop -= 8;
    else if (drag.y > box.bottom - edge) element.scrollTop += 8;
    const to = Math.floor((drag.y - box.top + element.scrollTop) / row);
    drag.to = Math.max(0, Math.min(player.queue.length - 1, to));
    // The line is where the song will come: above when it goes up, below when down.
    drag.line.style.top = `${(drag.to + (drag.to > drag.from ? 1 : 0)) * row - 1}px`;
    drag.line.hidden = drag.to === drag.from;
  };
  const end = (event) => {
    if (!drag) return;
    const { from, to, line, timer } = drag;
    clearInterval(timer);
    line.remove();
    drag = null;
    element.classList.remove("dragging");
    if (event.type === "pointerup") player.move(from, to);
  };
  element.addEventListener("pointerdown", (event) => {
    const row = handle(event);
    if (!row || drag || event.button) return;
    event.preventDefault();
    const line = document.createElement("div");
    line.className = "drop-line";
    line.hidden = true;
    list.body.parentElement.append(line);
    drag = { from: Number(row.dataset.i), to: Number(row.dataset.i), y: event.clientY, line, timer: setInterval(() => follow(), 30) };
    element.classList.add("dragging");
    element.setPointerCapture(event.pointerId); // rows are drawn anew while it scrolls
  });
  element.addEventListener("pointermove", (event) => {
    if (!drag) return;
    drag.y = event.clientY;
    follow();
  });
  element.addEventListener("pointerup", end);
  element.addEventListener("pointercancel", end);
  element.addEventListener("keydown", (event) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    const row = step && handle(event);
    if (!row) return;
    event.preventDefault();
    const from = Number(row.dataset.i);
    player.move(from, from + step);
    element.querySelector(`[data-i="${from + step}"] [data-act="drag"]`)?.focus();
  });
}

// To the left for the next song, to the right for the one before.
export function bindSwipes(element, go) {
  let start = null;
  element.addEventListener(
    "touchstart",
    ({ touches }) => (start = touches.length === 1 ? { x: touches[0].clientX, y: touches[0].clientY } : null),
    { passive: true }
  );
  element.addEventListener("touchend", ({ changedTouches }) => {
    if (!start) return;
    const x = changedTouches[0].clientX - start.x;
    const y = changedTouches[0].clientY - start.y;
    start = null;
    if (Math.abs(x) > 50 && Math.abs(x) > Math.abs(y) * 2) go(x < 0 ? 1 : -1);
  });
  element.addEventListener("touchcancel", () => (start = null));
}
