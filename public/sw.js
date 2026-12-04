// BSF Hitting Lab — push notification service worker.
// Registered from /admin.html only (only the admin subscribes).
self.addEventListener("push", (event) => {
  let data = { title: "BSF Hitting Lab", body: "New booking update." };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch (_) {
    // Keep the default text if the payload is not JSON.
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/bsf-logo.webp",
      badge: "/bsf-logo.webp",
      tag: "bsf-lab-booking",
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const all = await clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of all) {
        if (c.url.includes("/admin.html")) {
          await c.focus();
          return;
        }
      }
      await clients.openWindow("/admin.html");
    })()
  );
});
