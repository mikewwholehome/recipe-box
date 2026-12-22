// Service worker: lets the app install on Android and open quickly.
// Pages and code come from the network first, with a saved copy as backup.
// Recipe data (Supabase) is never cached here.
const CACHE = "recipe-box-v8";
const SHELL = ["./", "index.html", "styles.css", "app.js", "voice.js", "bookmarklet.js", "recipe-parser.js", "config.js", "manifest.webmanifest", "icons/icon.svg", "vendor/supabase-2.120.1.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: "reload" })))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin) return;

  event.respondWith(
    // "no-cache" asks GitHub whether the file changed (cheap when it hasn't),
    // so updates show up the next time the app opens instead of up to 10
    // minutes later.
    fetch(req.url, { cache: "no-cache", credentials: "same-origin" })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: sameOrigin }).then((hit) => hit || caches.match("./"))),
  );
});
