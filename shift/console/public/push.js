self.addEventListener("push", (event) => {
  const { title, body, link, tag, count } = event.data.json();
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, { body, data: link, tag, icon: "/icon-192.png" }),
      count === undefined ? undefined : self.navigator.setAppBadge?.(count).catch(() => {}),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data, self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const target = windows.find((client) => client.url === url.href);
      if (target) await target.focus();
      else await self.clients.openWindow(url.href);
    })(),
  );
});
