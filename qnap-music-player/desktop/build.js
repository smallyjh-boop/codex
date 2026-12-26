// Makes a folder that runs by double-clicking "QNAP Music.exe", and a zip of it:
//   node build.js [win32|linux|darwin] [x64|arm64]
const { packager } = require("@electron/packager");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const [platform = "win32", arch = "x64"] = process.argv.slice(2);
(async () => {
  const [folder] = await packager({
    dir: __dirname,
    out: path.join(__dirname, "dist"),
    platform,
    arch,
    overwrite: true,
    icon: path.join(__dirname, "icon.ico"),
    asar: false,
    ignore: [/^\/node_modules/, /^\/dist/, /^\/package-lock/, /^\/build\.js/, /^\/pack\.js/, /^\/test\.cjs/, /^\/README/],
    win32metadata: { FileDescription: "QNAP Music", ProductName: "QNAP Music" },
    afterCopy: [
      ({ buildPath }) => {
        fs.cpSync(path.join(__dirname, "..", "web"), path.join(buildPath, "web"), {
          recursive: true,
          filter: (file) => !/README\.md$/.test(file)
        });
        const version = fs.readFileSync(path.join(__dirname, "..", "VERSION"), "utf8").trim();
        fs.writeFileSync(path.join(buildPath, "version.json"), JSON.stringify({ version, shell: require("./package.json").shell }));
      }
    ]
  });
  // Only these two languages are needed; the rest is 40 MB.
  const locales = path.join(folder, "locales");
  if (fs.existsSync(locales)) {
    for (const file of fs.readdirSync(locales)) if (!/^(zh-CN|en-US)\.pak$/.test(file)) fs.rmSync(path.join(locales, file));
  }
  const zip = `${folder}.zip`;
  fs.rmSync(zip, { force: true });
  if (process.platform === "win32") {
    execFileSync("powershell", ["Compress-Archive", "-Path", folder, "-DestinationPath", zip]);
  } else {
    execFileSync("zip", ["-qry", zip, path.basename(folder)], { cwd: path.dirname(folder) });
  }
  console.log(zip);
})();
