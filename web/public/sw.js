// Slick service worker (APP-59): makes the app installable and opens it offline.
// Live data (API, sockets, MCP) always goes to the network and is never cached.
const CACHE = "slick-shell-v1";
const SHELL = ["/", "/manifest.webmanifest", "/icon.svg", "/icon-192.png"];
const NETWORK_ONLY = /^\/(api|ws|mcp|cdn-cgi)(\/|$)/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { credentials: "same-origin" }))))
      .catch(() => {}) // Not signed in yet: cache as pages load instead.
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

/** Keeps a copy of good same-origin responses (never Access redirects or errors). */
const keep = (request, response) => {
  if (response.ok && response.type === "basic") {
    const copy = response.clone();
    caches.open(CACHE).then((cache) => cache.put(request, copy));
  }
  return response;
};

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== location.origin || NETWORK_ONLY.test(url.pathname)) return;

  if (request.mode === "navigate") {
    // Network first, so sign-in redirects and new deploys win; the cached shell when offline.
    event.respondWith(
      fetch(request)
        .then((response) => keep(new Request("/"), response))
        .catch(() => caches.match("/").then((cached) => cached ?? Response.error())),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    // Built files have content hashes in their names, so a cached copy is always right.
    event.respondWith(caches.match(request).then((cached) => cached ?? fetch(request).then((r) => keep(request, r))));
    return;
  }

  event.respondWith(
    fetch(request)
      .then((r) => keep(request, r))
      .catch(() => caches.match(request).then((c) => c ?? Response.error())),
  );
});
