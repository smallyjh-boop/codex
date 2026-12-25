// A ten-band equalizer with the usual octave bands. In browsers the sound runs
// through Web Audio only while it is on; off, the file is played untouched.
// The Android app does the same sum itself, see Equalizer.kt.

export const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
export const RANGE = 12; // dB
const KEY = "qmp.eq";
const WIDTH = 1.41; // one octave

export const PRESETS = {
  平直: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  流行: [-1, 0, 1, 2, 3, 3, 1, 0, 0, -1],
  摇滚: [4, 3, 2, 0, -1, -1, 1, 2, 3, 4],
  古典: [2, 2, 1, 0, 0, 0, 0, 1, 2, 3],
  爵士: [2, 2, 1, 1, 0, 0, 0, 1, 2, 2],
  电子: [5, 4, 2, 0, -1, 0, 1, 2, 4, 4],
  人声清楚: [-3, -2, -1, 0, 2, 4, 4, 2, 0, -1],
  低音加强: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  高音加强: [0, 0, 0, 0, 0, 1, 2, 4, 5, 6],
  夜里小声: [4, 3, 2, 0, 0, 1, 1, 2, 2, 1]
};

export function readEqualizer() {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY));
    if (kept?.gains?.length === BANDS.length) return { on: Boolean(kept.on), gains: kept.gains.map((gain) => Math.max(-RANGE, Math.min(RANGE, Number(gain) || 0))) };
  } catch {
    // start fresh
  }
  return { on: false, gains: PRESETS.平直 };
}
export const keepEqualizer = (value) => localStorage.setItem(KEY, JSON.stringify(value));

// Raised bands would clip loud music, so everything is lowered by as much.
export const headroom = (gains) => -Math.max(0, ...gains);

export class WebEqualizer {
  constructor(audio) {
    this.audio = audio;
    this.chain = null;
    this.level = 1; // see loudness.js, where the volume of the player itself is fixed
  }

  // Another player element takes over for the next song.
  follow(audio) {
    this.audio = audio;
    if (this.chain) this.connect(audio);
  }

  connect(audio) {
    const { context, volume, sources } = this.chain;
    if (sources.has(audio)) return;
    sources.add(audio);
    context.createMediaElementSource(audio).connect(volume);
    audio.addEventListener("play", () => context.resume());
  }

  setLevel(level) {
    this.level = level;
    if (this.chain) this.set(this.wanted);
  }

  set({ on, gains }) {
    this.wanted = { on, gains };
    if (!on && !this.chain) return true;
    // Sound from another address without its permission would become silence.
    const source = this.audio.currentSrc;
    if (!this.chain && source && !source.startsWith("blob:") && new URL(source).origin !== location.origin) return false;
    if (!this.chain) {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return false;
      const context = new Context({ latencyHint: "playback" });
      const volume = context.createGain();
      const { destination } = context;
      destination.channelCount = Math.max(2, Math.min(8, destination.maxChannelCount)); // surround sound stays that
      const filters = BANDS.map((frequency) => {
        const filter = context.createBiquadFilter();
        filter.type = "peaking";
        filter.frequency.value = frequency;
        filter.Q.value = WIDTH;
        return filter;
      });
      [volume, ...filters, destination].reduce((from, to) => (from.connect(to), to));
      this.chain = { context, volume, filters, sources: new WeakSet() };
      this.connect(this.audio);
    }
    const { context, volume, filters } = this.chain;
    volume.gain.value = (on ? 10 ** (headroom(gains) / 20) : 1) * this.level;
    filters.forEach((filter, i) => (filter.gain.value = on ? gains[i] : 0));
    context.resume();
    return true;
  }
}
