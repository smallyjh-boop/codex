// 清理重复: shows the copies of one song side by side. Spare copies are only
// cleared by themselves unless that is switched off, and cleared files only move into a bin
// on the NAS. See server/copies.go.

const PAGE = 20;

export function createCopies({ $, state, toast, number, escapeHtml, errorMessage, reload, sure, size, when, pausePlayer }) {
  let view = null;
  let offset = 0;
  let inBin = false;
  let timer = 0;
  let open = false;
  let changed = false; // songs moved, so the list has to be read again
  const choice = new Map(); // song id -> clear it? Kept while turning pages.
  const ear = new Audio();
  let heard = "";

  const area = $("clean");
  const button = (act, label, value = "", kind = "") => `<button type="button" class="button ${kind}" data-act="${act}" data-value="${escapeHtml(value)}">${label}</button>`;
  const dropped = (copy) => !copy.fixed && (choice.has(copy.id) ? choice.get(copy.id) : copy.drop);
  const minutes = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

  async function send(order, params = {}) {
    try {
      const answer = await state.client.admin(order, { offset, one: $("clean-one").value === "one", bin: inBin, ...params });
      if (!open) return false;
      view = answer;
      render();
      follow();
      return true;
    } catch (error) {
      toast(errorMessage(error));
      return false;
    }
  }

  // Work on many files goes on without this page; it is only watched here.
  function follow() {
    clearTimeout(timer);
    if (view.busy.job) {
      if (!/比较/.test(view.busy.job)) changed = true;
      timer = setTimeout(() => open && send("copies"), 2000);
    } else if (changed) {
      changed = false;
      choice.clear();
      reload();
    }
  }

  function render() {
    const { busy, same, sameSize, checked, bin, binSize, list, count, drop, dropSize, locked } = view;
    $("clean-said").textContent = busy.job ? `${busy.job} ${busy.total ? `${number(busy.done)} / ${number(busy.total)}` : "…"}` : busy.said;
    $("clean-said").hidden = !$("clean-said").textContent;
    $("clean-locked").hidden = !locked?.length;
    if (locked?.length) $("clean-locked").textContent = `${locked.join("、")} 现在只能读，里面的歌清理不了。`;
    $("clean-same").textContent = same
      ? `${number(same)} 个文件和别的完全一样，占 ${size(sameSize)}。`
      : checked
        ? "没有完全一样的文件。"
        : "一个字节都不差的文件，留哪个都行。";
    $("clean-find").innerHTML = busy.job
      ? button("stop", "停止")
      : (same ? button("same", `清理这 ${number(same)} 个`, "", "primary") : "") + button("find", checked ? "重新找" : "开始找");
    $("clean-auto-setting").hidden = view.auto === undefined; // a server from before 0.9.4
    $("clean-auto").checked = Boolean(view.auto);
    $("clean-now").hidden = !view.auto || Boolean(busy.job);
    $("clean-auto-text").textContent = "每天一次，没人听歌时做。每首歌留音质最好的无损、有损各一份；名字对不上的由 AI 确认（填了密钥才有）；视频不动；放回去的不会再清理。" + (view.autoSaid ? `上次 ${when(view.autoAt)}：${view.autoSaid}` : "");
    $("clean-bin-text").textContent = bin ? `${number(bin)} 个文件，占 ${size(binSize)}${view.doubts ? ` · ${number(view.doubts)} 个没通过核实` : ""}` : "空的";
    $("clean-days-setting").hidden = view.binDays === undefined;
    const days = String(view.binDays ?? 0);
    if (![...$("clean-days").options].some((one) => one.value === days)) $("clean-days").add(new Option(`放满 ${days} 天`, days));
    $("clean-days").value = days;
    $("clean-bin-open").hidden = !bin && !inBin;
    $("clean-bin-open").textContent = inBin ? "收起" : "查看";
    $("clean-choose").hidden = inBin;
    $("clean-sum").textContent = count && !inBin ? `${number(count)} 首歌有几个版本，建议清掉 ${number(drop)} 个，省 ${size(dropSize)}。` : inBin ? "" : "没有别的重复了。";
    $("clean-by-hand").hidden = inBin;
    $("clean-list").hidden = $("clean-do").hidden = !inBin && !$("clean-by-hand").open;
    $("clean-list").innerHTML = inBin
      ? list
          .map(
            (one) => `<div class="setting"><span class="what"><b>${escapeHtml([one.title, one.artist].filter(Boolean).join(" — "))}</b>
              <small>${escapeHtml(one.file)} · ${size(one.size)}</small><small>留下的：${escapeHtml(one.kept)}</small>${one.doubt ? `<small class="doubt">没有删：${escapeHtml(one.doubt)}</small>` : ""}</span>${button("restore", "放回", one.id)}</div>`
          )
          .join("")
      : list
          .map(
            (group, g) => `<fieldset class="copies" data-group="${g}"><legend>${escapeHtml([group.title, group.artist].filter(Boolean).join(" — "))}</legend>
              ${group.copies
                .map(
                  (copy) => `<div class="copy"><label><input type="checkbox" data-copy="${escapeHtml(copy.id)}" ${dropped(copy) ? "checked" : ""} ${copy.fixed ? "disabled" : ""} />
                    <span class="what"><b>${copy.lossless ? "无损 " : ""}${escapeHtml(copy.suffix.toUpperCase())} ${copy.rate}k · ${minutes(copy.duration)} · ${size(copy.size)}<i>${dropped(copy) ? "清掉" : "留下"}</i></b>
                    <small>${escapeHtml(copy.file)}</small>${copy.fixed ? `<small>不能动：${escapeHtml(copy.fixed)}</small>` : ""}</span></label>
                    <button type="button" class="button" data-act="hear" data-value="${escapeHtml(copy.id)}">${heard === copy.id ? "停" : "试听"}</button></div>`
                )
                .join("")}
              ${button("apart", "不是同一首", String(g), "quiet")}</fieldset>`
          )
          .join("");
    const pages = Math.ceil(count / PAGE);
    $("clean-pager").hidden = pages < 2 || $("clean-list").hidden;
    $("clean-page").textContent = `第 ${offset / PAGE + 1} / ${number(pages)} 页`;
    $("clean-back").disabled = !offset;
    $("clean-on").disabled = offset + PAGE >= count;
    renderDo();
    for (const one of area.querySelectorAll("button")) if (busy.job && !["stop", "hear", "bin"].includes(one.dataset.act) && !one.closest("#clean-pager")) one.disabled = true;
  }

  const ticked = () => view.list.flatMap((group) => group.copies.filter(dropped).map((copy) => copy.id));
  function renderDo() {
    const many = inBin ? 0 : ticked().length;
    $("clean-do").innerHTML = inBin
      ? button("restore-all", "全部放回") + button("empty", "核实并清空") + (view.doubts ? button("force", `没通过的 ${number(view.doubts)} 个也删`) : "")
      : many
        ? button("clear", `清理这一页勾选的 ${many} 个`, "", "primary")
        : "";
  }

  function quiet() {
    ear.pause();
    ear.removeAttribute("src");
    heard = "";
  }

  const acts = {
    now: () => send("copies-auto-now"),
    find: () => send("copies-find"),
    stop: () => send("copies-stop"),
    same(_value, pressed) {
      if (sure(pressed, "确定清理")) send("copies-same");
      else toast("文件移到“重复歌曲回收”，随时可以放回。收藏、歌单和播放次数转给留下的那个。");
    },
    clear(_value, pressed) {
      if (view.list.some((group) => group.copies.every(dropped))) return toast("每首歌至少要留一个版本。");
      if (sure(pressed, "确定清理")) send("copies-clear", { id: ticked() });
      else toast("文件移到“重复歌曲回收”，随时可以放回。专辑里被清掉的歌，改听留下的那个。");
    },
    async apart(value) {
      if (await send("copies-apart", { id: view.list[value].copies.map((copy) => copy.id) })) {
        toast("记住了，以后不再当成重复。");
        reload();
      }
    },
    hear(id) {
      const again = heard === id;
      quiet();
      if (!again) {
        pausePlayer();
        heard = id;
        ear.src = state.client.streamUrl(id);
        ear.play().catch(() => toast("这个格式这里放不了。"));
      }
      for (const one of area.querySelectorAll('[data-act="hear"]')) one.textContent = one.dataset.value === heard ? "停" : "试听";
    },
    bin() {
      inBin = !inBin;
      offset = 0;
      return send("copies");
    },
    restore: (id) => send("bin-restore", { id }),
    "restore-all": () => send("bin-restore"),
    empty(_value, pressed) {
      if (sure(pressed, "确定删除，不能找回")) send("bin-empty");
      else toast("逐个核实，通过的真正删除，不能再放回。");
    },
    force(_value, pressed) {
      if (sure(pressed, "确定删除，不能找回")) send("bin-empty", { doubtful: true });
      else toast("这些没有通过核实，删了可能就没有一样好的了。");
    },
    back: () => turn(-PAGE),
    on: () => turn(PAGE)
  };
  async function turn(by) {
    quiet();
    offset = Math.max(0, offset + by);
    if (await send("copies")) $("clean-choose").scrollIntoView();
  }

  area.addEventListener("click", (event) => {
    const pressed = event.target.closest("[data-act]");
    if (pressed && view) acts[pressed.dataset.act](pressed.dataset.value, pressed);
  });
  $("clean-list").addEventListener("change", ({ target }) => {
    if (!target.dataset.copy) return;
    choice.set(target.dataset.copy, target.checked);
    target.closest(".copy").querySelector("i").textContent = target.checked ? "清掉" : "留下";
    renderDo();
  });
  $("clean-auto").addEventListener("change", async ({ target }) => {
    const on = target.checked;
    if (await send(on ? "copies-auto-on" : "copies-auto-off")) toast(on ? "已打开，没人听歌时开始。" : "已关掉自动清理。");
    else target.checked = Boolean(view?.auto);
  });
  $("clean-by-hand").addEventListener("toggle", () => view && open && render());
  $("clean-days").addEventListener("change", async () => {
    if (await send("bin-days", { days: $("clean-days").value })) toast("已改好");
  });
  $("clean-one").addEventListener("change", () => {
    offset = 0;
    choice.clear();
    send("copies");
  });
  ear.addEventListener("ended", () => heard && acts.hear(heard));

  return {
    // For the page with the folders.
    async showBin() {
      $("clean-by-hand").open = false;
      inBin = true;
      offset = 0;
      area.hidden = !(await send("copies"));
    },
    async open() {
      open = true;
      offset = 0;
      inBin = false;
      choice.clear();
      area.hidden = !(await send("copies"));
    },
    close() {
      open = false;
      clearTimeout(timer);
      quiet();
    }
  };
}
