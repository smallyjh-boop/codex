// Which address reaches the NAS right now: the home network when possible,
// otherwise Tailscale. The same rules as Network.kt and Address.kt on the phone.
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const os = require("node:os");

const DEFAULT_PORT = 18090;
const FRESH_MS = 60_000;

// Accepts "192.168.1.10", "nas.tail1234.ts.net" or a full URL; null if it is no address.
function normalize(input) {
  const text = input.trim().replace(/\/+$/, "");
  if (!text || text.endsWith(":")) return null;
  const typedScheme = text.includes("://");
  // "tailscale serve" publishes ts.net names over https on the normal port.
  const serve = !typedScheme && /^[\w.-]+\.ts\.net$/i.test(text);
  let url;
  try {
    url = new URL(typedScheme ? text : `${serve ? "https" : "http"}://${text}`);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || !/^[\w.-]+$|^\[/.test(url.hostname)) return null;
  const typedPort = /:\d+$/.test(text.replace(/^\w+:\/\//, "").split("/")[0]);
  if (!typedPort && !typedScheme && !serve) url.port = String(DEFAULT_PORT);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const isTailscaleIp = (ip) => {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
};

// Every address next to ours in a home network, with the usual port.
function neighbours(ip) {
  if (!/^(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(ip)) return [];
  const [, net, own] = ip.match(/^(.*)\.(\d+)$/);
  const list = [];
  for (let i = 1; i < 255; i += 1) if (i !== Number(own)) list.push(`http://${net}.${i}:${DEFAULT_PORT}`);
  return list;
}

const knock = (base) =>
  new Promise((resolve) => {
    const { hostname, port } = new URL(base);
    const socket = net.connect({ host: hostname, port: Number(port), timeout: 1000 });
    const end = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.on("connect", () => end(true)).on("timeout", () => end(false)).on("error", () => end(false));
  });

// Asks the home network for televisions and loudspeakers; the NAS cannot always
// hear their answers itself, see server/cast.go. Takes a few seconds.
async function findScreens(own = Object.values(os.networkInterfaces()).flat().map((one) => one.address), wait = 3500) {
  const question =
    'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n';
  // AirPlay devices: "who is _raop._tcp.local?" The NAS reads the answers itself.
  const airplay = Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
    ...["_raop", "_tcp", "local"].map((part) => Buffer.from(String.fromCharCode(part.length) + part)),
    Buffer.from([0, 0, 12, 0, 1])
  ]);
  const found = new Set();
  const ask = (address) =>
    new Promise((resolve) => {
      const socket = dgram.createSocket("udp4");
      const end = () => {
        try {
          socket.close();
        } catch {
          // closed already
        }
        resolve();
      };
      socket.on("error", end);
      socket.on("message", (answer, from) => {
        if (from.port === 5353) return found.add(`mdns|${from.address}|${answer.toString("base64url")}`);
        const place = /^location:\s*(http:\/\/\S+)/im.exec(answer.toString())?.[1];
        if (place) found.add(place);
      });
      socket.bind(0, address, () => {
        const send = () => {
          socket.send(question, 1900, "239.255.255.250", () => {});
          socket.send(airplay, 5353, "224.0.0.251", () => {});
        };
        send();
        const again = setTimeout(send, 1000);
        setTimeout(() => {
          clearTimeout(again);
          end();
        }, wait);
      });
    });
  await Promise.all([...new Set(own)].filter((address) => neighbours(address).length).map(ask));
  return [...found];
}

class Network {
  constructor(file, fetch, onChange) {
    this.file = file;
    this.fetch = fetch;
    this.onChange = onChange;
    this.active = null; // "home", "away" or null
    this.ms = {};
    this.checkedAt = 0;
    try {
      this.addresses = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.addresses = { home: "", away: "" };
    }
  }

  setAddresses(home, away) {
    const values = {};
    for (const [name, text] of Object.entries({ home, away })) {
      const value = normalize(text);
      if (value === null && text.trim()) return { error: name };
      values[name] = value || "";
    }
    if (!values.home && !values.away) return { error: "empty" };
    this.addresses = values;
    fs.writeFileSync(this.file, JSON.stringify(values));
    this.active = null;
    this.ms = {};
    this.checkedAt = 0;
    return this.state();
  }

  state() {
    const state = { ...this.addresses, active: this.active || "none", tailscale: this.tailscale() };
    for (const [name, ms] of Object.entries(this.ms)) state[`${name}Ms`] = ms;
    return state;
  }

  tailscale() {
    return Object.values(os.networkInterfaces()).flat().some((address) => isTailscaleIp(address.address));
  }

  async base() {
    if (!this.active || Date.now() - this.checkedAt > FRESH_MS) await this.check();
    if (!this.active) throw new Error("NAS unreachable");
    return this.addresses[this.active];
  }

  // Tests both at once; home wins if it answers, even when slower.
  check() {
    this.checking = this.checking || this.runCheck().finally(() => (this.checking = null));
    return this.checking;
  }

  async runCheck() {
    const before = this.active;
    const probes = {};
    for (const name of ["home", "away"]) if (this.addresses[name]) probes[name] = this.probe(name);
    const ms = {};
    let winner = null;
    for (const [name, probe] of Object.entries(probes)) {
      ms[name] = await probe;
      if (!winner && ms[name] >= 0) winner = name;
    }
    this.ms = ms;
    this.active = winner;
    this.checkedAt = Date.now();
    if (before !== winner) this.onChange();
  }

  // Without credentials: a stranger's device that happens to have the same
  // address must not receive the login token.
  probe(name) {
    return this.ask(this.addresses[name], name === "home" ? 1500 : 5000);
  }

  // Asks every device of the home network whether it is the NAS; takes a few seconds.
  async find(own = Object.values(os.networkInterfaces()).flat().map((one) => one.address)) {
    const waiting = [...new Set(own.flatMap(neighbours))];
    const found = [];
    const worker = async () => {
      for (let base; (base = waiting.shift()); ) if ((await knock(base)) && (await this.ask(base, 4000)) >= 0) found.push(base);
    };
    await Promise.all(Array.from({ length: 64 }, worker));
    return found.sort();
  }

  async ask(base, timeout) {
    const start = Date.now();
    try {
      const answer = await this.fetch(`${base}/rest/ping.view?f=json`, {
        signal: AbortSignal.timeout(timeout)
      });
      return (await answer.text()).includes("subsonic-response") ? Date.now() - start : -1;
    } catch {
      return -1;
    }
  }

  // Sends a request such as "/rest/ping.view?…", switching address once if the first fails.
  async request(pathAndQuery, options) {
    for (let attempt = 0; ; attempt += 1) {
      const base = await this.base();
      try {
        return await this.fetch(base + pathAndQuery, options);
      } catch (error) {
        if (options.signal?.aborted || attempt) throw error;
        this.checkedAt = 0;
      }
    }
  }
}

module.exports = { Network, findScreens, normalize, neighbours, isTailscaleIp };
