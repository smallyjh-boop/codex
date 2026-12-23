// Stands in for the Android side (Bridge.kt) in browser tests. No sound: it
// records commands and reports state the way Engine.kt does.
(() => {
  const saved = JSON.parse(localStorage.getItem("fake.phone") || "{}");
  const s = { queue: "[]", index: -1, playing: false, position: 0, repeat: "off", serial: 0, ...saved, playing: false };
  const net = { home: "", away: "", active: "none", tailscale: false, ...saved.net };
  const calls = [];
  const send = (event) => setTimeout(() => window.qnapEvent?.(event));
  const state = () => ({
    serial: s.serial, index: s.index, playing: s.playing, moving: s.playing,
    position: s.position, duration: 100, repeat: s.repeat, ready: true
  });
  const changed = () => {
    localStorage.setItem("fake.phone", JSON.stringify({ ...s, net }));
    send({ type: "state", state: state() });
  };
  const command = (name, action) => (...args) => {
    calls.push([name, ...args]);
    const result = action(...args);
    changed();
    return result;
  };
  window.QnapNative = {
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
    setQueue: command("setQueue", (queue, index, serial) => Object.assign(s, { queue, index, serial })),
    queue: () => s.queue,
    playAt: command("playAt", (index, playing, serial) => Object.assign(s, { index, playing, serial, position: 0 })),
    play: command("play", () => (s.playing = true)),
    pause: command("pause", () => (s.playing = false)),
    seek: command("seek", (position) => (s.position = position)),
    setRepeat: command("setRepeat", (repeat) => (s.repeat = repeat)),
    setQuality: command("setQuality", () => {}),
    sync: () => send({ type: "ready", state: state() })
  };
  window.fakePhone = {
    calls,
    advance: () => { s.index += 1; changed(); }, // next song started in the background
    network: (change) => { Object.assign(net, change); changed(); send({ type: "network", network: net }); },
    stale: () => send({ type: "state", state: { ...state(), serial: s.serial - 1, index: 0 } })
  };
})();
