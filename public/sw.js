const CACHE = "lesson-app-v2";
const SHELL = [
  "/", "/index.html", "/css/app.css", "/manifest.webmanifest",
  "/js/app.js", "/js/api.js", "/js/data.js", "/js/firebase.js", "/js/push.js", "/js/util.js",
  "/js/views_auth.js", "/js/views_common.js", "/js/views_student.js", "/js/views_tutor.js",
  "/js/offline-cache.js", "/js/install.js", "/js/sw-register.js",
  "/icons/icon-192.png", "/icons/icon-512.png",
  "/icons/icon-192-maskable.png", "/icons/icon-512-maskable.png",
  "/icons/icon-192-mono.png", "/icons/icon-512-mono.png",
  "/icons/apple-touch-icon.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => caches.open(CACHE).then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})))))
      .then(() => self.clients.claim())
  );
});

// The app is kept so it opens without a connection. The saved copy of the student's
// groups and call links is kept too, so a group lesson can still be joined.
// A copy served from the saved cache is marked, so the app knows it is offline.
async function withOfflineHeader(response) {
  const headers = new Headers(response.headers);
  headers.set("X-From-Cache", "1");
  return new Response(await response.blob(), { status: response.status, statusText: response.statusText, headers: headers });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname === "/api/my/groups") {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
        return res;
      }).catch(() => caches.match(req).then((hit) => hit || new Response(JSON.stringify({ groups: [] }), { headers: { "Content-Type": "application/json" } })))
    );
    return;
  }

  // Other server calls need a connection; they are never saved.
  if (url.pathname.indexOf("/api/") === 0) return;

  event.respondWith(
    fetch(req).then((res) => {
      if (res && res.status === 200 && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
      return res;
    }).catch(() => caches.match(req).then((hit) => (hit ? withOfflineHeader(hit) : caches.match("/index.html"))))
  );
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: "Lesson update", body: event.data ? event.data.text() : "" };
  }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const focused = windows.some((w) => w.focused);
    if (focused) {
      windows.forEach((w) => w.postMessage({ type: "push", payload: data }));
      return;
    }
    await self.registration.showNotification(data.title || "Lesson update", {
      body: data.body || "",
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: data.tag || "lesson-app",
      data: { url: data.url || "/" }
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of windows) {
      if ("focus" in w) {
        await w.focus();
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
