import "./before.js";
import { network } from "./server.js";
import "../web/app.js";

const $ = (id) => document.getElementById(id);
$("demo-network").addEventListener("change", () => {
  network.up = $("demo-network").checked;
  $("demo-state").textContent = network.up ? "NAS 已连接" : "NAS 已断开";
  $("offline-retry").click(); // the player notices at once
});
