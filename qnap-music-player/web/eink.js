// E-readers (Moaan inkPad, Onyx BOOX and others): every change of the picture is
// a slow, flashing refresh and there are only greys. So: pure black on white, no
// animation, no gliding lists (a quick flick turns one page), the time only once
// a minute, and everything larger. Modelled on the e-ink mode of the owner's GTD app.

const MODE = "qmp.eink"; // auto | on | off
const SIZE = "qmp.eink.size"; // per cent
const MARKS =
  /onyx|boox|moaan|inkpad|inkpalm|duokan|hanvon|dasung|bigme|boyue|likebook|meebook|pocketbook|ratta|supernote|zhangyue|ireader|readmoo|mooink|barnesandnoble|tolino|e[-_ ]?ink|e-?paper/i;
const OVERLAP = 0.12; // of the last page stays visible
const FLICK = 0.7; // px per ms

const device = () => {
  try {
    return window.QnapNative?.device?.() || "";
  } catch {
    return "";
  }
};

export const looksLikeEink = (text) => MARKS.test(text);

const root = document.documentElement;
export const eink = {
  detected: looksLikeEink(`${device()} ${navigator.userAgent}`),
  get mode() {
    return localStorage.getItem(MODE) || "auto";
  },
  get size() {
    return Number(localStorage.getItem(SIZE)) || 125;
  },
  get on() {
    return root.classList.contains("eink");
  },
  set(mode, size) {
    localStorage.setItem(MODE, mode);
    localStorage.setItem(SIZE, String(size));
    apply();
  }
};

function apply() {
  const on = eink.mode === "on" || (eink.mode === "auto" && eink.detected);
  root.classList.toggle("eink", on);
  // On phones and e-readers a narrower page is shown larger as a whole.
  const across = Math.round(screen.width / (eink.size / 100));
  document
    .querySelector('meta[name="viewport"]')
    .setAttribute("content", on ? `width=${across}, viewport-fit=cover` : "width=device-width, initial-scale=1, viewport-fit=cover");
}
apply();
window.addEventListener("resize", () => {
  if (eink.on && Math.abs(innerWidth - Math.round(screen.width / (eink.size / 100))) > 2) apply(); // turned round
});

// --- turning pages

const scrolls = (element) => {
  const style = getComputedStyle(element);
  return /auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
};

function scrollerAt(element) {
  for (let one = element; one && one !== document.body; one = one.parentElement) if (scrolls(one)) return one;
  return null;
}

export function turnPage(element, direction) {
  element.scrollTop += direction * element.clientHeight * (1 - OVERLAP);
}

// The list draws its rows anew while it moves. A touch keeps reporting to the row
// it began on, even when that is gone, so that row is listened to.
let touch = null;
document.addEventListener(
  "touchstart",
  (event) => {
    touch = null;
    if (!eink.on || event.touches.length !== 1 || event.target.closest("input[type=range]")) return;
    const box = scrollerAt(event.target);
    const { clientX: x, clientY: y } = event.touches[0];
    if (!box) return;
    touch = { box, x, y, top: box.scrollTop, at: event.timeStamp, moving: false };
    const { target } = event;
    const stop = (last) => {
      target.removeEventListener("touchmove", drag);
      target.removeEventListener("touchend", stop);
      target.removeEventListener("touchcancel", stop);
      if (last.type === "touchend") release(last);
      else touch = null;
    };
    target.addEventListener("touchmove", drag, { passive: false });
    target.addEventListener("touchend", stop);
    target.addEventListener("touchcancel", stop);
  },
  { passive: true }
);
function drag(event) {
  if (!touch) return;
  const { clientX: x, clientY: y } = event.touches[0];
  if (!touch.moving) {
    if (Math.abs(x - touch.x) > Math.abs(y - touch.y) || event.touches.length > 1) return void (touch = null); // sideways
    if (Math.abs(y - touch.y) < 8) return;
    touch.moving = true;
  }
  event.preventDefault(); // the browser would let the list glide on
  touch.last = y;
  // Follows the finger in few steps: each one is a refresh.
  if (event.timeStamp - (touch.drawn || touch.at) > 180) {
    touch.drawn = event.timeStamp;
    touch.box.scrollTop = touch.top - (y - touch.y);
  }
}

function release(event) {
  if (!touch?.moving) return;
  const { box, top, y, last, at } = touch;
  touch = null;
  const moved = last - y;
  const quick = Math.abs(moved) / (event.timeStamp - at) > FLICK || (event.timeStamp - at < 350 && Math.abs(moved) > 40);
  box.scrollTop = top;
  if (quick) turnPage(box, moved > 0 ? -1 : 1);
  else box.scrollTop = top - moved;
}

// Page keys of e-readers and keyboards.
document.addEventListener("keydown", (event) => {
  const direction = { PageDown: 1, PageUp: -1 }[event.key];
  if (!eink.on || !direction || event.target.matches("select, textarea")) return;
  const open = document.querySelector("dialog[open], .player.words #lyrics-lines, #queue-panel:not([hidden]) .scroll");
  const box = [open, ...document.querySelectorAll(".page:not([hidden]), #song-list, #tiles")].find((one) => one && one.clientHeight && scrolls(one));
  if (!box) return;
  event.preventDefault();
  turnPage(box, direction);
});

// Black, then white: wipes the shadows of earlier pictures off the panel.
export function wipe() {
  const sheet = document.createElement("div");
  sheet.className = "wipe";
  (document.querySelector("dialog[open]") || document.body).append(sheet);
  setTimeout(() => (sheet.style.background = "#fff"), 300);
  setTimeout(() => sheet.remove(), 600);
}
