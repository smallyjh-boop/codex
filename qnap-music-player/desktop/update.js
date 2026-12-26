// Newer versions of the PC app come from the NAS: the pages and the few files of
// this folder, not Electron itself. The NAS signs them with its own key; the key
// seen first is the only one trusted from then on, as Android does with apps.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const NAME = /^(?!.*\.\.)[\w-][\w.-]*(\/[\w-][\w.-]*)*$/;

class Updater {
  constructor(shell, request) {
    this.shell = shell; // see start.js
    this.request = request;
    this.keyFile = path.join(shell.home, "nas-key");
    this.ready = "";
  }

  // address: "/rest/qnapApp.view?kind=pc-update&…&get=1", signed in by the page.
  fetch(address) {
    this.busy = this.busy || this.run(address).finally(() => (this.busy = null));
    return this.busy;
  }

  async run(address) {
    const url = new URL(address, "http://nas");
    if (!/^\/rest\/qnapApp(\.view)?$/.test(url.pathname)) throw new Error("请求不对");
    const ask = async (minutes) => {
      const answer = await this.request(url.pathname + url.search, { signal: AbortSignal.timeout(minutes * 60_000) });
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      return answer;
    };
    url.searchParams.delete("get");
    const { version = "", key = "", sign = "" } = (await (await ask(2)).json())["subsonic-response"]?.qnapApp || {};
    if (!/^\d+\.\d+\.\d+$/.test(version) || !this.shell.newer(version, this.shell.version) || version === this.shell.bad) return { status: "none" };
    if (this.ready === version) return { status: "ready", version };
    const known = fs.existsSync(this.keyFile) ? fs.readFileSync(this.keyFile, "utf8") : "";
    if (!key || (known && known !== key)) return { status: "stranger", version };
    url.searchParams.set("get", "1");
    const raw = Buffer.from(await (await ask(10)).arrayBuffer());
    const right = crypto.verify("sha256", raw, { key: Buffer.from(key, "base64"), format: "der", type: "spki" }, Buffer.from(sign, "base64"));
    if (!right) throw new Error("签名不对");
    const pack = JSON.parse(zlib.gunzipSync(raw, { maxOutputLength: 200 << 20 }));
    if (pack.version !== version) throw new Error("版本不对");
    if (pack.shell > this.shell.shell) return { status: "whole", version }; // needs a newer Electron
    const folder = path.join(this.shell.home, version);
    fs.rmSync(folder, { recursive: true, force: true });
    for (const [name, text] of Object.entries(pack.files)) {
      if (!NAME.test(name)) throw new Error("升级包不对");
      const file = path.join(folder, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(text, "base64"));
    }
    if (!known) fs.writeFileSync(this.keyFile, key);
    this.shell.use(version);
    this.ready = version;
    return { status: "ready", version };
  }
}

module.exports = { Updater };
