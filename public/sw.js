'use strict';
// 오늘숙제 서비스 워커 — 웹 푸시 알림 표시와 탭 시 웹앱 열기.
// 오프라인 캐시는 하지 않습니다(채점은 서버가 필요해요).

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || '오늘숙제';
  const options = {
    body: data.body || '숙제할 시간이에요. 사진 올려서 채점해요.',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: data.url || '/' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        await client.focus();
        if ('navigate' in client) {
          try { await client.navigate(url); } catch { /* 이미 열려 있으면 그대로 둡니다 */ }
        }
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
