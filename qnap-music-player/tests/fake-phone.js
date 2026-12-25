// Stands in for the Android side (Bridge.kt) in browser tests. No sound: it
// records commands and reports state the way Engine.kt does.
(() => {
  const saved = JSON.parse(localStorage.getItem("fake.phone") || "{}");
  const s = { queue: "[]", index: -1, playing: false, position: 0, repeat: "off", serial: 0, ...saved, playing: false };
  const net = { home: "", away: "", active: "none", tailscale: false, ...saved.net };
  const files = saved.files || {}; // song id -> bytes
  const calls = [];
  let parts = [];
  const send = (event) => setTimeout(() => window.qnapEvent?.(event));
  const state = () => ({
    serial: s.serial, index: s.index, playing: s.playing, moving: s.playing,
    position: s.position, duration: 100, repeat: s.repeat, sleep: s.sleep || 0, ready: true
  });
  const changed = () => {
    localStorage.setItem("fake.phone", JSON.stringify({ ...s, net, files }));
    send({ type: "state", state: state() });
  };
  const command = (name, action) => (...args) => {
    calls.push([name, ...args]);
    const result = action(...args);
    changed();
    return result;
  };
  window.QnapNative = {
    setFade: command("setFade", () => {}),
    findScreens: command("findScreens", () => send({ type: "screens", places: ["http://192.168.1.9:49152/about.xml"] })),
    setStereo: command("setStereo", () => {}),
    setEven: command("setEven", () => {}),
    deviceId: () => "fake-phone",
    network: () => JSON.stringify(net),
    setAddresses: command("setAddresses", (home, away) => {
      if (home.includes("坏")) return '{"error":"home"}';
      if (!home && !away) return '{"error":"empty"}';
      Object.assign(net, { home, away, active: "home", homeMs: 5, awayMs: -1 });
      return JSON.stringify(net);
    }),
    recheck: () => send({ type: "network", network: net }),
    openTailscale: command("openTailscale", () => {}),
    setAuth: command("setAuth", () => {}),
    logout: command("logout", () => Object.assign(s, { queue: "[]", index: -1, playing: false })),
    addQueue: command("addQueue", (part) => { parts = parts.concat(JSON.parse(part)); }),
    setQueue: command("setQueue", (part, index, serial) => {
      Object.assign(s, { queue: JSON.stringify(parts.concat(JSON.parse(part))), index, serial });
      parts = [];
    }),
    queue: (from, count) => JSON.stringify(JSON.parse(s.queue).slice(from, from + count)),
    find: command("find", () => send({ type: "found", addresses: window.fakeNas || [] })),
    playAt: command("playAt", (index, playing, serial) => Object.assign(s, { index, playing, serial, position: 0 })),
    play: command("play", () => (s.playing = true)),
    pause: command("pause", () => (s.playing = false)),
    seek: command("seek", (position) => (s.position = position)),
    setRepeat: command("setRepeat", (repeat) => (s.repeat = repeat)),
    setSleep: command("setSleep", (seconds, song) => (s.sleep = song ? -1 : seconds)),
    setQuality: command("setQuality", () => {}),
    saved: () => JSON.stringify({ songs: files, done: 0, total: 0 }),
    save: command("save", (songs) => {
      const list = JSON.parse(songs);
      list.forEach(([id], i) => {
        files[id] = 4000000;
        const last = i + 1 === list.length;
        send({ type: "saved", id, bytes: 4000000, done: last ? 0 : i + 1, total: last ? 0 : list.length, finished: last && { saved: list.length } });
      });
    }),
    saveOnWatch: command("saveOnWatch", () => send({ type: "watch", status: "sent" })),
    stopSaving: command("stopSaving", () => {}),
    removeSaved: command("removeSaved", (ids) => JSON.parse(ids).forEach((id) => delete files[id])),
    clearSaved: command("clearSaved", () => Object.keys(files).forEach((id) => delete files[id])),
    stopped: () => {
      const why = localStorage.getItem("fake.stopped") || "";
      localStorage.removeItem("fake.stopped");
      return why;
    },
    sync: () => send({ type: "ready", state: state() })
  };
  window.fakePhone = {
    calls,
    advance: () => { s.index += 1; changed(); }, // next song started in the background
    car: () => { // a list chosen in the car
      Object.assign(s, { queue: JSON.stringify(JSON.parse(s.queue).slice(1)), index: 0, serial: s.serial + 2, playing: true, position: 0 });
      changed();
      send({ type: "queue" });
    },
    asleep: () => { s.sleep = 0; s.playing = false; changed(); }, // the time was up
    network: (change) => { Object.assign(net, change); changed(); send({ type: "network", network: net }); },
    stale: () => send({ type: "state", state: { ...state(), serial: s.serial - 1, index: 0 } })
  };
})();
