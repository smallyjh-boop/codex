const CACHE_NAME = "qnap-music-shell-v23";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./api.js",
  "./library.js",
  "./text.js",
  "./player.js",
  "./native.js",
  "./saved.js",
  "./recommend.js",
  "./playlists.js",
  "./mixes.js",
  "./home.js",
  "./more.js",
  "./import.js",
  "./covers.js",
  "./place.js",
  "./loudness.js",
  "./center.js",
  "./cast.js",
  "./copies.js",
  "./names.js",
  "./lyrics.js",
  "./eink.js",
  "./eq.js",
  "./local.js",
  "./tags.js",
  "./tidy.js",
  "./artists.js",
  "./manifest.webmanifest",
  "./icon.svg",
  "./icon-180.png",
  "./icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    /^\/(rest|server)\//.test(url.pathname) ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  // From the cache at once, so opening never waits for the NAS. Each opening
  // also fetches the current files; they are used the next time.
  if (event.request.mode === "navigate") event.waitUntil(refresh());
  event.respondWith(
    caches.match(event.request.mode === "navigate" ? "./index.html" : event.request).then(
      (cached) => cached || fetch(event.request)
    )
  );
});

// All files or none, so that pages and scripts always belong together.
async function refresh() {
  try {
    const answers = await Promise.all(SHELL.map((file) => fetch(file, { cache: "no-cache" })));
    if (!answers.every((answer) => answer.ok && !answer.redirected)) return;
    const cache = await caches.open(CACHE_NAME);
    const old = await Promise.all(SHELL.map((file) => cache.match(file).then((answer) => answer?.text())));
    const now = await Promise.all(answers.map((answer) => answer.clone().text()));
    if (now.every((text, i) => text === old[i])) return;
    await Promise.all(SHELL.map((file, i) => cache.put(file, answers[i])));
    for (const page of await self.clients.matchAll()) page.postMessage("updated");
  } catch {
    // The NAS is unreachable: the cached files stay.
  }
}
