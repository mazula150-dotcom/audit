/**
 * 08-gist.js — синхронизация через приватный Gist GitHub.
 *
 * Почему Gist, а не Яндекс.Диск:
 *   • api.github.com поддерживает CORS — браузер может И ЧИТАТЬ, И ПИСАТЬ;
 *   • Яндекс.Диск отдаёт файлы через downloader.*.yandex.ru, где CORS нет,
 *     поэтому прочитать файл из браузера невозможно в принципе;
 *   • Gist не требует репозитория на диске — один файл данных в облаке.
 *
 * Токен: личный personal access token GitHub со scope «gist».
 *   Создаётся на https://github.com/settings/tokens — хранится только
 *   в localStorage этого браузера и никуда больше не уходит.
 */
(function (global) {
  'use strict';

  const G = {};

  const API = 'https://api.github.com';
  const LS = {
    token: 'aa:github:token',
    login: 'aa:github:login',
    gistId: 'aa:github:gist',
    lastSync: 'aa:github:lastsync',
  };
  const FILE = 'audit-data.json';
  const DESC = 'Аудит — данные приложения (автоматически)';

  /* -------------------------------------------------------------
   * 1. Настройки и токен
   * ----------------------------------------------------------- */
  G.getToken = function () {
    try { return localStorage.getItem(LS.token) || ''; } catch (e) { return ''; }
  };
  G.setToken = function (t) {
    try {
      const v = String(t || '').trim();
      if (v) localStorage.setItem(LS.token, v);
      else localStorage.removeItem(LS.token);
    } catch (e) { /* ignore */ }
  };
  G.getLogin = function () {
    try { return localStorage.getItem(LS.login) || ''; } catch (e) { return ''; }
  };
  G.setLogin = function (l) {
    try { if (l) localStorage.setItem(LS.login, l); } catch (e) { /* ignore */ }
  };
  G.getGistId = function () {
    try { return localStorage.getItem(LS.gistId) || ''; } catch (e) { return ''; }
  };
  G.setGistId = function (id) {
    try { if (id) localStorage.setItem(LS.gistId, id); } catch (e) { /* ignore */ }
  };
  G.getLastSync = function () {
    try { return Number(localStorage.getItem(LS.lastSync)) || 0; } catch (e) { return 0; }
  };
  G.setLastSync = function (t) {
    try { localStorage.setItem(LS.lastSync, String(t || Date.now())); } catch (e) { /* ignore */ }
  };
  G.isConnected = function () { return !!G.getToken(); };

  G.logout = function () {
    try {
      localStorage.removeItem(LS.token);
      localStorage.removeItem(LS.login);
      localStorage.removeItem(LS.lastSync);
      // gistId сохраняем: при повторном входе продолжим работать с тем же файлом
    } catch (e) { /* ignore */ }
  };

  /* -------------------------------------------------------------
   * 2. Запросы к API
   * ----------------------------------------------------------- */
  async function api(path, options) {
    const token = G.getToken();
    if (!token) throw new Error('Не выполнен вход в GitHub.');
    let res;
    try {
      res = await fetch(API + path, Object.assign({}, options || {}, {
        headers: Object.assign({
          Authorization: 'Bearer ' + token,
          Accept: 'application/vnd.github+json',
        }, (options && options.headers) || {}),
      }));
    } catch (e) {
      throw new Error('Нет связи с GitHub. Проверьте интернет.');
    }
    return res;
  }

  async function apiError(res, what) {
    let msg = 'HTTP ' + res.status;
    try {
      const j = await res.json();
      msg = j.message || msg;
    } catch (e) { /* ignore */ }
    if (res.status === 401) msg = 'Токен GitHub недействителен или истёк. Войдите заново.';
    if (res.status === 403) msg = 'GitHub отклонил запрос: ' + msg + ' (проверьте, что у токена есть право «gist»)';
    return new Error((what ? what + ': ' : '') + msg);
  }

  /* -------------------------------------------------------------
   * 3. Проверка входа
   * ----------------------------------------------------------- */
  G.checkAuth = async function () {
    const res = await api('/user');
    if (!res.ok) throw await apiError(res, 'Проверка доступа');
    const u = await res.json();
    G.setLogin(u.login || '');
    return { login: u.login, name: u.name || u.login };
  };

  /* -------------------------------------------------------------
   * 4. Работа с Gist
   * ----------------------------------------------------------- */
  /** Найти свой gist с данными (если ID не сохранён) */
  G.findGist = async function () {
    const saved = G.getGistId();
    if (saved) return saved;

    const res = await api('/gists?per_page=100');
    if (!res.ok) throw await apiError(res, 'Поиск файла данных');
    const list = await res.json();
    const hit = (list || []).find((g) => g.files && g.files[FILE]);
    if (hit) {
      G.setGistId(hit.id);
      return hit.id;
    }
    return null;
  };

  /** Прочитать данные из Gist. Возвращает объект снимка либо null. */
  G.read = async function () {
    const id = await G.findGist();
    if (!id) return null;

    const res = await api('/gists/' + id);
    if (res.status === 404) return null;
    if (!res.ok) throw await apiError(res, 'Чтение данных');

    const g = await res.json();
    const file = g.files && g.files[FILE];
    if (!file) return null;

    // У больших файлов GitHub отдаёт содержимое только по ссылке raw_url
    // (поле content приходит обрезанным, truncated: true).
    let text = file.content;
    if (file.truncated && file.raw_url) {
      let rr;
      try {
        // ВАЖНО: по raw_url токен не передаём — ссылка уже подписана,
        // а заголовок Authorization там не нужен и может помешать.
        rr = await fetch(file.raw_url, { cache: 'no-store' });
      } catch (e) {
        throw new Error('Не удалось прочитать большой файл из Gist: ' + e.message);
      }
      if (!rr.ok) throw new Error('Не удалось прочитать данные из Gist (HTTP ' + rr.status + ')');
      text = await rr.text();
    }
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('Данные в Gist повреждены (не удалось разобрать JSON).');
    }
  };

  /** Записать снимок в Gist (создать при необходимости) */
  G.write = async function (snapshot) {
    const text = JSON.stringify(snapshot);
    const body = {
      description: DESC,
      public: false,
      files: {},
    };
    body.files[FILE] = { content: text };

    const id = await G.findGist();
    let res;
    if (id) {
      res = await api('/gists/' + id, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } else {
      res = await api('/gists', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }
    if (!res.ok) throw await apiError(res, 'Сохранение данных');
    const g = await res.json();
    if (g.id) G.setGistId(g.id);
    return { id: g.id, bytes: text.length };
  };

  /* -------------------------------------------------------------
   * 5. Снимок и слияние (тот же формат, что у Яндекс.Диска)
   * ----------------------------------------------------------- */
  G.buildSnapshot = async function (store) {
    const audits = await store.all('audits');
    const templates = await store.all('templates');
    return {
      format: 'audit-app-snapshot',
      version: 1,
      savedAt: new Date().toISOString(),
      device: G.deviceName(),
      audits: audits.map((a) => ({ ...a })),
      templates: templates.map((t) => ({
        id: t.id, code: t.code, name: t.name, fileName: t.fileName,
        bytes: t.bytes && t.bytes.length !== undefined ? b64(t.bytes) : t.bytes,
      })),
    };
  };

  G.parseSnapshot = function (obj) {
    if (!obj || obj.format !== 'audit-app-snapshot') {
      throw new Error('Неизвестный формат данных в облаке.');
    }
    return obj;
  };

  /** Слить облачный снимок с локальными данными: побеждает более свежая запись */
  G.merge = async function (store, remote) {
    const stats = { added: 0, updated: 0, skipped: 0, templatesAdded: 0, templatesUpdated: 0 };
    const ts = (x) => {
      const t = Date.parse(x.updatedAt || x.createdAt || 0);
      return isNaN(t) ? 0 : t;
    };

    for (const ra of remote.audits || []) {
      const local = await store.get('audits', ra.id);
      if (!local) {
        await store.put('audits', ra);
        stats.added++;
      } else if (ts(ra) > ts(local)) {
        await store.put('audits', ra);
        stats.updated++;
      } else {
        stats.skipped++;
      }
    }

    for (const rt of remote.templates || []) {
      const local = await store.get('templates', rt.id);
      const t = rt.bytes && typeof rt.bytes === 'string' && rt.bytes.indexOf('{') < 0 ? unb64(rt.bytes) : rt.bytes;
      const rec = Object.assign({}, rt, { bytes: t });
      if (!local) {
        await store.put('templates', rec);
        stats.templatesAdded++;
      } else if (ts(rt) > ts(local)) {
        await store.put('templates', rec);
        stats.templatesUpdated++;
      }
    }
    return stats;
  };

  /* -------------------------------------------------------------
   * 6. Основные операции
   * ----------------------------------------------------------- */
  G.push = async function (store) {
    await G.checkAuth();
    const snap = await G.buildSnapshot(store);
    const r = await G.write(snap);
    G.setLastSync();
    return { bytes: r.bytes, audits: snap.audits.length, templates: snap.templates.length, gistId: r.id };
  };

  G.pull = async function (store) {
    await G.checkAuth();
    const remote = await G.read();
    if (!remote) throw new Error('В облаке ещё нет данных. Сначала выгрузите свои.');
    const stats = await G.merge(store, G.parseSnapshot(remote));
    G.setLastSync();
    return stats;
  };

  G.sync = async function (store) {
    await G.checkAuth();
    const remote = await G.read();
    let pullStats = null;
    if (remote) {
      pullStats = await G.merge(store, G.parseSnapshot(remote));
    }
    const pushInfo = await G.push(store);
    return { pull: pullStats, push: pushInfo };
  };

  /* -------------------------------------------------------------
   * 7. Автоматическая синхронизация
   * ----------------------------------------------------------- */
  let autoTimer = null;
  let autoBusy = false;
  const listeners = [];

  G.onAuto = function (fn) {
    listeners.push(fn);
    return function () {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  };
  function emit(evt) {
    for (const fn of listeners) {
      try { fn(evt); } catch (e) { /* ignore */ }
    }
  }

  G.autoSync = async function (store) {
    if (autoBusy) return null;
    if (!G.getToken()) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    autoBusy = true;
    try {
      emit({ type: 'start' });
      const r = await G.sync(store);
      emit({ type: 'done', result: r });
      return r;
    } catch (e) {
      if (/401|недействителен/i.test(e.message || '')) {
        G.logout();
        emit({ type: 'auth-lost', error: e });
      } else {
        emit({ type: 'error', error: e });
      }
      return null;
    } finally {
      autoBusy = false;
    }
  };

  G.startAuto = function (store, minutes) {
    G.stopAuto();
    const cfg = global.APP_CONFIG || {};
    const every = Number(minutes !== undefined ? minutes : cfg.autoSyncMinutes);
    if (!every || every <= 0) return;
    autoTimer = setInterval(() => { G.autoSync(store); }, every * 60 * 1000);
  };
  G.stopAuto = function () {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };
  G.isAutoBusy = function () { return autoBusy; };

  /* -------------------------------------------------------------
   * 8. Копия файлом
   * ----------------------------------------------------------- */
  G.downloadBackup = async function (store) {
    const snap = await G.buildSnapshot(store);
    const name = 'audit-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    return { snap, name, text: JSON.stringify(snap, null, 1) };
  };
  G.importBackup = async function (store, text) {
    let obj;
    try { obj = JSON.parse(text); } catch (e) { throw new Error('Файл не является копией данных.'); }
    return G.merge(store, G.parseSnapshot(obj));
  };

  /* -------------------------------------------------------------
   * утилиты
   * ----------------------------------------------------------- */
  G.deviceName = function () {
    try {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) return 'Android';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'Mac';
      return 'Устройство';
    } catch (e) { return 'Устройство'; }
  };

  function b64(bytes) {
    let s = '';
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s);
  }
  function unb64(str) {
    const bin = atob(str);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  G.LS = LS;
  G.FILE = FILE;

  const root = typeof window !== 'undefined' ? window : global;
  root.GS = G;
  if (typeof module !== 'undefined' && module.exports) module.exports = G;
})(this);
