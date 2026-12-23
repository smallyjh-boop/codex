// Music folders and files of this PC, for web/local.js. Only what was picked
// here can be read; nothing is ever written to it.
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");

const TYPES = {
  mp3: "audio/mpeg", flac: "audio/flac", m4a: "audio/mp4", m4b: "audio/mp4", mp4: "audio/mp4", aac: "audio/aac",
  ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", webm: "audio/webm"
};
const MUSIC = Object.keys(TYPES);
// Also listed: words and pictures next to the songs, and formats to explain about.
const LISTED = /\.(mp3|flac|m4a|m4b|mp4|aac|ogg|oga|opus|wav|webm|lrc|ape|wma|dsf|dff|wv|tta|tak|mpc|aiff?)$|^(cover|folder|front|album)\.(jpe?g|png)$/i;

const inside = (root, file) => {
  const way = path.relative(root, file);
  return !way || (way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way));
};

class LocalFiles {
  constructor(file) {
    this.file = file;
    try {
      this.roots = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.roots = []; // folders and single files
    }
  }

  // Single files are shown as one line.
  shown() {
    const folders = this.roots.filter((root) => root.folder).map((root) => ({ id: root.path, name: root.path }));
    const files = this.roots.length - folders.length;
    return files ? folders.concat({ id: "files", name: `单独添加的歌曲 ${files} 首` }) : folders;
  }

  add(paths) {
    const known = new Set(this.roots.map((root) => root.path));
    for (const one of paths) {
      let folder;
      try {
        folder = fs.statSync(one).isDirectory();
      } catch {
        continue;
      }
      if (!path.isAbsolute(one) || (!folder && !LISTED.test(path.basename(one)))) continue;
      if (!known.has(one)) this.roots.push({ path: one, folder });
      known.add(one);
    }
    this.save();
    return paths.length > 0;
  }

  drop(id) {
    this.roots = this.roots.filter((root) => (id === "files" ? root.folder : root.path !== id));
    this.save();
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.roots));
  }

  async list() {
    const files = [];
    const note = async (file, root) => {
      try {
        const { size, mtimeMs } = await fs.promises.stat(file);
        const base = root.folder ? path.dirname(root.path) : path.dirname(file);
        files.push({ id: file, path: path.relative(base, file).split(path.sep).join("/"), size, time: Math.round(mtimeMs), root: root.folder ? root.path : base });
      } catch {
        // gone in the meantime, or not allowed
      }
    };
    const walk = async (folder, root) => {
      let entries = [];
      try {
        entries = await fs.promises.readdir(folder, { withFileTypes: true });
      } catch {
        return; // for example a USB disk that is not plugged in
      }
      for (const entry of entries) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          if (!/^[.$@]/.test(entry.name)) await walk(file, root);
        } else if (entry.isFile() && LISTED.test(entry.name)) await note(file, root);
      }
    };
    for (const root of this.roots) await (root.folder ? walk(root.path, root) : note(root.path, root));
    return [...new Map(files.map((file) => [file.id, file])).values()]; // folders inside each other
  }

  // The real place counts, so a link cannot lead out of the folder.
  async allowed(file) {
    if (!path.isAbsolute(file) || !LISTED.test(path.basename(file))) return false;
    const real = await fs.promises.realpath(file);
    for (const root of this.roots) {
      const top = await fs.promises.realpath(root.path).catch(() => null);
      if (top && (root.folder ? inside(top, real) : top === real)) return true;
    }
    return false;
  }

  // /local/list, and /local/file?id=… whole, by Range, or ?from=…&length=…
  async answer(request, url) {
    try {
      if (url.pathname === "/local/list") return Response.json(await this.list());
      const file = url.searchParams.get("id") || "";
      if (url.pathname !== "/local/file" || !(await this.allowed(file))) return new Response("", { status: 404 });
      const { size } = await fs.promises.stat(file);
      const headers = { "Content-Type": TYPES[path.extname(file).slice(1).toLowerCase()] || "application/octet-stream", "Accept-Ranges": "bytes" };
      let from = 0;
      let to = size - 1;
      let status = 200;
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") || "");
      if (url.searchParams.has("from")) {
        from = Number(url.searchParams.get("from"));
        to = Math.min(to, from + Number(url.searchParams.get("length")) - 1);
      } else if (range && (range[1] || range[2])) {
        from = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        if (range[1] && range[2]) to = Math.min(to, Number(range[2]));
        status = 206;
        headers["Content-Range"] = `bytes ${from}-${to}/${size}`;
      }
      if (!(from <= to)) return new Response("", { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      headers["Content-Length"] = String(to - from + 1);
      return new Response(Readable.toWeb(fs.createReadStream(file, { start: from, end: to })), { status, headers });
    } catch {
      return new Response("", { status: 404 });
    }
  }
}

module.exports = { LocalFiles, MUSIC };
