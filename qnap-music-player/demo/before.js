// Runs before the player. Some viewers show the page in a sandbox where the
// browser's storage is refused; then things are remembered only until it closes.

import { IDBFactory } from "fake-indexeddb";

try {
  window.localStorage.setItem("demo", "1");
} catch {
  const values = new Map();
  Object.defineProperty(window, "localStorage", {
    value: {
      getItem: (key) => (values.has(key) ? values.get(key) : null),
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: (key) => values.delete(key)
    }
  });
}
// Always in memory: the demo starts fresh and leaves nothing on the device.
Object.defineProperty(window, "indexedDB", { value: new IDBFactory() });
// A sandbox refuses this too, and one page has nothing to keep for offline use.
Object.defineProperty(navigator, "serviceWorker", { value: { register: async () => {} } });
window.localStorage.setItem(
  "qmp.session",
  JSON.stringify({ server: "https://demo.local", username: "演示", token: "0".repeat(32), salt: "demo" })
);
