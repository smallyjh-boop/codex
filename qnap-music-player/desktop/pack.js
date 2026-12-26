// The small package installed versions of the PC app upgrade themselves with:
//   node pack.js <folder>
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const CODE = ["main.js", "preload.js", "local.js", "network.js", "update.js", "icon.ico"];

function pack(version = fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim()) {
  const files = {};
  const add = (name, file) => (files[name] = fs.readFileSync(file).toString("base64"));
  for (const name of CODE) add(name, path.join(__dirname, name));
  const web = path.join(__dirname, "..", "web");
  for (const name of fs.readdirSync(web, { recursive: true })) {
    const file = path.join(web, name);
    if (fs.statSync(file).isFile() && !name.endsWith(".md")) add(`web/${name.split(path.sep).join("/")}`, file);
  }
  return { version, shell: require("./package.json").shell, files };
}

module.exports = { pack, zipped: (value) => zlib.gzipSync(JSON.stringify(value), { level: 9 }) };

if (require.main === module) {
  const file = path.join(process.argv[2], "qnap-music-pc-update.json.gz");
  fs.writeFileSync(file, module.exports.zipped(pack()));
  console.log(file, fs.statSync(file).size);
}
