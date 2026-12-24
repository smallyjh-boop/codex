// 自动改文件名: "歌手 - 歌名" for the files, done by the NAS itself. Here is only the
// switch, how far it is, and the way back; the rest is under 详情. See server/proof.go.

const PAGE = 20;

export function createNames({ $, state, toast, number, escapeHtml, errorMessage, reload, sure, when }) {
  let view = null;
  let offset = 0;
  let page = "done"; // or "ready", "open"
  let timer = 0;
  let open = false;
  let changed = false;

  const area = $("names");
  const button = (act, label, value = "") => `<button type="button" class="button" data-act="${act}" data-value="${escapeHtml(value)}">${label}</button>`;

  async function send(order, params = {}) {
    try {
      const answer = await state.client.admin(order, { offset, page, text: $("names-find").value, ...params });
      if (!open) return false;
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
    const { busy, auto, said, at, halted, ready, open: kept, fine, done, list, count, locked } = view;
    $("names-auto").checked = auto;
    const state = halted || (busy.job ? `${busy.job} ${busy.total ? `${number(busy.done)} / ${number(busy.total)}` : "…"}` : said ? `上次 ${when(at)}：${said}` : auto ? "没人听歌时自己开始。" : busy.said);
    $("names-said").textContent = state;
    $("names-said").hidden = !state;
    $("names-locked").hidden = !locked?.length;
    if (locked?.length) $("names-locked").textContent = `${locked.join("、")} 现在只能读，里面的文件改不了名。`;
    $("names-now").hidden = !auto || Boolean(busy.job) || Boolean(halted);
    $("names-done").textContent = done ? `已改 ${number(done)} 首` : "还没有改过";
    $("names-undo").hidden = !done;
    $("names-undo").disabled = Boolean(busy.job);
    $("names-which").innerHTML = [
      ["done", "改过的", done],
      ["ready", "等着改", ready],
      ["open", "保留原名", kept]
    ]
      .map(([value, label, n]) => `<button type="button" class="button" data-act="which" data-value="${value}" aria-pressed="${page === value}">${label} ${number(n)}</button>`)
      .join("");
    $("names-sum").textContent = `另有 ${number(fine)} 首的名字本来就对。`;
    const does = (one) => (page === "done" ? button("back", "改回", one.id) : page === "ready" ? button("keep", "不改", one.id) : one.keep ? button("free", "可以改", one.id) : one.yes ? button("some", "就这样改", one.id) : "");
    $("names-list").innerHTML =
      list
        .map(
          (one) => `<div class="setting"><span class="what"><small>${escapeHtml(one.from)}</small>${one.to ? `<b>${escapeHtml(one.to)}</b>` : ""}
            ${one.why ? `<small>${escapeHtml(one.why)}</small>` : ""}</span>${does(one)}</div>`
        )
        .join("") || '<p class="hint">没有。</p>';
    const pages = Math.ceil(count / PAGE);
    $("names-pager").hidden = pages < 2;
    $("names-page").textContent = `第 ${offset / PAGE + 1} / ${number(pages)} 页`;
    $("names-back").disabled = !offset;
    $("names-on").disabled = offset + PAGE >= count;
    if (busy.job) for (const one of $("names-list").querySelectorAll("button")) one.disabled = true;
  }

  const acts = {
    which(value) {
      page = value;
      offset = 0;
      return send("names");
    },
    now: () => send("names-auto-now"),
    all: (_value, pressed) => (sure(pressed, "确定全部改回") ? send("names-back-all") : toast("所有改过的文件都改回原名，自动改名也会关掉。")),
    back: (id) => send("names-back", { id }),
    keep: (id) => send("names-keep", { id }),
    free: (id) => send("names-free", { id }),
    some: (id) => send("names-some", { id }),
    before: () => turn(-PAGE),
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
  $("names-auto").addEventListener("change", async ({ target }) => {
    const on = target.checked;
    if (await send(on ? "names-auto-on" : "names-auto-off")) toast(on ? "已打开，没人听歌时开始。" : "已关掉。改好的不变。");
    else target.checked = Boolean(view?.auto);
  });
  let typing = 0;
  $("names-find").addEventListener("input", () => {
    clearTimeout(typing);
    typing = setTimeout(() => {
      offset = 0;
      if (open) send("names");
    }, 400);
  });

  return {
    async open() {
      open = true;
      offset = 0;
      page = "done";
      $("names-find").value = "";
      area.hidden = !(await send("names"));
    },
    close() {
      open = false;
      clearTimeout(timer);
    }
  };
}
