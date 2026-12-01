"use strict";

const CACHE_NAME = "watercart-shell-v8";
const APP_SHELL = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/assets/watercart-icon.svg"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache authenticated API responses. A cached /api/me can resurrect
  // a logged-out UI while the server has already revoked the session.
  if (url.pathname.startsWith("/api/")) {
    event.respondWith(fetch(request, { cache: "no-store" }));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then(response => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put("/index.html", copy));
          return response;
        })
        .catch(() => caches.match("/index.html"))
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(cached => {
      const network = fetch(request).then(response => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
        }
        return response;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
self.addEventListener("notificationclick", event => {
  const orderId = event.notification.data && event.notification.data.orderId;
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if ("focus" in client) {
        await client.focus();
        if (orderId) client.postMessage({ type: "WATERCART_OPEN_ORDER", orderId });
        return;
      }
    }
    await self.clients.openWindow("/");
  })());
});

self.addEventListener("push", event => {
  let payload = {};
  try {
    if (event.data) payload = event.data.json();
  } catch (error) {
    payload = { body: event.data ? event.data.text() : "" };
  }
  const orderId = payload.orderId || "";
  const options = {
    body: payload.body || "A new order or delivery update needs your attention. Tap to open WaterCart.",
    icon: payload.icon || "/assets/watercart-icon.svg",
    badge: payload.badge || "/assets/watercart-icon.svg",
    tag: payload.tag || "watercart-background-update",
    renotify: true,
    data: { orderId, url: payload.url || "/" }
  };
  event.waitUntil(self.registration.showNotification(payload.title || "WaterCart · New update", options));
});
