// The page's side of the PC app; read by web/native.js as `pcApp`.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("QnapDesktop", {
  network: () => ipcRenderer.sendSync("network"),
  setAddresses: (home, away) => ipcRenderer.sendSync("setAddresses", String(home), String(away)),
  recheck: () => ipcRenderer.send("recheck"),
  openTailscale: () => ipcRenderer.send("openTailscale"),
  onNetwork: (listener) => ipcRenderer.on("network", (_event, state) => listener(state))
});
