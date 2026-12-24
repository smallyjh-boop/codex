// 整理文件名: "歌手 - 歌名" for the files. Everything is listed first and only
// renamed when the owner says so; each round can be taken back. See server/rename.go.

const PAGE = 20;

export function createNames({ $, state, toast, number, escapeHtml, errorMessage, reload, sure, when }) {
  let view = null;
  let offset = 0;
  let unclear = false; // shows what is not certain
  let timer = 0;
  let open = false;
  let changed = false;
  const no = new Set(); // unticked on this page

  const area = $("names");
  const button = (act, label, value = "", kind = "") => `<button type="button" class="button ${kind}" data-act="${act}" data-value="${escapeHtml(value)}">${label}</button>`;

  async function send(order, params = {}) {
    try {
      const answer = await state.client.admin(order, { offset, open: unclear, version: view?.version || "", ...params });
      if (!open) return false;
      if (view && answer.version !== view.version) no.clear();
      view = answer;
      render();
      clearTimeout(timer);
      if (view.busy.job) {
        changed = true;
        timer = setTimeout(() => open && send("names"), 2000);
      } else if (changed) {
        changed = false;
        reload();
      }
      return true;
    } catch (error) {
      toast(errorMessage(error));
      return false;
    }
  }

  function render() {
    const { busy, ready, open: doubtful, fine, list, count, rounds, locked } = view;
    $("names-said").textContent = busy.job ? `${busy.job} ${busy.total ? `${number(busy.done)} / ${number(busy.total)}` : "…"}` : busy.said;
    $("names-said").hidden = !$("names-said").textContent;
    $("names-locked").hidden = !locked?.length;
    if (locked?.length) $("names-locked").textContent = `${locked.join("、")} 现在只能读，里面的文件改不了名。`;
    $("names-sum").textContent = `${number(fine)} 首已经是这样。`;
    $("names-which").innerHTML = [
      [false, "可以改", ready],
      [true, "没把握", doubtful]
    ]
      .map(([value, label, n]) => `<button type="button" class="button" data-act="which" data-value="${value}" aria-pressed="${unclear === value}">${label} ${number(n)}</button>`)
      .join("");
    $("names-hint").textContent = unclear ? "这些不会自动改。AI 猜对了的可以勾上再改；歌手、歌名不对的，先到“补全歌曲信息”或歌曲的“改信息”里改好。" : "不想改的去掉勾。";
    $("names-list").innerHTML =
      list
        .map((one) => {
          const can = !unclear || one.yes;
          const ticked = can && (unclear ? no.has(one.id) : !no.has(one.id)); // unclear ones have to be ticked
          return `<div class="copy"><label><input type="checkbox" data-song="${escapeHtml(one.id)}" ${ticked ? "checked" : ""} ${can ? "" : "disabled"} />
            <span class="what"><small>${escapeHtml(one.from)}</small>${one.to ? `<b>${escapeHtml(one.to)}</b>` : ""}
            ${one.why ? `<small class="doubt">${escapeHtml(one.why)}</small>` : ""}<small>${escapeHtml(one.folder)}</small></span></label>
            ${one.keep ? button("free", "可以改", one.id) : one.to ? button("keep", "不改这首", one.id) : ""}</div>`;
        })
        .join("") || `<p class="hint">${unclear ? "没有拿不准的。" : "没有要改的了。"}</p>`;
    const pages = Math.ceil(count / PAGE);
    $("names-pager").hidden = pages < 2;
    $("names-page").textContent = `第 ${offset / PAGE + 1} / ${number(pages)} 页`;
    $("names-back").disabled = !offset;
    $("names-on").disabled = offset + PAGE >= count;
    $("names-rounds").innerHTML = rounds
      .map((one) => `<div class="setting"><span class="what"><b>改了 ${number(one.count)} 首</b><small>${escapeHtml(when(one.when))}</small></span>${button("undo", "改回原名", one.id)}</div>`)
      .join("");
    $("names-past").hidden = !rounds.length;
    renderDo();
    for (const one of area.querySelectorAll("button")) if (busy.job && one.dataset.act !== "stop" && !one.closest("#names-pager, #names-which")) one.disabled = true;
  }

  const ticked = () => [...area.querySelectorAll("[data-song]:checked")].map((box) => box.dataset.song);
  function renderDo() {
    const many = ticked().length;
    $("names-do").innerHTML = view.busy.job
      ? ""
      : (many ? button("some", `改这一页勾选的 ${many} 首`, "", "primary") : "") + (!unclear && view.ready > PAGE ? button("all", `全部改（${number(view.ready)} 首）`) : "");
  }

  const acts = {
    which(value) {
      unclear = value === "true";
      offset = 0;
      no.clear();
      return send("names");
    },
    some: (_value, pressed) => (sure(pressed, "确定改名") ? send("names-some", { id: ticked() }) : toast("收藏、歌单和播放次数都会保留，以后可以改回原名。")),
    async all(_value, pressed) {
      if (!sure(pressed, `确定改 ${number(view.ready)} 首`)) return toast("要做一会儿，可以关掉这一页。以后可以一次改回原名。");
      if (no.size && !(await send("names-keep", { id: [...no] }))) return;
      no.clear();
      offset = 0;
      send("names-all");
    },
    keep: (id) => send("names-keep", { id }),
    free: (id) => send("names-free", { id }),
    undo: (round, pressed) => (sure(pressed, "确定改回") ? send("names-back", { round }) : toast("这一次改的都改回原来的名字。")),
    back: () => turn(-PAGE),
    on: () => turn(PAGE)
  };
  async function turn(by) {
    offset = Math.max(0, offset + by);
    if (await send("names")) $("names-which").scrollIntoView();
  }

  area.addEventListener("click", (event) => {
    const pressed = event.target.closest("[data-act]");
    if (pressed && view) acts[pressed.dataset.act](pressed.dataset.value, pressed);
  });
  $("names-list").addEventListener("change", ({ target }) => {
    if (target.checked === unclear) no.add(target.dataset.song);
    else no.delete(target.dataset.song);
    renderDo();
  });

  return {
    async open() {
      open = true;
      view = null;
      offset = 0;
      unclear = false;
      no.clear();
      area.hidden = !(await send("names"));
    },
    close() {
      open = false;
      clearTimeout(timer);
    }
  };
}
