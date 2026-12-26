import { createCopies } from "./copies.js";
import { createNames } from "./names.js";

// The settings centre: everyday settings for all, and for the administrator the
// folders, accounts, backups and the state of the server.
const ISSUES = "https://github.com/smallyjh-boop/qnap-musicplay/issues/new";
const PROGRAMS = { QnapMusicWeb: "播放器", QnapMusicAndroid: "手机或手表" };

export function createCenter({ $, state, toast, number, escapeHtml, errorMessage, reload, newPassword, pausePlayer }) {
  let view = null; // the server's answer, for the administrator
  let ours = false; // our own server, not a plain Navidrome
  let busy = false;

  // One page with everything in groups; each line opens a small page of its own.
  const START = "start";
  let page = START;
  function show(name) {
    if (page === "clean" && name !== page) copies.close();
    if (page === "names" && name !== page) names.close();
    const from = page;
    page = name;
    for (const panel of document.querySelectorAll("#menu [data-panel]")) panel.hidden = panel.dataset.panel !== name;
    const row = document.querySelector(`#menu [data-tab="${name === START ? from : name}"]`);
    $("menu-title").textContent = name === START ? "设置" : row.querySelector("span").textContent;
    $("menu-back").hidden = name === START;
    $("menu").scrollTop = 0;
    if (name === START) row?.scrollIntoView({ block: "center" });
    if (name === "info") loadAsked();
    if (name === "clean") copies.open();
    if (name === "names") names.open();
    if (name === "failed") loadFailed();
  }
  const say = (name, text) => ($(`now-${name}`).textContent = text || "");

  const row = (text, detail, buttons = "") =>
    `<div class="setting"><span class="what"><b>${escapeHtml(text)}</b>${detail ? `<small>${escapeHtml(detail)}</small>` : ""}</span>${buttons && `<span class="acts">${buttons}</span>`}</div>`;
  const button = (act, value, label) => `<button type="button" class="button" data-act="${act}" data-value="${escapeHtml(value)}">${label}</button>`;
  const size = (bytes) => (bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
  const when = (text) => {
    const date = new Date(text);
    return Number.isNaN(date.getTime()) || date.getFullYear() < 2000 ? "" : date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  };

  function render() {
    const admin = Boolean(view?.admin);
    document.querySelector('[data-tab="password"]').hidden = !ours;
    for (const one of document.querySelectorAll("#menu [data-admin]")) one.hidden = !admin || (["info", "ai"].includes(one.dataset.tab) && !view.online);
    if (!admin) return;
    const { online: found, update: news } = view;
    say("folders", `${view.folders.filter((folder) => !folder.off).length} 个`);
    say("info", found?.ask ? `${number(found.ask)} 首等你确认` : found?.busy ? "正在核对" : "");
    say("ai", !view.ai?.url ? "没接" : view.ai.busy ? "正在处理" : "已接上");
    say("people", `${view.users.length} 个`);
    say("upgrade", news?.next ? `有新版 ${news.next}` : view.system.version);
    say("failed", view.failed ? `${number(view.failed)} 首` : "没有");
    say("backup", when(view.backups[0]?.name.replace(/_(\d\d)(\d\d).*/, "T$1:$2")));

    $("folder-list").innerHTML = view.folders
      .map((folder) =>
        row(
          folder.name,
          `${folder.host} · ${folder.off ? "已停用" : `${number(folder.songs)} 首`}`,
          button("rename", folder.path, "改名") + button(folder.off ? "on" : "off", folder.path, folder.off ? "启用" : "停用") + (folder.fixed ? "" : button("remove-folder", folder.path, "移除"))
        )
      )
      .join("");
    $("folder-bin").innerHTML = (view.bin || [])
      .map((one) => row("重复歌曲回收", `${one.host} · 自动清出来的 ${number(one.count)} 个，占 ${size(one.size)} · 不算进曲库`, button("bin", "", "查看")))
      .join("");
    $("scan-hours").value = String(view.scanHours);

    renderOnline();
    renderUpdate();
    $("account-list").innerHTML = view.users
      .map((user) => {
        const self = user.name === view.me;
        const heard = user.admin ? "管理员" : user.folders ? `能听 ${user.folders.length} 个目录` : "能听全部目录";
        return row(
          user.name,
          heard,
          (user.admin ? "" : button("limit", user.name, "可听目录")) + (self ? "" : button("reset", user.name, "改密码") + button("remove-user", user.name, "删除"))
        );
      })
      .join("");

    $("backup-list").innerHTML = view.backups
      .map(({ name, size: bytes }) => {
        const [, day, h, m, before] = name.match(/^([\d-]+)_(\d\d)(\d\d)\d\d(-before)?$/);
        return row(`${day} ${h}:${m}`, `${size(bytes)}${before ? " · 恢复前自动留的" : ""}`, button("restore", name, "恢复"));
      })
      .join("");
    const { version, free, total, started, messages } = view.system;
    $("system-state").innerHTML = row(`版本 ${version}`, `${when(started)} 启动`) + row("数据所在的磁盘", `还剩 ${size(free)}，共 ${size(total)}`);
    $("device-list").innerHTML =
      view.devices.map((device) => row(PROGRAMS[device.client] || device.client || device.name, [device.userName, when(device.lastSeen)].filter(Boolean).join(" · "))).join("") ||
      '<p class="hint">还没有。</p>';
    $("messages").textContent = messages.join("\n") || "没有记录。";
  }

  function renderOnline() {
    const { online, ai } = view;
    if (!online) return;
    $("online-on").checked = online.on;
    const parts = [`查到 ${number(online.found)} 首`, `没查到 ${number(online.none)} 首`];
    if (online.busy) parts.unshift(`正在核对 ${number(online.done)} / ${number(online.total)} 首`);
    $("online-state").textContent = `${parts.join("，")}。${online.busy ? "为了不给网站添麻烦，几秒查一首，几万首要一两天，可以关掉这个页面。" : ""}`;
    $("source-list").innerHTML = online.sources
      .map(
        (one) =>
          `<div class="setting"><label class="what" for="source-${one.key}"><b>${escapeHtml(one.name)}</b><small>${one.official ? "公开接口" : "非官方接口，可能哪天就不能用"}${one.on && one.rests ? ` · 对方限制了次数，${when(one.rests)} 再试` : ""}</small></label><input id="source-${one.key}" type="checkbox" data-source="${one.key}" ${one.on ? "checked" : ""} /></div>`
      )
      .join("");
    $("online-ask").hidden = !online.ask;
    $("ai-kind").value = [...$("ai-kind").options].some((option) => option.value === ai.url) ? ai.url : "";
    $("ai-url").value = ai.url;
    $("ai-model").value = ai.model;
    if (!$("ai-tune").contains(document.activeElement)) {
      $("ai-limit").value = ai.limit / 10;
      $("ai-retry").value = String(ai.retry ?? 2);
    }
    $("ai-key").value = "";
    $("ai-key").placeholder = ai.hasKey ? "已填，不改就空着" : "";
    const set = Boolean(ai.url && ai.model);
    const left = ai.artists + ai.songs + (ai.names || 0) + (ai.pairs || 0) + (ai.press || 0);
    $("ai-picks").checked = Boolean(ai.picks);
    $("ai-picks-setting").hidden = !set;
    state.picks = set && Boolean(ai.picks);
    $("ai-actions").hidden = !set;
    $("ai-try").hidden = $("ai-run").hidden = ai.busy || !left;
    $("ai-stop").hidden = !ai.auto;
    $("ai-forget").hidden = ai.busy || !ai.done;
    $("ai-state").textContent = [
      left
        ? `还要问 AI：${[
            ai.pairs && `${number(ai.pairs)} 对疑似重复`,
            ai.songs && `${number(ai.songs)} 首不知道歌手的歌`,
            ai.names && `${number(ai.names)} 个歌手名`,
            ai.artists && `${number(ai.artists)} 位歌手的风格`,
            ai.press && `${number(ai.press)} 首定不了风格的歌`
          ]
            .filter(Boolean)
            .join("、")}，大约要 ${number(Math.ceil(ai.estimate / 10_000))} 万 token`
        : "没有要问 AI 的了",
      set && `这个月用了 ${(ai.tokens / 10_000).toFixed(1)} 万，上限 ${number(ai.limit / 10)} 万`,
      ai.busy && "正在处理",
      online.busy && left && "网上还没核对完，等核对完再问更省钱",
      ai.problem && (ai.busy ? ai.problem : `上次停在：${ai.problem}`)
    ]
      .filter(Boolean)
      .map((text) => `${text.replace(/。$/, "")}。`)
      .join("");
  }

  function renderUpdate() {
    const { update, system } = view;
    if (!update) return;
    $("update-auto").checked = update.auto;
    $("update-version").textContent = `现在是 ${system.version}`;
    $("update-state").textContent = update.next
      ? `有新版 ${update.next}${update.next === update.bad ? "，上次没能启动，已退回" : update.problem ? `，${update.problem}` : update.auto ? "，没人听歌时自动装" : ""}`
      : update.problem || (update.checked ? `已是最新，${when(update.checked)} 查过` : "还没查过");
    $("app-links").hidden = !update.apps;
    if (update.apps) for (const kind of ["android", "watch", ...(update.pc ? ["pc"] : [])]) $(`link-${kind}`).href = state.client.appUrl(kind);
    $("link-pc").hidden = !update.pc;
    $("update-check").textContent = update.next ? "现在升级" : "检查新版";
  }

  // --- songs that would not play

  const VERDICTS = {
    "": "还没检查，几分钟内会查",
    fine: "NAS 查过，文件是好的，多半是当时网络断了",
    empty: "空文件，没下载完整",
    locked: "加密的下载，只有原来的音乐软件能打开",
    undecodable: "这种格式没有公开的解码办法",
    unreadable: "文件坏了，读不出声音",
    cut: "文件不完整，后面缺一截"
  };
  const CAUSES = {
    zeros: "文件里全是空的，没下载完整",
    page: "里面是网页，不是歌，下载错了",
    tag: "只有歌名，没有声音，没下载完整"
  };
  let failed = { list: [] };
  const why = (one) =>
    [
      one.verdict === "cut" ? `文件不完整，只有 ${Math.round((one.seconds / one.duration) * 100)}%` : CAUSES[one.cause] || VERDICTS[one.verdict] || one.verdict,
      one.instead && "已自动改放曲库里另一份好的"
    ]
      .filter(Boolean)
      .join("，");
  function showFailed() {
    $("failed-list").innerHTML =
      failed.list
        .slice(0, 200)
        .map((one) =>
          row(
            [one.title || one.file.split("/").pop(), one.artist].filter(Boolean).join(" — "),
            `${why(one)} · ${one.times ? `${one.device || "播放时"}跳过 ${one.times} 次` : "定期检查发现"} · ${when(one.at)} · ${one.file}`,
            button("failed-forget", one.key, "不再列出")
          )
        )
        .join("") || '<p class="hint">没有。放不出来的歌会自动记到这里。</p>';
    $("failed-state").textContent = `${failed.swept ? `${when(failed.swept)} 查过全部文件` : "还没查过全部文件，没人听歌时会自动查"}${Number(failed.locked) ? `，其中加密的下载 ${number(Number(failed.locked))} 个` : ""}。`;
    $("failed-send").hidden = !failed.list.length;
    $("failed-send").href = `${ISSUES}?${new URLSearchParams({ title: "放不出来的歌", body: technical() })}`;
  }
  // For the public page of the program: kinds and numbers, no names of songs, files or people.
  function technical() {
    const lines = new Map();
    for (const one of failed.list) {
      const text = [one.type, one.is && one.is !== one.type && `其实是 ${one.is}`, one.verdict || "没查", one.cause, one.verdict === "cut" && `${Math.round((one.seconds / one.duration) * 100)}%`, one.instead && "有替代", (one.said || "").replace(/\S*[/\\]\S*/g, "…").slice(0, 100)].filter(Boolean).join(" | ");
      lines.set(text, (lines.get(text) || 0) + 1);
    }
    return [`版本 ${view.system.version}`, ...[...lines].slice(0, 30).map(([text, count]) => `- ${count} 首：${text}`)].join("\n");
  }
  async function loadFailed(order = "failed", params = {}) {
    try {
      failed = await state.client.admin(order, params);
    } catch (error) {
      return toast(errorMessage(error));
    }
    view.failed = failed.list.length;
    render();
    showFailed();
  }
  $("failed-list").addEventListener("click", (event) => {
    const pressed = event.target.closest("[data-act]");
    if (pressed) loadFailed("failed-forget", { path: pressed.dataset.value });
  });
  $("failed-check").addEventListener("click", async () => {
    await loadFailed("failed-check");
    toast("开始检查。全部文件要没人听歌时才查，几万首大约半小时。");
  });

  let asked = [];
  async function loadAsked() {
    if (!view?.online?.ask) return;
    try {
      ({ list: asked } = await state.client.admin("online-list", { offset: 0 }));
    } catch {
      return;
    }
    $("ask-list").innerHTML = asked
      .map((one) => row(`${one.title} — ${one.artist}`, `文件：${one.file} · ${[one.album, one.source].filter(Boolean).join(" · ")}`, button("yes", one.id, "对") + button("no", one.id, "不对")))
      .join("");
  }
  async function decide(order, ids) {
    if (await change(order, { id: ids })) {
      await loadAsked();
      reload();
    }
  }

  // Sends a change and shows the new state; says whether it worked.
  async function change(order, params, done) {
    if (busy) return false;
    busy = true;
    $("menu").setAttribute("aria-busy", "true");
    try {
      const answer = await state.client.admin(order, params);
      if ("admin" in answer) view = answer;
      render();
      if (done) toast(done);
      return true;
    } catch (error) {
      toast(errorMessage(error));
      return false;
    } finally {
      busy = false;
      $("menu").removeAttribute("aria-busy");
    }
  }

  // A small form in place of the row that was pressed.
  function ask(pressed, html, submit) {
    const holder = pressed.closest(".setting");
    holder.innerHTML = `<form class="route-form">${html}<div class="route-actions"><button class="button primary" type="submit">保存</button><button class="button" type="button" data-act="cancel">取消</button></div></form>`;
    const form = holder.firstElementChild;
    form.querySelector("input")?.focus();
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      submit(form);
    });
  }

  // Asks a second time before something that cannot be undone.
  function sure(pressed, text) {
    if (pressed.dataset.sure) return true;
    pressed.dataset.sure = "1";
    pressed.textContent = text;
    return false;
  }

  const copies = createCopies({ $, state, toast, number, escapeHtml, errorMessage, reload, sure, size, when, pausePlayer });
  $("menu").addEventListener("close", copies.close);
  const names = createNames({ $, state, toast, number, escapeHtml, errorMessage, reload, sure, when });
  $("menu").addEventListener("close", names.close);

  const acts = {
    cancel: () => render(),
    bin() {
      show("clean");
      copies.showBin();
    },
    rename(path, pressed) {
      const { name } = view.folders.find((folder) => folder.path === path);
      ask(pressed, `<label>目录名<input type="text" value="${escapeHtml(name)}" maxlength="40" required /></label>`, async (form) => {
        if (await change("folder-rename", { path, name: form.querySelector("input").value }, "名字已改")) reload();
      });
    },
    async off(path) {
      if (await change("folder-off", { path }, "已停用，这个目录的歌不再列出。收藏和播放次数都留着。")) reload();
    },
    async on(path) {
      if (await change("folder-on", { path }, "已启用")) reload();
    },
    async "remove-folder"(path, pressed) {
      if (!sure(pressed, "确定移除")) return toast("移除后，这些歌的收藏和播放次数也会没有。歌曲文件不会删。");
      if (await change("folder-remove", { path }, "已移除，歌曲文件没有动。")) reload();
    },
    reset(name, pressed) {
      ask(pressed, `<label>${escapeHtml(name)} 的新密码<input type="password" autocomplete="new-password" minlength="6" required /></label>`, (form) =>
        change("password", { name, password: form.querySelector("input").value }, `${name} 的密码已改`)
      );
    },
    async "remove-user"(name, pressed) {
      if (sure(pressed, "确定删除")) await change("user-remove", { name }, `已删除账号 ${name}`);
    },
    limit(name, pressed) {
      const { folders } = view.users.find((user) => user.name === name);
      const ticks = view.folders
        .filter((folder) => folder.id)
        .map((folder) => `<label class="pick"><input type="checkbox" value="${folder.id}" ${!folders || folders.includes(folder.id) ? "checked" : ""} />${escapeHtml(folder.name)}</label>`);
      ask(pressed, `<span>${escapeHtml(name)} 能听</span>${ticks.join("")}`, (form) => {
        const boxes = [...form.querySelectorAll("input")];
        const library = boxes.filter((box) => box.checked).map((box) => box.value);
        change("user-folders", library.length === boxes.length ? { name, all: true } : { name, library }, "已改好");
      });
    },
    async restore(name, pressed) {
      if (!sure(pressed, "确定恢复")) return toast("会回到那天的账号、收藏、歌单和播放次数。现在的先自动备份一份。");
      if (!(await change("restore", { name }))) return;
      toast("正在恢复，服务要重新启动，大约一分钟。");
      await back();
    }
  };

  // Waits until the server has started again.
  async function back() {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    for (let i = 0; i < 60; i += 1) {
      try {
        await state.client.ping();
        location.reload();
        return;
      } catch (error) {
        if (error.code === 40) return location.reload(); // the password of that day
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    toast("服务还没有起来，请到 Container Station 看一下。");
  }

  // --- choosing a folder of the NAS

  const browser = $("folder-browser");
  const close = () => {
    browser.hidden = true;
    browser.innerHTML = "";
  };

  async function browse(path) {
    browser.hidden = false;
    if (!view.share) {
      browser.innerHTML = `<p class="hint">NAS 上装的配置还是旧的。用新版的文件夹重新部署一次，这里就能点选或输入目录。</p>`;
      return;
    }
    let here;
    try {
      here = await state.client.admin("browse", { path });
    } catch (error) {
      toast(errorMessage(error));
      return;
    }
    const below = (name) => (here.path ? `${here.path}/${name}` : name);
    browser.innerHTML = `<form class="route-form"><label>点下面的文件夹，或输入地址<input type="text" value="${escapeHtml(here.host)}" placeholder="/share/Music" autocapitalize="off" autocomplete="off" spellcheck="false" enterkeyhint="go" required /></label>
      <p class="hint">${here.top ? "可以是 /share/Music、/Music，或电脑上看到的 \\\\NAS\\Music。" : here.music ? `这一层有 ${number(here.music)} 首歌，里面的文件夹也会算进来。` : "这一层没有歌，里面的文件夹也会算进来。"}</p>
      <div class="places">${here.top ? "" : `<button type="button" data-go="${escapeHtml(here.parent)}">↑ 上一层</button>`}${here.folders
        .map((name) => `<button type="button" data-go="${escapeHtml(below(name))}">${escapeHtml(name)}</button>`)
        .join("")}</div>
      <div class="route-actions"><button type="submit" class="button primary">添加这个目录</button><button type="button" class="button" data-close>取消</button></div></form>`;
  }

  $("folder-add").addEventListener("click", () => browse(""));
  browser.addEventListener("click", (event) => {
    const pressed = event.target.closest("button");
    if (pressed?.dataset.go !== undefined) browse(pressed.dataset.go);
    else if (pressed && "close" in pressed.dataset) close();
  });
  browser.addEventListener("submit", async (event) => {
    event.preventDefault();
    const path = browser.querySelector("input").value;
    if (!(await change("folder-add", { path }, "已添加，正在读取。大的目录要几分钟。"))) return;
    close();
    reload();
  });

  document.querySelector('[data-panel="start"]').addEventListener("click", (event) => {
    const row = event.target.closest("[data-tab]");
    if (row) show(row.dataset.tab);
  });
  $("menu-back").addEventListener("click", () => show(START));
  $("menu").addEventListener("cancel", (event) => {
    // Choosing no file in the window of the system says “cancel” too.
    if (event.target !== $("menu") || page === START) return;
    event.preventDefault(); // Esc goes one step back first
    show(START);
  });
  for (const id of ["folder-list", "folder-bin", "account-list", "backup-list"]) {
    $(id).addEventListener("click", (event) => {
      const pressed = event.target.closest("[data-act]");
      if (pressed && !busy) acts[pressed.dataset.act](pressed.dataset.value, pressed);
    });
  }
  $("scan-hours").addEventListener("change", () => change("scan-hours", { hours: $("scan-hours").value }, "已改好"));
  $("online-on").addEventListener("change", () => change($("online-on").checked ? "online-on" : "online-off"));
  $("source-list").addEventListener("change", (event) => change(event.target.checked ? "source-on" : "source-off", { name: event.target.dataset.source }));
  $("ask-list").addEventListener("click", (event) => {
    const pressed = event.target.closest("[data-act]");
    if (pressed && !busy) decide(`online-${pressed.dataset.act}`, [pressed.dataset.value]);
  });
  $("ask-all").addEventListener("click", () => decide("online-yes", asked.map((one) => one.id)));

  $("ai-kind").addEventListener("change", () => ($("ai-url").value = $("ai-kind").value));
  const saveAI = (done) =>
    change("ai-set", { url: $("ai-url").value.trim(), key: $("ai-key").value, model: $("ai-model").value.trim() }, done);
  $("ai-tune").addEventListener("submit", (event) => {
    event.preventDefault();
    document.activeElement?.blur();
    change("ai-limit", { limit: Math.round(Number($("ai-limit").value) * 10), retry: $("ai-retry").value }, "已改好");
  });
  $("ai-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!(await saveAI())) return;
    state.ai = Boolean($("ai-url").value && $("ai-model").value);
    if (state.ai) await change("ai-test", {}, "接口能用");
  });
  $("ai-list").addEventListener("click", async () => {
    if (!(await saveAI())) return;
    try {
      const { models } = await state.client.admin("ai-models");
      $("ai-models").innerHTML = models.map((name) => `<option value="${escapeHtml(name)}"></option>`).join("");
      toast(models.length ? `有 ${models.length} 个模型，点“模型”那一格选。` : "接口没有列出模型，请自己填。");
      $("ai-model").focus();
    } catch (error) {
      toast(errorMessage(error));
    }
  });
  $("ai-try").addEventListener("click", async () => {
    if (await change("ai-try", {}, "试好了，到“分类”里看看对不对。")) reload();
  });
  $("ai-picks").addEventListener("change", () => change($("ai-picks").checked ? "ai-picks-on" : "ai-picks-off", {}, "已改好"));
  $("ai-run").addEventListener("click", () => change("ai-run", {}, "开始了，可以关掉这个页面。"));
  $("ai-stop").addEventListener("click", () => change("ai-stop", {}, "已停止"));
  $("ai-forget").addEventListener("click", async () => {
    if (!sure($("ai-forget"), "确定清掉")) return;
    if (await change("ai-forget", {}, "已清掉")) reload();
    $("ai-forget").textContent = "清掉 AI 的结果";
    delete $("ai-forget").dataset.sure;
  });

  $("update-auto").addEventListener("change", () => change($("update-auto").checked ? "update-auto" : "update-manual"));
  $("update-check").addEventListener("click", async () => {
    if (!view.update.next) return change("update-check");
    toast("正在下载新版，装好后会重新启动。");
    if (await change("update-now")) await back();
  });
  $("backup-now").addEventListener("click", () => change("backup", {}, "已备份"));
  $("account-add").addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $("new-user").value.trim();
    if (await change("user-add", { name, password: $("new-user-password").value }, `已添加账号 ${name}`)) event.target.reset();
  });
  $("own-password").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = $("next-password").value;
    if (!(await change("password", { name: state.client.username, current: $("current-password").value, password }))) return;
    event.target.reset();
    newPassword(password);
    toast("密码已改，其他设备要重新登录。");
  });

  return {
    show,
    say,
    // One step back; false on the first page.
    back() {
      if (page === START) return false;
      show(START);
      return true;
    },
    // What the server said while the list was read.
    know(server) {
      ours = Boolean(server);
    },
    async open() {
      const client = state.client;
      view = null;
      $("folder-browser").hidden = true;
      $("clean").hidden = true;
      page = START;
      show(START);
      render();
      if (!ours) return;
      try {
        const answer = await client.admin();
        if (client !== state.client) return;
        view = answer;
        render();
      } catch {
        // offline: the everyday settings are enough
      }
    }
  };
}
