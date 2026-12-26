// Starts the PC app: the newest version that was fetched from the NAS (see
// update.js), or the one that came with this program. A version that does not
// come up twice is given up.
const { app } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

if (process.env.QNAP_MUSIC_DATA) app.setPath("userData", process.env.QNAP_MUSIC_DATA); // for tests

const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const packed = read(path.join(__dirname, "version.json")) || {
  version: fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim(),
  shell: require("./package.json").shell
};
const newer = (a, b) => {
  const [x, y] = [a, b].map((text) => String(text).split(".").map(Number));
  const at = x.findIndex((part, i) => part !== y[i]);
  return at >= 0 && x[at] > y[at];
};

const home = path.join(app.getPath("userData"), "versions");
const file = path.join(home, "current.json");
const state = read(file) || {};
const keep = () => {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(`${file}.new`, JSON.stringify(state));
  fs.renameSync(`${file}.new`, file);
};

let version = packed.version;
let folder = __dirname;
if (/^\d+\.\d+\.\d+$/.test(state.version || "") && newer(state.version, packed.version)) {
  if (state.tries >= 2) Object.assign(state, { version: "", tries: 0, bad: state.version });
  else {
    state.tries = (state.tries || 0) + 1;
    version = state.version;
    folder = path.join(home, version);
  }
  keep();
}

global.qnapShell = {
  version,
  shell: packed.shell,
  bad: state.bad || "",
  home,
  newer,
  // The next start runs this one.
  use(next) {
    Object.assign(state, { version: next, tries: 0 });
    keep();
  },
  // Up and running: what is older can go.
  settled() {
    if (state.version === version && state.tries) {
      state.tries = 0;
      keep();
    }
    for (const name of fs.existsSync(home) ? fs.readdirSync(home) : []) {
      if (/^\d+\.\d+\.\d+$/.test(name) && ![version, state.version].includes(name)) fs.rmSync(path.join(home, name), { recursive: true, force: true });
    }
  }
};

if (folder === __dirname) require("./main.js");
else {
  try {
    require(path.join(folder, "main.js"));
  } catch (error) {
    console.error(error);
    Object.assign(state, { version: "", tries: 0, bad: version });
    keep();
    app.relaunch();
    app.exit(1);
  }
}
