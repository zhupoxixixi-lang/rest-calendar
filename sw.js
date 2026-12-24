"use strict";
/* 联网时优先取新版，这样更新后不用手动清缓存；断网或网络太慢时用上次存下的版本。 */
const CACHE = "rest-calendar-v2";
const FILES = ["./", "./apple-touch-icon.png"];
const NETWORK_TIMEOUT_MS = 3000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(FILES.map((url) => new Request(url, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

async function fetchAndStore(request, key) {
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(CACHE);
    await cache.put(key, response.clone());
  }
  return response;
}

async function respond(request, key, network) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(key);
  if (!cached) return network;
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS, cached));
  return Promise.race([
    network.then((response) => (response.ok ? response : cached), () => cached),
    timeout
  ]);
}

function isAppPage(url) {
  const scope = new URL(self.registration.scope).pathname;
  const path = new URL(url).pathname;
  return path === scope || path === scope + "index.html";
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  const isNavigation = request.mode === "navigate";
  /* 提醒文件要由系统直接打开；「刷新」按钮用 cache: "reload" 请求，必须真正联网。 */
  if (isNavigation ? !isAppPage(request.url) : request.cache === "reload") return;
  const key = isNavigation ? "./" : request;
  const network = fetchAndStore(request, key);
  event.waitUntil(network.catch(() => {}));
  event.respondWith(respond(request, key, network));
});
