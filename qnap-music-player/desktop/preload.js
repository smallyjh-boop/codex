// The page's side of the PC app; read by web/native.js as `pcApp`.
const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("QnapDesktop", {
  network: () => ipcRenderer.sendSync("network"),
  setAddresses: (home, away) => ipcRenderer.sendSync("setAddresses", String(home), String(away)),
  find: () => ipcRenderer.invoke("find"),
  findScreens: () => ipcRenderer.invoke("findScreens"),
  // Newer versions, see update.js
  version: () => ipcRenderer.sendSync("version"),
  upgrade: (address) => ipcRenderer.invoke("upgrade", String(address)),
  restart: () => ipcRenderer.send("restart"),
  recheck: () => ipcRenderer.send("recheck"),
  // Music on this PC, see local.js
  localRoots: () => ipcRenderer.invoke("localRoots"),
  localPick: (kind) => ipcRenderer.invoke("localPick", String(kind)),
  localDrop: (id) => ipcRenderer.invoke("localDrop", String(id)),
  localDropped: (files) => ipcRenderer.invoke("localDropped", files.map((file) => webUtils.getPathForFile(file))),
  openTailscale: () => ipcRenderer.send("openTailscale"),
  onNetwork: (listener) => ipcRenderer.on("network", (_event, state) => listener(state))
});
