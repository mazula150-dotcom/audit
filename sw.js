/* =============================================================
 * sw.js — service worker
 *
 * Назначение:
 *   1. Приложение запускается как «установленное» (PWA).
 *   2. Файлы приложения кэшируются, поэтому оно открывается даже
 *      без интернета (данные всё равно в браузере).
 *
 * Стратегия:
 *   • HTML / JS / CSS / картинки — «сначала кэш, потом сеть» (быстро и офлайн);
 *   • при обновлении файлов на GitHub меняется версия ?v=… в адресах —
 *     тогда старый кэш сбрасывается (см. активацию).
 *   • запросы к GitHub API и Яндекс.Диску НЕ кэшируем никогда.
 * ============================================================= */
'use strict';

const CACHE = 'audit-app-v1';   // меняется при обновлении приложения

/* Что кладём в кэш сразу при установке (без версии — чтобы не зависеть от ?v=) */
const PRECACHE = [
  './audit-app.html',
  './index.html',
  './css/app.css',
  './css/mobile.css',
  './js/00-config.js',
  './js/01-xlsxio.js',
  './js/02-checklist.js',
  './js/03-export.js',
  './js/04-summary.js',
  './js/05-photos.js',
  './js/06-digest.js',
  './js/07-sync.js',
  './js/08-gist.js',
  './js/10-app.js',
  './vendor/jszip.min.js',
  './img/logo.png',
  './img/icon-192.png',
  './img/icon-512.png',
  './manifest.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE).catch(() => {
      // отдельные файлы могут не найтись (например, при неполной загрузке) —
      // не роняем установку, а догружаем по одному
      return Promise.all(PRECACHE.map((u) => cache.add(u).catch(() => null)));
    })).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // не кэшируем обращения к внешним API (GitHub, Яндекс) и к file://
  if (url.origin !== self.location.origin) return;

  // «сначала кэш, потом сеть» для всех файлов приложения
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) {
        // обновляем кэш в фоне (stale-while-revalidate)
        const network = fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        }).catch(() => null);
        return cached;
      }
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => caches.match('./audit-app.html'));
    })
  );
});
