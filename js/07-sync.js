/**
 * sync.js — синхронизация через Яндекс.Диск.
 *
 * Как это устроено (важно понимать ограничения браузерного приложения):
 *  • OAuth по схеме «неявного» потока: response_type=token. Токен приходит
 *    в адресной строке после редиректа — серверный обмен кода не нужен,
 *    потому что в статическом HTML негде хранить client_secret.
 *  • Приложению нужен доступ «к папке приложения» (app:/) либо ко всему Диску.
 *    Файлы кладём в папку приложения, чтобы не трогать остальной Диск.
 *  • Так как страница открыта с file://, редирект после авторизации вернёт
 *    нас на этот же файл с #access_token=... — токен забираем из hash.
 *
 * Что синхронизируем: чек-листы (JSON, включая фотографии) и шаблоны
 * формата (.xlsx). Каждая запись — отдельный файл, поэтому конфликтов
 * «кто перезаписал» меньше; при выгрузке сравниваем updatedAt.
 */
(function (global) {
  'use strict';
  const YS = {};

  const API = 'https://cloud-api.yandex.net/v1/disk';
  const OAUTH = 'https://oauth.yandex.ru/authorize';
  const DIR = 'app:/audit-sync';           // папка приложения на Диске
  const LS = {
    token: 'aa:yandex:token',
    clientId: 'aa:yandex:clientid',
    login: 'aa:yandex:login',
    lastSync: 'aa:yandex:lastsync',
  };

  /* -------------------------------------------------------------
   * 1. Настройки и токен
   * ----------------------------------------------------------- */

  /**
   * Client ID берётся в таком порядке:
   *   1) из config.js (вписан один раз — работает на всех устройствах);
   *   2) из localStorage (введён вручную или из ?client_id=… в адресе).
   */
  YS.getClientId = function () {
    const cfg = global.APP_CONFIG;
    if (cfg && cfg.isConfigured && cfg.isConfigured()) return String(cfg.yandexClientId).trim();
    try { return localStorage.getItem(LS.clientId) || ''; } catch (e) { return ''; }
  };
  YS.setClientId = function (id) {
    try { localStorage.setItem(LS.clientId, String(id || '').trim()); } catch (e) { /* ignore */ }
  };

  /** Client ID задан заранее в config.js — тогда ручной ввод не нужен */
  YS.isConfigured = function () {
    const cfg = global.APP_CONFIG;
    return !!(cfg && cfg.isConfigured && cfg.isConfigured());
  };


  YS.getToken = function () {
    try {
      const raw = localStorage.getItem(LS.token);
      if (!raw) return null;
      const t = JSON.parse(raw);
      if (!t || !t.access_token) return null;
      if (t.expires_at && Date.now() > t.expires_at) return null;   // истёк
      return t;
    } catch (e) { return null; }
  };

  YS.setToken = function (token, expiresIn) {
    const rec = {
      access_token: token,
      expires_in: expiresIn || null,
      expires_at: expiresIn ? Date.now() + Number(expiresIn) * 1000 : null,
      saved_at: Date.now(),
    };
    try { localStorage.setItem(LS.token, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    return rec;
  };

  YS.logout = function () {
    try {
      localStorage.removeItem(LS.token);
      localStorage.removeItem(LS.login);
      localStorage.removeItem(LS.lastSync);
    } catch (e) { /* ignore */ }
  };

  YS.getLogin = function () {
    try { return localStorage.getItem(LS.login) || ''; } catch (e) { return ''; }
  };
  YS.setLogin = function (l) {
    try { localStorage.setItem(LS.login, String(l || '')); } catch (e) { /* ignore */ }
  };

  YS.getLastSync = function () {
    try { return Number(localStorage.getItem(LS.lastSync) || 0); } catch (e) { return 0; }
  };
  YS.setLastSync = function (ts) {
    try { localStorage.setItem(LS.lastSync, String(ts || Date.now())); } catch (e) { /* ignore */ }
  };

  /**
   * Разобрать токен из адресной строки (после редиректа с oauth.yandex.ru).
   * Токен приходит во фрагменте: #access_token=...&expires_in=...
   * @returns {object|null} {access_token, expires_in} либо null
   */
  YS.captureTokenFromUrl = function () {
    const href = String(location.href || '');
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return null;
    const hash = href.slice(hashIdx + 1);
    if (hash.indexOf('access_token') < 0 && hash.indexOf('error') < 0) return null;
    const p = new URLSearchParams(hash);
    const err = p.get('error');
    if (err) {
      YS.clearHash();
      return { error: err, error_description: p.get('error_description') || '' };
    }
    const tok = p.get('access_token');
    if (!tok) return null;
    const exp = p.get('expires_in');
    YS.setToken(tok, exp);
    YS.clearHash();
    return { access_token: tok, expires_in: exp ? Number(exp) : null };
  };

  YS.clearHash = function () {
    try {
      const clean = location.href.split('#')[0];
      history.replaceState(null, '', clean);
    } catch (e) { /* ignore */ }
  };

  /** Сформировать URL страницы авторизации */
  YS.authUrl = function (clientId, redirectUri, opts) {
    opts = opts || {};
    const u = new URL(OAUTH);
    u.searchParams.set('response_type', 'token');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (opts.forceConfirm) u.searchParams.set('force_confirm', 'yes');
    return u.toString();
  };

  /** Открыть окно авторизации */
  YS.authorize = function (clientId) {
    const redirect = String(location.href).split('#')[0];
    const url = YS.authUrl(clientId, redirect);
    const w = window.open(url, 'yandex-oauth', 'width=720,height=760');
    return { url, win: w, blocked: !w };
  };

  /* -------------------------------------------------------------
   * 2. Низкоуровневые HTTP-вызовы к API Диска
   * ----------------------------------------------------------- */
  function authHeader() {
    const t = YS.getToken();
    if (!t) throw new Error('Нет доступа к Яндекс.Диску — подключите диск.');
    return 'OAuth ' + t.access_token;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const url = path.startsWith('http') ? path : API + path;
    const headers = Object.assign({}, opts.headers || {});
    if (!opts.noAuth) headers.Authorization = authHeader();
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
      });
    } catch (e) {
      throw new Error('Нет связи с Яндекс.Диском. Проверьте интернет. (' + e.message + ')');
    }
    if (res.status === 401) throw new Error('Доступ к Диску истёк. Подключите Диск заново.');
    return res;
  }

  /** Ошибка API -> понятный текст */
  async function apiError(res, what) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const j = await res.json();
      if (j && (j.message || j.description || j.error)) {
        msg = (j.message || j.description || j.error) + (j.error ? ' (' + j.error + ')' : '');
      }
    } catch (e) { /* ignore */ }
    return new Error((what ? what + ': ' : '') + msg);
  }

  /** Данные о пользователе / диске (проверка токена) */
  YS.checkAuth = async function () {
    const res = await apiFetch('/?fields=user.login,total_space,used_space');
    if (!res.ok) throw await apiError(res, 'Диск');
    const j = await res.json();
    const login = j && j.user ? j.user.login : '';
    if (login) YS.setLogin(login);
    return { login, total: j.total_space, used: j.used_space };
  };

  /**
   * Создать папку синхронизации (если уже есть — не ошибка).
   *
   * Важные детали API Яндекс.Диска:
   *  • Корень папки приложения `app:/` создаётся САМИМ Яндексом при первом
   *    обращении с токеном на папку приложения. Создавать его через PUT нельзя —
   *    вернётся DiskNotFoundError. Поэтому `app:/` мы не трогаем.
   *  • Вложенную папку создаём сразу одним PUT: если она уже есть, придёт 409,
   *    что тоже нормально.
   */
  YS.ensureDir = async function (path) {
    path = path || DIR;

    // простой путь: app:/audit-sync — создаём одной операцией
    if (/^app:\/[^/]+$/.test(path)) {
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
      if (mk.ok || mk.status === 409) return path;          // 409 = уже существует
      if (mk.status === 404) {
        // корень папки приложения ещё не создан — касаемся его обычным GET,
        // после этого Яндекс его создаст и можно повторить
        await apiFetch('/resources?path=' + encodeURIComponent('app:/'));
        const retry = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
        if (retry.ok || retry.status === 409) return path;
        throw await apiError(retry, 'Создание папки');
      }
      throw await apiError(mk, 'Создание папки');
    }

    // общий случай: создаём по частям, но НЕ трогаем системный корень app:/
    const parts = path.replace(/^app:\//, '').split('/').filter(Boolean);
    let cur = 'app:/';
    for (const part of parts) {
      cur += (cur.endsWith('/') ? '' : '/') + part;
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(cur), { method: 'PUT' });
      if (!mk.ok && mk.status !== 409 && mk.status !== 404) {
        throw await apiError(mk, 'Создание папки');
      }
    }
    return cur;
  };

  /** Список файлов в папке синхронизации */
  YS.list = async function (dir) {
    dir = dir || DIR;
    const fields = '_embedded.items.name,_embedded.items.path,_embedded.items.size,_embedded.items.modified,_embedded.items.resource_id,_embedded.total';
    const res = await apiFetch('/resources?path=' + encodeURIComponent(dir) + '&limit=1000&fields=' + encodeURIComponent(fields));
    if (res.status === 404) return [];
    if (!res.ok) throw await apiError(res, 'Список файлов');
    const j = await res.json();
    const items = (j._embedded && j._embedded.items) || [];
    return items.filter((x) => x && !x.type || x.type !== 'dir');
  };

  /** Загрузить файл (content: Blob|string|Uint8Array) */
  YS.upload = async function (name, content, dir) {
    dir = dir || DIR;
    const path = dir + '/' + name;
    const ures = await apiFetch('/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=true');
    if (!ures.ok) throw await apiError(ures, 'Подготовка загрузки');
    const link = await ures.json();
    let body = content;
    if (typeof content === 'string') body = new Blob([content], { type: 'application/json' });
    let up;
    try {
      up = await fetch(link.href, { method: link.method || 'PUT', body });
    } catch (e) {
      throw new Error('Не удалось передать файл на Диск: ' + e.message);
    }
    if (!up.ok) throw await apiError(up, 'Загрузка файла');
    return path;
  };

  /** Скачать файл как текст/Blob */
  YS.download = async function (path) {
    const res = await apiFetch('/resources/download?path=' + encodeURIComponent(path));
    if (!res.ok) throw await apiError(res, 'Скачивание');
    const j = await res.json();
    let fileRes;
    try {
      fileRes = await fetch(j.href);           // ссылка на хранилище, токен не нужен
    } catch (e) {
      throw new Error('Не удалось скачать файл с Диска: ' + e.message);
    }
    if (!fileRes.ok) throw new Error('Не удалось скачать файл: ' + fileRes.status);
    return fileRes;
  };

  YS.DIR = DIR;
  YS.LS = LS;

  /* -------------------------------------------------------------
   * 3. Формат обмена: «архив» приложения одним файлом
   * ----------------------------------------------------------- */
  const SNAPSHOT = 'audit-snapshot.json';

  /** Собрать снимок для выгрузки из текущих данных */
  YS.buildSnapshot = async function (store) {
    const audits = await store.all('audits');
    const templates = await store.all('templates');
    return {
      format: 'audit-app-snapshot',
      version: 1,
      exportedAt: new Date().toISOString(),
      device: deviceName(),
      audits: audits.map(stripAudit),
      templates: templates.map((t) => ({
        id: t.id, code: t.code, name: t.name, fileName: t.fileName,
        importedAt: t.importedAt,
        summary: t.summary || null,
        bytes: t.bytes ? XIO.bytesToBase64(t.bytes instanceof Uint8Array ? t.bytes : new Uint8Array(t.bytes)) : null,
      })),
    };
  };

  function stripAudit(a) {
    return {
      id: a.id, templateId: a.templateId, code: a.code, name: a.name, site: a.site,
      source: a.source, version: a.version, developedBy: a.developedBy, date1904: a.date1904,
      auditDateSerial: a.auditDateSerial, commission: a.commission, representative: a.representative,
      sections: a.sections, items: a.items, generalComment: a.generalComment,
      actions: a.actions, meta: a.meta, importedPhotos: a.importedPhotos || [],
      createdAt: a.createdAt, updatedAt: a.updatedAt, importedFileName: a.importedFileName,
    };
  }

  function deviceName() {
    try {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) return 'Android';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'Mac';
      return 'Браузер';
    } catch (e) { return 'Устройство'; }
  }
  YS.deviceName = deviceName;

  /** Разбор входящего снимка */
  YS.parseSnapshot = function (text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('Файл синхронизации повреждён.'); }
    if (!j || j.format !== 'audit-app-snapshot') throw new Error('Это не файл синхронизации этого приложения.');
    return j;
  };

  /**
   * Слить входящий снимок с локальными данными.
   * Правило: побеждает запись с более свежим updatedAt.
   * @returns {object} статистика { added, updated, skipped, templatesAdded, templatesUpdated }
   */
  YS.merge = async function (store, snapshot) {
    const stats = { added: 0, updated: 0, skipped: 0, templatesAdded: 0, templatesUpdated: 0 };
    const localAudits = await store.all('audits');
    const byId = new Map(localAudits.map((a) => [a.id, a]));

    for (const inc of snapshot.audits || []) {
      if (!inc || !inc.id) continue;
      const cur = byId.get(inc.id);
      if (!cur) {
        await store.put('audits', inc);
        stats.added++;
      } else {
        const tIn = Date.parse(inc.updatedAt || 0) || 0;
        const tCur = Date.parse(cur.updatedAt || 0) || 0;
        if (tIn > tCur) {
          await store.put('audits', inc);
          stats.updated++;
        } else {
          stats.skipped++;
        }
      }
    }

    for (const inc of snapshot.templates || []) {
      if (!inc || !inc.id) continue;
      const cur = await store.get('templates', inc.id);
      const bytes = inc.bytes ? XIO.base64ToBytes(inc.bytes) : null;
      const rec = {
        id: inc.id, code: inc.code, name: inc.name, fileName: inc.fileName,
        importedAt: inc.importedAt, summary: inc.summary, bytes,
      };
      if (!cur) {
        await store.put('templates', rec);
        stats.templatesAdded++;
      } else {
        // шаблон обновляем, только если локального нет байтов
        if (!cur.bytes && bytes) {
          await store.put('templates', rec);
          stats.templatesUpdated++;
        }
      }
    }
    return stats;
  };

  /** Полная выгрузка локальных данных на Диск (снимок) */
  YS.push = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const snap = await YS.buildSnapshot(store);
    const text = JSON.stringify(snap);
    const name = SNAPSHOT;
    await YS.upload(name, text, DIR);
    YS.setLastSync();
    return { bytes: text.length, audits: snap.audits.length, templates: snap.templates.length, name };
  };

  /** Забрать снимок с Диска и слить с локальными */
  YS.pull = async function (store) {
    await YS.checkAuth();
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    if (!snap) throw new Error('На Диске пока нет данных этого приложения. Сначала загрузите.');
    const res = await YS.download(snap.path);
    const text = await res.text();
    const parsed = YS.parseSnapshot(text);
    const stats = await YS.merge(store, parsed);
    YS.setLastSync();
    return stats;
  };

  /** Обмен «туда и обратно» одним нажатием: сначала забрать чужое, потом отдать своё */
  YS.sync = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    let pullStats = null;
    if (snap) {
      const res = await YS.download(snap.path);
      const parsed = YS.parseSnapshot(await res.text());
      pullStats = await YS.merge(store, parsed);
    }
    const pushInfo = await YS.push(store);
    return { pull: pullStats, push: pushInfo };
  };

  /* -------------------------------------------------------------
   * 4a. Автоматическая синхронизация
   * ----------------------------------------------------------- */
  let autoTimer = null;
  let autoBusy = false;
  const autoListeners = [];

  /** Подписаться на события автоматической синхронизации */
  YS.onAuto = function (fn) {
    autoListeners.push(fn);
    return function () {
      const i = autoListeners.indexOf(fn);
      if (i >= 0) autoListeners.splice(i, 1);
    };
  };

  function emit(evt) {
    for (const fn of autoListeners) {
      try { fn(evt); } catch (e) { console.warn('sync listener', e); }
    }
  }

  /**
   * Однократная автоматическая синхронизация.
   * Молча завершается, если:
   *   • нет токена (пользователь ещё не входил в этом браузере);
   *   • нет сети;
   *   • база на Диске пуста (тогда только выгружаем своё).
   * @returns {object|null} статистика либо null, если синхронизация не выполнялась
   */
  YS.autoSync = async function (store) {
    if (autoBusy) return null;
    if (!YS.getToken()) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    autoBusy = true;
    const t0 = Date.now();
    try {
      emit({ type: 'start' });
      const r = await YS.sync(store);
      emit({ type: 'done', result: r, ms: Date.now() - t0 });
      return r;
    } catch (e) {
      // истёк токен — молча разлогиниваемся, чтобы не мешать диалогами
      if (/истёк|401|авториз/i.test(e.message || '')) {
        YS.logout();
        emit({ type: 'auth-lost', error: e });
      } else {
        emit({ type: 'error', error: e });
      }
      return null;
    } finally {
      autoBusy = false;
    }
  };

  /** Запустить фоновую синхронизацию по таймеру */
  YS.startAuto = function (store, minutes) {
    YS.stopAuto();
    const cfg = global.APP_CONFIG || {};
    const every = Number(minutes !== undefined ? minutes : cfg.autoSyncMinutes);
    if (!every || every <= 0) return;
    autoTimer = setInterval(() => { YS.autoSync(store); }, every * 60 * 1000);
  };

  YS.stopAuto = function () {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };

  YS.isAutoBusy = function () { return autoBusy; };

  /* -------------------------------------------------------------
   * 5. Экспорт/импорт архива файлом (работает без Диска)
   * ----------------------------------------------------------- */
  YS.downloadBackup = async function (store) {
    const snap = await YS.buildSnapshot(store);
    const name = 'audit-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    return { snap, name, text: JSON.stringify(snap, null, 1) };
  };

  YS.importBackup = async function (store, text) {
    return YS.merge(store, YS.parseSnapshot(text));
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.YS = YS;
  if (typeof module !== 'undefined' && module.exports) module.exports = YS;
})(this);
/*/**
 * sync.js — синхронизация через Яндекс.Диск.
 *
 * Как это устроено (важно понимать ограничения браузерного приложения):
 *  • OAuth по схеме «неявного» потока: response_type=token. Токен приходит
 *    в адресной строке после редиректа — серверный обмен кода не нужен,
 *    потому что в статическом HTML негде хранить client_secret.
 *  • Приложению нужен доступ «к папке приложения» (app:/) либо ко всему Диску.
 *    Файлы кладём в папку приложения, чтобы не трогать остальной Диск.
 *  • Так как страница открыта с file://, редирект после авторизации вернёт
 *    нас на этот же файл с #access_token=... — токен забираем из hash.
 *
 * Что синхронизируем: чек-листы (JSON, включая фотографии) и шаблоны
 * формата (.xlsx). Каждая запись — отдельный файл, поэтому конфликтов
 * «кто перезаписал» меньше; при выгрузке сравниваем updatedAt.
 */
(function (global) {
  'use strict';
  const YS = {};

  const API = 'https://cloud-api.yandex.net/v1/disk';
  const OAUTH = 'https://oauth.yandex.ru/authorize';
  const DIR = 'app:/audit-sync';           // папка приложения на Диске
  const LS = {
    token: 'aa:yandex:token',
    clientId: 'aa:yandex:clientid',
    login: 'aa:yandex:login',
    lastSync: 'aa:yandex:lastsync',
  };

  /* -------------------------------------------------------------
   * 1. Настройки и токен
   * ----------------------------------------------------------- */

  /**
   * Client ID берётся в таком порядке:
   *   1) из config.js (вписан один раз — работает на всех устройствах);
   *   2) из localStorage (введён вручную или из ?client_id=… в адресе).
   */
  YS.getClientId = function () {
    const cfg = global.APP_CONFIG;
    if (cfg && cfg.isConfigured && cfg.isConfigured()) return String(cfg.yandexClientId).trim();
    try { return localStorage.getItem(LS.clientId) || ''; } catch (e) { return ''; }
  };
  YS.setClientId = function (id) {
    try { localStorage.setItem(LS.clientId, String(id || '').trim()); } catch (e) { /* ignore */ }
  };

  /** Client ID задан заранее в config.js — тогда ручной ввод не нужен */
  YS.isConfigured = function () {
    const cfg = global.APP_CONFIG;
    return !!(cfg && cfg.isConfigured && cfg.isConfigured());
  };


  YS.getToken = function () {
    try {
      const raw = localStorage.getItem(LS.token);
      if (!raw) return null;
      const t = JSON.parse(raw);
      if (!t || !t.access_token) return null;
      if (t.expires_at && Date.now() > t.expires_at) return null;   // истёк
      return t;
    } catch (e) { return null; }
  };

  YS.setToken = function (token, expiresIn) {
    const rec = {
      access_token: token,
      expires_in: expiresIn || null,
      expires_at: expiresIn ? Date.now() + Number(expiresIn) * 1000 : null,
      saved_at: Date.now(),
    };
    try { localStorage.setItem(LS.token, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    return rec;
  };

  YS.logout = function () {
    try {
      localStorage.removeItem(LS.token);
      localStorage.removeItem(LS.login);
      localStorage.removeItem(LS.lastSync);
    } catch (e) { /* ignore */ }
  };

  YS.getLogin = function () {
    try { return localStorage.getItem(LS.login) || ''; } catch (e) { return ''; }
  };
  YS.setLogin = function (l) {
    try { localStorage.setItem(LS.login, String(l || '')); } catch (e) { /* ignore */ }
  };

  YS.getLastSync = function () {
    try { return Number(localStorage.getItem(LS.lastSync) || 0); } catch (e) { return 0; }
  };
  YS.setLastSync = function (ts) {
    try { localStorage.setItem(LS.lastSync, String(ts || Date.now())); } catch (e) { /* ignore */ }
  };

  /**
   * Разобрать токен из адресной строки (после редиректа с oauth.yandex.ru).
   * Токен приходит во фрагменте: #access_token=...&expires_in=...
   * @returns {object|null} {access_token, expires_in} либо null
   */
  YS.captureTokenFromUrl = function () {
    const href = String(location.href || '');
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return null;
    const hash = href.slice(hashIdx + 1);
    if (hash.indexOf('access_token') < 0 && hash.indexOf('error') < 0) return null;
    const p = new URLSearchParams(hash);
    const err = p.get('error');
    if (err) {
      YS.clearHash();
      return { error: err, error_description: p.get('error_description') || '' };
    }
    const tok = p.get('access_token');
    if (!tok) return null;
    const exp = p.get('expires_in');
    YS.setToken(tok, exp);
    YS.clearHash();
    return { access_token: tok, expires_in: exp ? Number(exp) : null };
  };

  YS.clearHash = function () {
    try {
      const clean = location.href.split('#')[0];
      history.replaceState(null, '', clean);
    } catch (e) { /* ignore */ }
  };

  /** Сформировать URL страницы авторизации */
  YS.authUrl = function (clientId, redirectUri, opts) {
    opts = opts || {};
    const u = new URL(OAUTH);
    u.searchParams.set('response_type', 'token');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (opts.forceConfirm) u.searchParams.set('force_confirm', 'yes');
    return u.toString();
  };

  /** Открыть окно авторизации */
  YS.authorize = function (clientId) {
    const redirect = String(location.href).split('#')[0];
    const url = YS.authUrl(clientId, redirect);
    const w = window.open(url, 'yandex-oauth', 'width=720,height=760');
    return { url, win: w, blocked: !w };
  };

  /* -------------------------------------------------------------
   * 2. Низкоуровневые HTTP-вызовы к API Диска
   * ----------------------------------------------------------- */
  function authHeader() {
    const t = YS.getToken();
    if (!t) throw new Error('Нет доступа к Яндекс.Диску — подключите диск.');
    return 'OAuth ' + t.access_token;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const url = path.startsWith('http') ? path : API + path;
    const headers = Object.assign({}, opts.headers || {});
    if (!opts.noAuth) headers.Authorization = authHeader();
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
      });
    } catch (e) {
      throw new Error('Нет связи с Яндекс.Диском. Проверьте интернет. (' + e.message + ')');
    }
    if (res.status === 401) throw new Error('Доступ к Диску истёк. Подключите Диск заново.');
    return res;
  }

  /** Ошибка API -> понятный текст */
  async function apiError(res, what) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const j = await res.json();
      if (j && (j.message || j.description || j.error)) {
        msg = (j.message || j.description || j.error) + (j.error ? ' (' + j.error + ')' : '');
      }
    } catch (e) { /* ignore */ }
    return new Error((what ? what + ': ' : '') + msg);
  }

  /** Данные о пользователе / диске (проверка токена) */
  YS.checkAuth = async function () {
    const res = await apiFetch('/?fields=user.login,total_space,used_space');
    if (!res.ok) throw await apiError(res, 'Диск');
    const j = await res.json();
    const login = j && j.user ? j.user.login : '';
    if (login) YS.setLogin(login);
    return { login, total: j.total_space, used: j.used_space };
  };

  /**
   * Создать папку синхронизации (если уже есть — не ошибка).
   *
   * Важные детали API Яндекс.Диска:
   *  • Корень папки приложения `app:/` создаётся САМИМ Яндексом при первом
   *    обращении с токеном на папку приложения. Создавать его через PUT нельзя —
   *    вернётся DiskNotFoundError. Поэтому `app:/` мы не трогаем.
   *  • Вложенную папку создаём сразу одним PUT: если она уже есть, придёт 409,
   *    что тоже нормально.
   */
  YS.ensureDir = async function (path) {
    path = path || DIR;

    // простой путь: app:/audit-sync — создаём одной операцией
    if (/^app:\/[^/]+$/.test(path)) {
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
      if (mk.ok || mk.status === 409) return path;          // 409 = уже существует
      if (mk.status === 404) {
        // корень папки приложения ещё не создан — касаемся его обычным GET,
        // после этого Яндекс его создаст и можно повторить
        await apiFetch('/resources?path=' + encodeURIComponent('app:/'));
        const retry = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
        if (retry.ok || retry.status === 409) return path;
        throw await apiError(retry, 'Создание папки');
      }
      throw await apiError(mk, 'Создание папки');
    }

    // общий случай: создаём по частям, но НЕ трогаем системный корень app:/
    const parts = path.replace(/^app:\//, '').split('/').filter(Boolean);
    let cur = 'app:/';
    for (const part of parts) {
      cur += (cur.endsWith('/') ? '' : '/') + part;
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(cur), { method: 'PUT' });
      if (!mk.ok && mk.status !== 409 && mk.status !== 404) {
        throw await apiError(mk, 'Создание папки');
      }
    }
    return cur;
  };

  /** Список файлов в папке синхронизации */
  YS.list = async function (dir) {
    dir = dir || DIR;
    const fields = '_embedded.items.name,_embedded.items.path,_embedded.items.size,_embedded.items.modified,_embedded.items.resource_id,_embedded.total';
    const res = await apiFetch('/resources?path=' + encodeURIComponent(dir) + '&limit=1000&fields=' + encodeURIComponent(fields));
    if (res.status === 404) return [];
    if (!res.ok) throw await apiError(res, 'Список файлов');
    const j = await res.json();
    const items = (j._embedded && j._embedded.items) || [];
    return items.filter((x) => x && !x.type || x.type !== 'dir');
  };

  /** Загрузить файл (content: Blob|string|Uint8Array) */
  YS.upload = async function (name, content, dir) {
    dir = dir || DIR;
    const path = dir + '/' + name;
    const ures = await apiFetch('/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=true');
    if (!ures.ok) throw await apiError(ures, 'Подготовка загрузки');
    const link = await ures.json();
    let body = content;
    if (typeof content === 'string') body = new Blob([content], { type: 'application/json' });
    let up;
    try {
      up = await fetch(link.href, { method: link.method || 'PUT', body });
    } catch (e) {
      throw new Error('Не удалось передать файл на Диск: ' + e.message);
    }
    if (!up.ok) throw await apiError(up, 'Загрузка файла');
    return path;
  };

  /** Скачать файл как текст/Blob */
  YS.download = async function (path) {
    const res = await apiFetch('/resources/download?path=' + encodeURIComponent(path));
    if (!res.ok) throw await apiError(res, 'Скачивание');
    const j = await res.json();
    let fileRes;
    try {
      fileRes = await fetch(j.href);           // ссылка на хранилище, токен не нужен
    } catch (e) {
      throw new Error('Не удалось скачать файл с Диска: ' + e.message);
    }
    if (!fileRes.ok) throw new Error('Не удалось скачать файл: ' + fileRes.status);
    return fileRes;
  };

  YS.DIR = DIR;
  YS.LS = LS;

  /* -------------------------------------------------------------
   * 3. Формат обмена: «архив» приложения одним файлом
   * ----------------------------------------------------------- */
  const SNAPSHOT = 'audit-snapshot.json';

  /** Собрать снимок для выгрузки из текущих данных */
  YS.buildSnapshot = async function (store) {
    const audits = await store.all('audits');
    const templates = await store.all('templates');
    return {
      format: 'audit-app-snapshot',
      version: 1,
      exportedAt: new Date().toISOString(),
      device: deviceName(),
      audits: audits.map(stripAudit),
      templates: templates.map((t) => ({
        id: t.id, code: t.code, name: t.name, fileName: t.fileName,
        importedAt: t.importedAt,
        summary: t.summary || null,
        bytes: t.bytes ? XIO.bytesToBase64(t.bytes instanceof Uint8Array ? t.bytes : new Uint8Array(t.bytes)) : null,
      })),
    };
  };

  function stripAudit(a) {
    return {
      id: a.id, templateId: a.templateId, code: a.code, name: a.name, site: a.site,
      source: a.source, version: a.version, developedBy: a.developedBy, date1904: a.date1904,
      auditDateSerial: a.auditDateSerial, commission: a.commission, representative: a.representative,
      sections: a.sections, items: a.items, generalComment: a.generalComment,
      actions: a.actions, meta: a.meta, importedPhotos: a.importedPhotos || [],
      createdAt: a.createdAt, updatedAt: a.updatedAt, importedFileName: a.importedFileName,
    };
  }

  function deviceName() {
    try {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) return 'Android';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'Mac';
      return 'Браузер';
    } catch (e) { return 'Устройство'; }
  }
  YS.deviceName = deviceName;

  /** Разбор входящего снимка */
  YS.parseSnapshot = function (text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('Файл синхронизации повреждён.'); }
    if (!j || j.format !== 'audit-app-snapshot') throw new Error('Это не файл синхронизации этого приложения.');
    return j;
  };

  /**
   * Слить входящий снимок с локальными данными.
   * Правило: побеждает запись с более свежим updatedAt.
   * @returns {object} статистика { added, updated, skipped, templatesAdded, templatesUpdated }
   */
  YS.merge = async function (store, snapshot) {
    const stats = { added: 0, updated: 0, skipped: 0, templatesAdded: 0, templatesUpdated: 0 };
    const localAudits = await store.all('audits');
    const byId = new Map(localAudits.map((a) => [a.id, a]));

    for (const inc of snapshot.audits || []) {
      if (!inc || !inc.id) continue;
      const cur = byId.get(inc.id);
      if (!cur) {
        await store.put('audits', inc);
        stats.added++;
      } else {
        const tIn = Date.parse(inc.updatedAt || 0) || 0;
        const tCur = Date.parse(cur.updatedAt || 0) || 0;
        if (tIn > tCur) {
          await store.put('audits', inc);
          stats.updated++;
        } else {
          stats.skipped++;
        }
      }
    }

    for (const inc of snapshot.templates || []) {
      if (!inc || !inc.id) continue;
      const cur = await store.get('templates', inc.id);
      const bytes = inc.bytes ? XIO.base64ToBytes(inc.bytes) : null;
      const rec = {
        id: inc.id, code: inc.code, name: inc.name, fileName: inc.fileName,
        importedAt: inc.importedAt, summary: inc.summary, bytes,
      };
      if (!cur) {
        await store.put('templates', rec);
        stats.templatesAdded++;
      } else {
        // шаблон обновляем, только если локального нет байтов
        if (!cur.bytes && bytes) {
          await store.put('templates', rec);
          stats.templatesUpdated++;
        }
      }
    }
    return stats;
  };

  /** Полная выгрузка локальных данных на Диск (снимок) */
  YS.push = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const snap = await YS.buildSnapshot(store);
    const text = JSON.stringify(snap);
    const name = SNAPSHOT;
    await YS.upload(name, text, DIR);
    YS.setLastSync();
    return { bytes: text.length, audits: snap.audits.length, templates: snap.templates.length, name };
  };

  /** Забрать снимок с Диска и слить с локальными */
  YS.pull = async function (store) {
    await YS.checkAuth();
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    if (!snap) throw new Error('На Диске пока нет данных этого приложения. Сначала загрузите.');
    const res = await YS.download(snap.path);
    const text = await res.text();
    const parsed = YS.parseSnapshot(text);
    const stats = await YS.merge(store, parsed);
    YS.setLastSync();
    return stats;
  };

  /** Обмен «туда и обратно» одним нажатием: сначала забрать чужое, потом отдать своё */
  YS.sync = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    let pullStats = null;
    if (snap) {
      const res = await YS.download(snap.path);
      const parsed = YS.parseSnapshot(await res.text());
      pullStats = await YS.merge(store, parsed);
    }
    const pushInfo = await YS.push(store);
    return { pull: pullStats, push: pushInfo };
  };

  /* -------------------------------------------------------------
   * 4a. Автоматическая синхронизация
   * ----------------------------------------------------------- */
  let autoTimer = null;
  let autoBusy = false;
  const autoListeners = [];

  /** Подписаться на события автоматической синхронизации */
  YS.onAuto = function (fn) {
    autoListeners.push(fn);
    return function () {
      const i = autoListeners.indexOf(fn);
      if (i >= 0) autoListeners.splice(i, 1);
    };
  };

  function emit(evt) {
    for (const fn of autoListeners) {
      try { fn(evt); } catch (e) { console.warn('sync listener', e); }
    }
  }

  /**
   * Однократная автоматическая синхронизация.
   * Молча завершается, если:
   *   • нет токена (пользователь ещё не входил в этом браузере);
   *   • нет сети;
   *   • база на Диске пуста (тогда только выгружаем своё).
   * @returns {object|null} статистика либо null, если синхронизация не выполнялась
   */
  YS.autoSync = async function (store) {
    if (autoBusy) return null;
    if (!YS.getToken()) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    autoBusy = true;
    const t0 = Date.now();
    try {
      emit({ type: 'start' });
      const r = await YS.sync(store);
      emit({ type: 'done', result: r, ms: Date.now() - t0 });
      return r;
    } catch (e) {
      // истёк токен — молча разлогиниваемся, чтобы не мешать диалогами
      if (/истёк|401|авториз/i.test(e.message || '')) {
        YS.logout();
        emit({ type: 'auth-lost', error: e });
      } else {
        emit({ type: 'error', error: e });
      }
      return null;
    } finally {
      autoBusy = false;
    }
  };

  /** Запустить фоновую синхронизацию по таймеру */
  YS.startAuto = function (store, minutes) {
    YS.stopAuto();
    const cfg = global.APP_CONFIG || {};
    const every = Number(minutes !== undefined ? minutes : cfg.autoSyncMinutes);
    if (!every || every <= 0) return;
    autoTimer = setInterval(() => { YS.autoSync(store); }, every * 60 * 1000);
  };

  YS.stopAuto = function () {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };

  YS.isAutoBusy = function () { return autoBusy; };

  /* -------------------------------------------------------------
   * 5. Экспорт/импорт архива файлом (работает без Диска)
   * ----------------------------------------------------------- */
  YS.downloadBackup = async function (store) {
    const snap = await YS.buildSnapshot(store);
    const name = 'audit-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    return { snap, name, text: JSON.stringify(snap, null, 1) };
  };

  YS.importBackup = async function (store, text) {
    return YS.merge(store, YS.parseSnapshot(text));
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.YS = YS;
  if (typeof module !== 'undefined' && module.exports) module.exports = YS;
})(this);
*
 * sync.js — синхронизация через Яндекс.Диск.
 *
 * Как это устроено (важно пони/**
 * sync.js — синхронизация через Яндекс.Диск.
 *
 * Как это устроено (важно понимать ограничения браузерного приложения):
 *  • OAuth по схеме «неявного» потока: response_type=token. Токен приходит
 *    в адресной строке после редиректа — серверный обмен кода не нужен,
 *    потому что в статическом HTML негде хранить client_secret.
 *  • Приложению нужен доступ «к папке приложения» (app:/) либо ко всему Диску.
 *    Файлы кладём в папку приложения, чтобы не трогать остальной Диск.
 *  • Так как страница открыта с file://, редирект после авторизации вернёт
 *    нас на этот же файл с #access_token=... — токен забираем из hash.
 *
 * Что синхронизируем: чек-листы (JSON, включая фотографии) и шаблоны
 * формата (.xlsx). Каждая запись — отдельный файл, поэтому конфликтов
 * «кто перезаписал» меньше; при выгрузке сравниваем updatedAt.
 */
(function (global) {
  'use strict';
  const YS = {};

  const API = 'https://cloud-api.yandex.net/v1/disk';
  const OAUTH = 'https://oauth.yandex.ru/authorize';
  const DIR = 'app:/audit-sync';           // папка приложения на Диске
  const LS = {
    token: 'aa:yandex:token',
    clientId: 'aa:yandex:clientid',
    login: 'aa:yandex:login',
    lastSync: 'aa:yandex:lastsync',
  };

  /* -------------------------------------------------------------
   * 1. Настройки и токен
   * ----------------------------------------------------------- */

  /**
   * Client ID берётся в таком порядке:
   *   1) из config.js (вписан один раз — работает на всех устройствах);
   *   2) из localStorage (введён вручную или из ?client_id=… в адресе).
   */
  YS.getClientId = function () {
    const cfg = global.APP_CONFIG;
    if (cfg && cfg.isConfigured && cfg.isConfigured()) return String(cfg.yandexClientId).trim();
    try { return localStorage.getItem(LS.clientId) || ''; } catch (e) { return ''; }
  };
  YS.setClientId = function (id) {
    try { localStorage.setItem(LS.clientId, String(id || '').trim()); } catch (e) { /* ignore */ }
  };

  /** Client ID задан заранее в config.js — тогда ручной ввод не нужен */
  YS.isConfigured = function () {
    const cfg = global.APP_CONFIG;
    return !!(cfg && cfg.isConfigured && cfg.isConfigured());
  };


  YS.getToken = function () {
    try {
      const raw = localStorage.getItem(LS.token);
      if (!raw) return null;
      const t = JSON.parse(raw);
      if (!t || !t.access_token) return null;
      if (t.expires_at && Date.now() > t.expires_at) return null;   // истёк
      return t;
    } catch (e) { return null; }
  };

  YS.setToken = function (token, expiresIn) {
    const rec = {
      access_token: token,
      expires_in: expiresIn || null,
      expires_at: expiresIn ? Date.now() + Number(expiresIn) * 1000 : null,
      saved_at: Date.now(),
    };
    try { localStorage.setItem(LS.token, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    return rec;
  };

  YS.logout = function () {
    try {
      localStorage.removeItem(LS.token);
      localStorage.removeItem(LS.login);
      localStorage.removeItem(LS.lastSync);
    } catch (e) { /* ignore */ }
  };

  YS.getLogin = function () {
    try { return localStorage.getItem(LS.login) || ''; } catch (e) { return ''; }
  };
  YS.setLogin = function (l) {
    try { localStorage.setItem(LS.login, String(l || '')); } catch (e) { /* ignore */ }
  };

  YS.getLastSync = function () {
    try { return Number(localStorage.getItem(LS.lastSync) || 0); } catch (e) { return 0; }
  };
  YS.setLastSync = function (ts) {
    try { localStorage.setItem(LS.lastSync, String(ts || Date.now())); } catch (e) { /* ignore */ }
  };

  /**
   * Разобрать токен из адресной строки (после редиректа с oauth.yandex.ru).
   * Токен приходит во фрагменте: #access_token=...&expires_in=...
   * @returns {object|null} {access_token, expires_in} либо null
   */
  YS.captureTokenFromUrl = function () {
    const href = String(location.href || '');
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return null;
    const hash = href.slice(hashIdx + 1);
    if (hash.indexOf('access_token') < 0 && hash.indexOf('error') < 0) return null;
    const p = new URLSearchParams(hash);
    const err = p.get('error');
    if (err) {
      YS.clearHash();
      return { error: err, error_description: p.get('error_description') || '' };
    }
    const tok = p.get('access_token');
    if (!tok) return null;
    const exp = p.get('expires_in');
    YS.setToken(tok, exp);
    YS.clearHash();
    return { access_token: tok, expires_in: exp ? Number(exp) : null };
  };

  YS.clearHash = function () {
    try {
      const clean = location.href.split('#')[0];
      history.replaceState(null, '', clean);
    } catch (e) { /* ignore */ }
  };

  /** Сформировать URL страницы авторизации */
  YS.authUrl = function (clientId, redirectUri, opts) {
    opts = opts || {};
    const u = new URL(OAUTH);
    u.searchParams.set('response_type', 'token');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (opts.forceConfirm) u.searchParams.set('force_confirm', 'yes');
    return u.toString();
  };

  /** Открыть окно авторизации */
  YS.authorize = function (clientId) {
    const redirect = String(location.href).split('#')[0];
    const url = YS.authUrl(clientId, redirect);
    const w = window.open(url, 'yandex-oauth', 'width=720,height=760');
    return { url, win: w, blocked: !w };
  };

  /* -------------------------------------------------------------
   * 2. Низкоуровневые HTTP-вызовы к API Диска
   * ----------------------------------------------------------- */
  function authHeader() {
    const t = YS.getToken();
    if (!t) throw new Error('Нет доступа к Яндекс.Диску — подключите диск.');
    return 'OAuth ' + t.access_token;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const url = path.startsWith('http') ? path : API + path;
    const headers = Object.assign({}, opts.headers || {});
    if (!opts.noAuth) headers.Authorization = authHeader();
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
      });
    } catch (e) {
      throw new Error('Нет связи с Яндекс.Диском. Проверьте интернет. (' + e.message + ')');
    }
    if (res.status === 401) throw new Error('Доступ к Диску истёк. Подключите Диск заново.');
    return res;
  }

  /** Ошибка API -> понятный текст */
  async function apiError(res, what) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const j = await res.json();
      if (j && (j.message || j.description || j.error)) {
        msg = (j.message || j.description || j.error) + (j.error ? ' (' + j.error + ')' : '');
      }
    } catch (e) { /* ignore */ }
    return new Error((what ? what + ': ' : '') + msg);
  }

  /** Данные о пользователе / диске (проверка токена) */
  YS.checkAuth = async function () {
    const res = await apiFetch('/?fields=user.login,total_space,used_space');
    if (!res.ok) throw await apiError(res, 'Диск');
    const j = await res.json();
    const login = j && j.user ? j.user.login : '';
    if (login) YS.setLogin(login);
    return { login, total: j.total_space, used: j.used_space };
  };

  /**
   * Создать папку синхронизации (если уже есть — не ошибка).
   *
   * Важные детали API Яндекс.Диска:
   *  • Корень папки приложения `app:/` создаётся САМИМ Яндексом при первом
   *    обращении с токеном на папку приложения. Создавать его через PUT нельзя —
   *    вернётся DiskNotFoundError. Поэтому `app:/` мы не трогаем.
   *  • Вложенную папку создаём сразу одним PUT: если она уже есть, придёт 409,
   *    что тоже нормально.
   */
  YS.ensureDir = async function (path) {
    path = path || DIR;

    // простой путь: app:/audit-sync — создаём одной операцией
    if (/^app:\/[^/]+$/.test(path)) {
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
      if (mk.ok || mk.status === 409) return path;          // 409 = уже существует
      if (mk.status === 404) {
        // корень папки приложения ещё не создан — касаемся его обычным GET,
        // после этого Яндекс его создаст и можно повторить
        await apiFetch('/resources?path=' + encodeURIComponent('app:/'));
        const retry = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
        if (retry.ok || retry.status === 409) return path;
        throw await apiError(retry, 'Создание папки');
      }
      throw await apiError(mk, 'Создание папки');
    }

    // общий случай: создаём по частям, но НЕ трогаем системный корень app:/
    const parts = path.replace(/^app:\//, '').split('/').filter(Boolean);
    let cur = 'app:/';
    for (const part of parts) {
      cur += (cur.endsWith('/') ? '' : '/') + part;
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(cur), { method: 'PUT' });
      if (!mk.ok && mk.status !== 409 && mk.status !== 404) {
        throw await apiError(mk, 'Создание папки');
      }
    }
    return cur;
  };

  /** Список файлов в папке синхронизации */
  YS.list = async function (dir) {
    dir = dir || DIR;
    const fields = '_embedded.items.name,_embedded.items.path,_embedded.items.size,_embedded.items.modified,_embedded.items.resource_id,_embedded.total';
    const res = await apiFetch('/resources?path=' + encodeURIComponent(dir) + '&limit=1000&fields=' + encodeURIComponent(fields));
    if (res.status === 404) return [];
    if (!res.ok) throw await apiError(res, 'Список файлов');
    const j = await res.json();
    const items = (j._embedded && j._embedded.items) || [];
    return items.filter((x) => x && !x.type || x.type !== 'dir');
  };

  /** Загрузить файл (content: Blob|string|Uint8Array) */
  YS.upload = async function (name, content, dir) {
    dir = dir || DIR;
    const path = dir + '/' + name;
    const ures = await apiFetch('/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=true');
    if (!ures.ok) throw await apiError(ures, 'Подготовка загрузки');
    const link = await ures.json();
    let body = content;
    if (typeof content === 'string') body = new Blob([content], { type: 'application/json' });
    let up;
    try {
      up = await fetch(link.href, { method: link.method || 'PUT', body });
    } catch (e) {
      throw new Error('Не удалось передать файл на Диск: ' + e.message);
    }
    if (!up.ok) throw await apiError(up, 'Загрузка файла');
    return path;
  };

  /** Скачать файл как текст/Blob */
  YS.download = async function (path) {
    const res = await apiFetch('/resources/download?path=' + encodeURIComponent(path));
    if (!res.ok) throw await apiError(res, 'Скачивание');
    const j = await res.json();
    let fileRes;
    try {
      fileRes = await fetch(j.href);           // ссылка на хранилище, токен не нужен
    } catch (e) {
      throw new Error('Не удалось скачать файл с Диска: ' + e.message);
    }
    if (!fileRes.ok) throw new Error('Не удалось скачать файл: ' + fileRes.status);
    return fileRes;
  };

  YS.DIR = DIR;
  YS.LS = LS;

  /* -------------------------------------------------------------
   * 3. Формат обмена: «архив» приложения одним файлом
   * ----------------------------------------------------------- */
  const SNAPSHOT = 'audit-snapshot.json';

  /** Собрать снимок для выгрузки из текущих данных */
  YS.buildSnapshot = async function (store) {
    const audits = await store.all('audits');
    const templates = await store.all('templates');
    return {
      format: 'audit-app-snapshot',
      version: 1,
      exportedAt: new Date().toISOString(),
      device: deviceName(),
      audits: audits.map(stripAudit),
      templates: templates.map((t) => ({
        id: t.id, code: t.code, name: t.name, fileName: t.fileName,
        importedAt: t.importedAt,
        summary: t.summary || null,
        bytes: t.bytes ? XIO.bytesToBase64(t.bytes instanceof Uint8Array ? t.bytes : new Uint8Array(t.bytes)) : null,
      })),
    };
  };

  function stripAudit(a) {
    return {
      id: a.id, templateId: a.templateId, code: a.code, name: a.name, site: a.site,
      source: a.source, version: a.version, developedBy: a.developedBy, date1904: a.date1904,
      auditDateSerial: a.auditDateSerial, commission: a.commission, representative: a.representative,
      sections: a.sections, items: a.items, generalComment: a.generalComment,
      actions: a.actions, meta: a.meta, importedPhotos: a.importedPhotos || [],
      createdAt: a.createdAt, updatedAt: a.updatedAt, importedFileName: a.importedFileName,
    };
  }

  function deviceName() {
    try {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) return 'Android';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'Mac';
      return 'Браузер';
    } catch (e) { return 'Устройство'; }
  }
  YS.deviceName = deviceName;

  /** Разбор входящего снимка */
  YS.parseSnapshot = function (text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('Файл синхронизации повреждён.'); }
    if (!j || j.format !== 'audit-app-snapshot') throw new Error('Это не файл синхронизации этого приложения.');
    return j;
  };

  /**
   * Слить входящий снимок с локальными данными.
   * Правило: побеждает запись с более свежим updatedAt.
   * @returns {object} статистика { added, updated, skipped, templatesAdded, templatesUpdated }
   */
  YS.merge = async function (store, snapshot) {
    const stats = { added: 0, updated: 0, skipped: 0, templatesAdded: 0, templatesUpdated: 0 };
    const localAudits = await store.all('audits');
    const byId = new Map(localAudits.map((a) => [a.id, a]));

    for (const inc of snapshot.audits || []) {
      if (!inc || !inc.id) continue;
      const cur = byId.get(inc.id);
      if (!cur) {
        await store.put('audits', inc);
        stats.added++;
      } else {
        const tIn = Date.parse(inc.updatedAt || 0) || 0;
        const tCur = Date.parse(cur.updatedAt || 0) || 0;
        if (tIn > tCur) {
          await store.put('audits', inc);
          stats.updated++;
        } else {
          stats.skipped++;
        }
      }
    }

    for (const inc of snapshot.templates || []) {
      if (!inc || !inc.id) continue;
      const cur = await store.get('templates', inc.id);
      const bytes = inc.bytes ? XIO.base64ToBytes(inc.bytes) : null;
      const rec = {
        id: inc.id, code: inc.code, name: inc.name, fileName: inc.fileName,
        importedAt: inc.importedAt, summary: inc.summary, bytes,
      };
      if (!cur) {
        await store.put('templates', rec);
        stats.templatesAdded++;
      } else {
        // шаблон обновляем, только если локального нет байтов
        if (!cur.bytes && bytes) {
          await store.put('templates', rec);
          stats.templatesUpdated++;
        }
      }
    }
    return stats;
  };

  /** Полная выгрузка локальных данных на Диск (снимок) */
  YS.push = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const snap = await YS.buildSnapshot(store);
    const text = JSON.stringify(snap);
    const name = SNAPSHOT;
    await YS.upload(name, text, DIR);
    YS.setLastSync();
    return { bytes: text.length, audits: snap.audits.length, templates: snap.templates.length, name };
  };

  /** Забрать снимок с Диска и слить с локальными */
  YS.pull = async function (store) {
    await YS.checkAuth();
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    if (!snap) throw new Error('На Диске пока нет данных этого приложения. Сначала загрузите.');
    const res = await YS.download(snap.path);
    const text = await res.text();
    const parsed = YS.parseSnapshot(text);
    const stats = await YS.merge(store, parsed);
    YS.setLastSync();
    return stats;
  };

  /** Обмен «туда и обратно» одним нажатием: сначала забрать чужое, потом отдать своё */
  YS.sync = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    let pullStats = null;
    if (snap) {
      const res = await YS.download(snap.path);
      const parsed = YS.parseSnapshot(await res.text());
      pullStats = await YS.merge(store, parsed);
    }
    const pushInfo = await YS.push(store);
    return { pull: pullStats, push: pushInfo };
  };

  /* -------------------------------------------------------------
   * 4a. Автоматическая синхронизация
   * ----------------------------------------------------------- */
  let autoTimer = null;
  let autoBusy = false;
  const autoListeners = [];

  /** Подписаться на события автоматической синхронизации */
  YS.onAuto = function (fn) {
    autoListeners.push(fn);
    return function () {
      const i = autoListeners.indexOf(fn);
      if (i >= 0) autoListeners.splice(i, 1);
    };
  };

  function emit(evt) {
    for (const fn of autoListeners) {
      try { fn(evt); } catch (e) { console.warn('sync listener', e); }
    }
  }

  /**
   * Однократная автоматическая синхронизация.
   * Молча завершается, если:
   *   • нет токена (пользователь ещё не входил в этом браузере);
   *   • нет сети;
   *   • база на Диске пуста (тогда только выгружаем своё).
   * @returns {object|null} статистика либо null, если синхронизация не выполнялась
   */
  YS.autoSync = async function (store) {
    if (autoBusy) return null;
    if (!YS.getToken()) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    autoBusy = true;
    const t0 = Date.now();
    try {
      emit({ type: 'start' });
      const r = await YS.sync(store);
      emit({ type: 'done', result: r, ms: Date.now() - t0 });
      return r;
    } catch (e) {
      // истёк токен — молча разлогиниваемся, чтобы не мешать диалогами
      if (/истёк|401|авториз/i.test(e.message || '')) {
        YS.logout();
        emit({ type: 'auth-lost', error: e });
      } else {
        emit({ type: 'error', error: e });
      }
      return null;
    } finally {
      autoBusy = false;
    }
  };

  /** Запустить фоновую синхронизацию по таймеру */
  YS.startAuto = function (store, minutes) {
    YS.stopAuto();
    const cfg = global.APP_CONFIG || {};
    const every = Number(minutes !== undefined ? minutes : cfg.autoSyncMinutes);
    if (!every || every <= 0) return;
    autoTimer = setInterval(() => { YS.autoSync(store); }, every * 60 * 1000);
  };

  YS.stopAuto = function () {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };

  YS.isAutoBusy = function () { return autoBusy; };

  /* -------------------------------------------------------------
   * 5. Экспорт/импорт архива файлом (работает без Диска)
   * ----------------------------------------------------------- */
  YS.downloadBackup = async function (store) {
    const snap = await YS.buildSnapshot(store);
    const name = 'audit-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    return { snap, name, text: JSON.stringify(snap, null, 1) };
  };

  YS.importBackup = async function (store, text) {
    return YS.merge(store, YS.parseSnapshot(text));
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.YS = YS;
  if (typeof module !== 'undefined' && module.exports) module.exports = YS;
})(this);
мать ограничения браузерного приложения):
 *  • OAuth по схеме «неявного» потока: response_type=token. Токен приходит
 *    в адресной строке после редиректа — серверный обмен кода не нужен,
 *    потому что в статическом HTML негде хранить client_secret.
 *  • Приложению нужен доступ «к папке приложения» (app:/) либо ко всему Диску.
 *    Файлы кладём в папку приложения, чтобы не трогать остальной Диск.
 *  • Так как страница открыта с file://, ред/**
 * sync.js — синхронизация через Яндекс.Диск.
 *
 * Как это устроено (важно понимать ограничения браузерного приложения):
 *  • OAuth по схеме «неявного» потока: response_type=token. Токен приходит
 *    в адресной строке после редиректа — серверный обмен кода не нужен,
 *    потому что в статическом HTML негде хранить client_secret.
 *  • Приложению нужен доступ «к папке приложения» (app:/) либо ко всему Диску.
 *    Файлы кладём в папку приложения, чтобы не трогать остальной Диск.
 *  • Так как страница открыта с file://, редирект после авторизации вернёт
 *    нас на этот же файл с #access_token=... — токен забираем из hash.
 *
 * Что синхронизируем: чек-листы (JSON, включая фотографии) и шаблоны
 * формата (.xlsx). Каждая запись — отдельный файл, поэтому конфликтов
 * «кто перезаписал» меньше; при выгрузке сравниваем updatedAt.
 */
(function (global) {
  'use strict';
  const YS = {};

  const API = 'https://cloud-api.yandex.net/v1/disk';
  const OAUTH = 'https://oauth.yandex.ru/authorize';
  const DIR = 'app:/audit-sync';           // папка приложения на Диске
  const LS = {
    token: 'aa:yandex:token',
    clientId: 'aa:yandex:clientid',
    login: 'aa:yandex:login',
    lastSync: 'aa:yandex:lastsync',
  };

  /* -------------------------------------------------------------
   * 1. Настройки и токен
   * ----------------------------------------------------------- */

  /**
   * Client ID берётся в таком порядке:
   *   1) из config.js (вписан один раз — работает на всех устройствах);
   *   2) из localStorage (введён вручную или из ?client_id=… в адресе).
   */
  YS.getClientId = function () {
    const cfg = global.APP_CONFIG;
    if (cfg && cfg.isConfigured && cfg.isConfigured()) return String(cfg.yandexClientId).trim();
    try { return localStorage.getItem(LS.clientId) || ''; } catch (e) { return ''; }
  };
  YS.setClientId = function (id) {
    try { localStorage.setItem(LS.clientId, String(id || '').trim()); } catch (e) { /* ignore */ }
  };

  /** Client ID задан заранее в config.js — тогда ручной ввод не нужен */
  YS.isConfigured = function () {
    const cfg = global.APP_CONFIG;
    return !!(cfg && cfg.isConfigured && cfg.isConfigured());
  };


  YS.getToken = function () {
    try {
      const raw = localStorage.getItem(LS.token);
      if (!raw) return null;
      const t = JSON.parse(raw);
      if (!t || !t.access_token) return null;
      if (t.expires_at && Date.now() > t.expires_at) return null;   // истёк
      return t;
    } catch (e) { return null; }
  };

  YS.setToken = function (token, expiresIn) {
    const rec = {
      access_token: token,
      expires_in: expiresIn || null,
      expires_at: expiresIn ? Date.now() + Number(expiresIn) * 1000 : null,
      saved_at: Date.now(),
    };
    try { localStorage.setItem(LS.token, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    return rec;
  };

  YS.logout = function () {
    try {
      localStorage.removeItem(LS.token);
      localStorage.removeItem(LS.login);
      localStorage.removeItem(LS.lastSync);
    } catch (e) { /* ignore */ }
  };

  YS.getLogin = function () {
    try { return localStorage.getItem(LS.login) || ''; } catch (e) { return ''; }
  };
  YS.setLogin = function (l) {
    try { localStorage.setItem(LS.login, String(l || '')); } catch (e) { /* ignore */ }
  };

  YS.getLastSync = function () {
    try { return Number(localStorage.getItem(LS.lastSync) || 0); } catch (e) { return 0; }
  };
  YS.setLastSync = function (ts) {
    try { localStorage.setItem(LS.lastSync, String(ts || Date.now())); } catch (e) { /* ignore */ }
  };

  /**
   * Разобрать токен из адресной строки (после редиректа с oauth.yandex.ru).
   * Токен приходит во фрагменте: #access_token=...&expires_in=...
   * @returns {object|null} {access_token, expires_in} либо null
   */
  YS.captureTokenFromUrl = function () {
    const href = String(location.href || '');
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return null;
    const hash = href.slice(hashIdx + 1);
    if (hash.indexOf('access_token') < 0 && hash.indexOf('error') < 0) return null;
    const p = new URLSearchParams(hash);
    const err = p.get('error');
    if (err) {
      YS.clearHash();
      return { error: err, error_description: p.get('error_description') || '' };
    }
    const tok = p.get('access_token');
    if (!tok) return null;
    const exp = p.get('expires_in');
    YS.setToken(tok, exp);
    YS.clearHash();
    return { access_token: tok, expires_in: exp ? Number(exp) : null };
  };

  YS.clearHash = function () {
    try {
      const clean = location.href.split('#')[0];
      history.replaceState(null, '', clean);
    } catch (e) { /* ignore */ }
  };

  /** Сформировать URL страницы авторизации */
  YS.authUrl = function (clientId, redirectUri, opts) {
    opts = opts || {};
    const u = new URL(OAUTH);
    u.searchParams.set('response_type', 'token');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (opts.forceConfirm) u.searchParams.set('force_confirm', 'yes');
    return u.toString();
  };

  /** Открыть окно авторизации */
  YS.authorize = function (clientId) {
    const redirect = String(location.href).split('#')[0];
    const url = YS.authUrl(clientId, redirect);
    const w = window.open(url, 'yandex-oauth', 'width=720,height=760');
    return { url, win: w, blocked: !w };
  };

  /* -------------------------------------------------------------
   * 2. Низкоуровневые HTTP-вызовы к API Диска
   * ----------------------------------------------------------- */
  function authHeader() {
    const t = YS.getToken();
    if (!t) throw new Error('Нет доступа к Яндекс.Диску — подключите диск.');
    return 'OAuth ' + t.access_token;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const url = path.startsWith('http') ? path : API + path;
    const headers = Object.assign({}, opts.headers || {});
    if (!opts.noAuth) headers.Authorization = authHeader();
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
      });
    } catch (e) {
      throw new Error('Нет связи с Яндекс.Диском. Проверьте интернет. (' + e.message + ')');
    }
    if (res.status === 401) throw new Error('Доступ к Диску истёк. Подключите Диск заново.');
    return res;
  }

  /** Ошибка API -> понятный текст */
  async function apiError(res, what) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const j = await res.json();
      if (j && (j.message || j.description || j.error)) {
        msg = (j.message || j.description || j.error) + (j.error ? ' (' + j.error + ')' : '');
      }
    } catch (e) { /* ignore */ }
    return new Error((what ? what + ': ' : '') + msg);
  }

  /** Данные о пользователе / диске (проверка токена) */
  YS.checkAuth = async function () {
    const res = await apiFetch('/?fields=user.login,total_space,used_space');
    if (!res.ok) throw await apiError(res, 'Диск');
    const j = await res.json();
    const login = j && j.user ? j.user.login : '';
    if (login) YS.setLogin(login);
    return { login, total: j.total_space, used: j.used_space };
  };

  /**
   * Создать папку синхронизации (если уже есть — не ошибка).
   *
   * Важные детали API Яндекс.Диска:
   *  • Корень папки приложения `app:/` создаётся САМИМ Яндексом при первом
   *    обращении с токеном на папку приложения. Создавать его через PUT нельзя —
   *    вернётся DiskNotFoundError. Поэтому `app:/` мы не трогаем.
   *  • Вложенную папку создаём сразу одним PUT: если она уже есть, придёт 409,
   *    что тоже нормально.
   */
  YS.ensureDir = async function (path) {
    path = path || DIR;

    // простой путь: app:/audit-sync — создаём одной операцией
    if (/^app:\/[^/]+$/.test(path)) {
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
      if (mk.ok || mk.status === 409) return path;          // 409 = уже существует
      if (mk.status === 404) {
        // корень папки приложения ещё не создан — касаемся его обычным GET,
        // после этого Яндекс его создаст и можно повторить
        await apiFetch('/resources?path=' + encodeURIComponent('app:/'));
        const retry = await apiFetch('/resources?path=' + encodeURIComponent(path), { method: 'PUT' });
        if (retry.ok || retry.status === 409) return path;
        throw await apiError(retry, 'Создание папки');
      }
      throw await apiError(mk, 'Создание папки');
    }

    // общий случай: создаём по частям, но НЕ трогаем системный корень app:/
    const parts = path.replace(/^app:\//, '').split('/').filter(Boolean);
    let cur = 'app:/';
    for (const part of parts) {
      cur += (cur.endsWith('/') ? '' : '/') + part;
      const mk = await apiFetch('/resources?path=' + encodeURIComponent(cur), { method: 'PUT' });
      if (!mk.ok && mk.status !== 409 && mk.status !== 404) {
        throw await apiError(mk, 'Создание папки');
      }
    }
    return cur;
  };

  /** Список файлов в папке синхронизации */
  YS.list = async function (dir) {
    dir = dir || DIR;
    const fields = '_embedded.items.name,_embedded.items.path,_embedded.items.size,_embedded.items.modified,_embedded.items.resource_id,_embedded.total';
    const res = await apiFetch('/resources?path=' + encodeURIComponent(dir) + '&limit=1000&fields=' + encodeURIComponent(fields));
    if (res.status === 404) return [];
    if (!res.ok) throw await apiError(res, 'Список файлов');
    const j = await res.json();
    const items = (j._embedded && j._embedded.items) || [];
    return items.filter((x) => x && !x.type || x.type !== 'dir');
  };

  /** Загрузить файл (content: Blob|string|Uint8Array) */
  YS.upload = async function (name, content, dir) {
    dir = dir || DIR;
    const path = dir + '/' + name;
    const ures = await apiFetch('/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=true');
    if (!ures.ok) throw await apiError(ures, 'Подготовка загрузки');
    const link = await ures.json();
    let body = content;
    if (typeof content === 'string') body = new Blob([content], { type: 'application/json' });
    let up;
    try {
      up = await fetch(link.href, { method: link.method || 'PUT', body });
    } catch (e) {
      throw new Error('Не удалось передать файл на Диск: ' + e.message);
    }
    if (!up.ok) throw await apiError(up, 'Загрузка файла');
    return path;
  };

  /** Скачать файл как текст/Blob */
  YS.download = async function (path) {
    const res = await apiFetch('/resources/download?path=' + encodeURIComponent(path));
    if (!res.ok) throw await apiError(res, 'Скачивание');
    const j = await res.json();
    let fileRes;
    try {
      fileRes = await fetch(j.href);           // ссылка на хранилище, токен не нужен
    } catch (e) {
      throw new Error('Не удалось скачать файл с Диска: ' + e.message);
    }
    if (!fileRes.ok) throw new Error('Не удалось скачать файл: ' + fileRes.status);
    return fileRes;
  };

  YS.DIR = DIR;
  YS.LS = LS;

  /* -------------------------------------------------------------
   * 3. Формат обмена: «архив» приложения одним файлом
   * ----------------------------------------------------------- */
  const SNAPSHOT = 'audit-snapshot.json';

  /** Собрать снимок для выгрузки из текущих данных */
  YS.buildSnapshot = async function (store) {
    const audits = await store.all('audits');
    const templates = await store.all('templates');
    return {
      format: 'audit-app-snapshot',
      version: 1,
      exportedAt: new Date().toISOString(),
      device: deviceName(),
      audits: audits.map(stripAudit),
      templates: templates.map((t) => ({
        id: t.id, code: t.code, name: t.name, fileName: t.fileName,
        importedAt: t.importedAt,
        summary: t.summary || null,
        bytes: t.bytes ? XIO.bytesToBase64(t.bytes instanceof Uint8Array ? t.bytes : new Uint8Array(t.bytes)) : null,
      })),
    };
  };

  function stripAudit(a) {
    return {
      id: a.id, templateId: a.templateId, code: a.code, name: a.name, site: a.site,
      source: a.source, version: a.version, developedBy: a.developedBy, date1904: a.date1904,
      auditDateSerial: a.auditDateSerial, commission: a.commission, representative: a.representative,
      sections: a.sections, items: a.items, generalComment: a.generalComment,
      actions: a.actions, meta: a.meta, importedPhotos: a.importedPhotos || [],
      createdAt: a.createdAt, updatedAt: a.updatedAt, importedFileName: a.importedFileName,
    };
  }

  function deviceName() {
    try {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) return 'Android';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'Mac';
      return 'Браузер';
    } catch (e) { return 'Устройство'; }
  }
  YS.deviceName = deviceName;

  /** Разбор входящего снимка */
  YS.parseSnapshot = function (text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('Файл синхронизации повреждён.'); }
    if (!j || j.format !== 'audit-app-snapshot') throw new Error('Это не файл синхронизации этого приложения.');
    return j;
  };

  /**
   * Слить входящий снимок с локальными данными.
   * Правило: побеждает запись с более свежим updatedAt.
   * @returns {object} статистика { added, updated, skipped, templatesAdded, templatesUpdated }
   */
  YS.merge = async function (store, snapshot) {
    const stats = { added: 0, updated: 0, skipped: 0, templatesAdded: 0, templatesUpdated: 0 };
    const localAudits = await store.all('audits');
    const byId = new Map(localAudits.map((a) => [a.id, a]));

    for (const inc of snapshot.audits || []) {
      if (!inc || !inc.id) continue;
      const cur = byId.get(inc.id);
      if (!cur) {
        await store.put('audits', inc);
        stats.added++;
      } else {
        const tIn = Date.parse(inc.updatedAt || 0) || 0;
        const tCur = Date.parse(cur.updatedAt || 0) || 0;
        if (tIn > tCur) {
          await store.put('audits', inc);
          stats.updated++;
        } else {
          stats.skipped++;
        }
      }
    }

    for (const inc of snapshot.templates || []) {
      if (!inc || !inc.id) continue;
      const cur = await store.get('templates', inc.id);
      const bytes = inc.bytes ? XIO.base64ToBytes(inc.bytes) : null;
      const rec = {
        id: inc.id, code: inc.code, name: inc.name, fileName: inc.fileName,
        importedAt: inc.importedAt, summary: inc.summary, bytes,
      };
      if (!cur) {
        await store.put('templates', rec);
        stats.templatesAdded++;
      } else {
        // шаблон обновляем, только если локального нет байтов
        if (!cur.bytes && bytes) {
          await store.put('templates', rec);
          stats.templatesUpdated++;
        }
      }
    }
    return stats;
  };

  /** Полная выгрузка локальных данных на Диск (снимок) */
  YS.push = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const snap = await YS.buildSnapshot(store);
    const text = JSON.stringify(snap);
    const name = SNAPSHOT;
    await YS.upload(name, text, DIR);
    YS.setLastSync();
    return { bytes: text.length, audits: snap.audits.length, templates: snap.templates.length, name };
  };

  /** Забрать снимок с Диска и слить с локальными */
  YS.pull = async function (store) {
    await YS.checkAuth();
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    if (!snap) throw new Error('На Диске пока нет данных этого приложения. Сначала загрузите.');
    const res = await YS.download(snap.path);
    const text = await res.text();
    const parsed = YS.parseSnapshot(text);
    const stats = await YS.merge(store, parsed);
    YS.setLastSync();
    return stats;
  };

  /** Обмен «туда и обратно» одним нажатием: сначала забрать чужое, потом отдать своё */
  YS.sync = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    let pullStats = null;
    if (snap) {
      const res = await YS.download(snap.path);
      const parsed = YS.parseSnapshot(await res.text());
      pullStats = await YS.merge(store, parsed);
    }
    const pushInfo = await YS.push(store);
    return { pull: pullStats, push: pushInfo };
  };

  /* -------------------------------------------------------------
   * 4a. Автоматическая синхронизация
   * ----------------------------------------------------------- */
  let autoTimer = null;
  let autoBusy = false;
  const autoListeners = [];

  /** Подписаться на события автоматической синхронизации */
  YS.onAuto = function (fn) {
    autoListeners.push(fn);
    return function () {
      const i = autoListeners.indexOf(fn);
      if (i >= 0) autoListeners.splice(i, 1);
    };
  };

  function emit(evt) {
    for (const fn of autoListeners) {
      try { fn(evt); } catch (e) { console.warn('sync listener', e); }
    }
  }

  /**
   * Однократная автоматическая синхронизация.
   * Молча завершается, если:
   *   • нет токена (пользователь ещё не входил в этом браузере);
   *   • нет сети;
   *   • база на Диске пуста (тогда только выгружаем своё).
   * @returns {object|null} статистика либо null, если синхронизация не выполнялась
   */
  YS.autoSync = async function (store) {
    if (autoBusy) return null;
    if (!YS.getToken()) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    autoBusy = true;
    const t0 = Date.now();
    try {
      emit({ type: 'start' });
      const r = await YS.sync(store);
      emit({ type: 'done', result: r, ms: Date.now() - t0 });
      return r;
    } catch (e) {
      // истёк токен — молча разлогиниваемся, чтобы не мешать диалогами
      if (/истёк|401|авториз/i.test(e.message || '')) {
        YS.logout();
        emit({ type: 'auth-lost', error: e });
      } else {
        emit({ type: 'error', error: e });
      }
      return null;
    } finally {
      autoBusy = false;
    }
  };

  /** Запустить фоновую синхронизацию по таймеру */
  YS.startAuto = function (store, minutes) {
    YS.stopAuto();
    const cfg = global.APP_CONFIG || {};
    const every = Number(minutes !== undefined ? minutes : cfg.autoSyncMinutes);
    if (!every || every <= 0) return;
    autoTimer = setInterval(() => { YS.autoSync(store); }, every * 60 * 1000);
  };

  YS.stopAuto = function () {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };

  YS.isAutoBusy = function () { return autoBusy; };

  /* -------------------------------------------------------------
   * 5. Экспорт/импорт архива файлом (работает без Диска)
   * ----------------------------------------------------------- */
  YS.downloadBackup = async function (store) {
    const snap = await YS.buildSnapshot(store);
    const name = 'audit-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    return { snap, name, text: JSON.stringify(snap, null, 1) };
  };

  YS.importBackup = async function (store, text) {
    return YS.merge(store, YS.parseSnapshot(text));
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.YS = YS;
  if (typeof module !== 'undefined' && module.exports) module.exports = YS;
})(this);
ирект после авторизации вернёт
 *    нас на этот же файл с #access_token=... — токен забираем из hash.
 *
 * Что синхронизируем: чек-листы (JSON, включая фотографии) и шаблоны
 * формата (.xlsx). Каждая запись — отдельный файл, поэтому конфликтов
 * «кто перезаписал» меньше; при выгрузке сравниваем updatedAt.
 */
(function (global) {
  'use strict';
  const YS = {};

  const API = 'https://cloud-api.yandex.net/v1/disk';
  const OAUTH = 'https://oauth.yandex.ru/authorize';
  const DIR = 'app:/audit-sync';           // папка приложения на Диске
  const LS = {
    token: 'aa:yandex:token',
    clientId: 'aa:yandex:clientid',
    login: 'aa:yandex:login',
    lastSync: 'aa:yandex:lastsync',
  };

  /* -------------------------------------------------------------
   * 1. Настройки и токен
   * ----------------------------------------------------------- */

  /**
   * Client ID берётся в таком порядке:
   *   1) из config.js (вписан один раз — работает на всех устройствах);
   *   2) из localStorage (введён вручную или из ?client_id=… в адресе).
   */
  YS.getClientId = function () {
    const cfg = global.APP_CONFIG;
    if (cfg && cfg.isConfigured && cfg.isConfigured()) return String(cfg.yandexClientId).trim();
    try { return localStorage.getItem(LS.clientId) || ''; } catch (e) { return ''; }
  };
  YS.setClientId = function (id) {
    try { localStorage.setItem(LS.clientId, String(id || '').trim()); } catch (e) { /* ignore */ }
  };

  /** Client ID задан заранее в config.js — тогда ручной ввод не нужен */
  YS.isConfigured = function () {
    const cfg = global.APP_CONFIG;
    return !!(cfg && cfg.isConfigured && cfg.isConfigured());
  };


  YS.getToken = function () {
    try {
      const raw = localStorage.getItem(LS.token);
      if (!raw) return null;
      const t = JSON.parse(raw);
      if (!t || !t.access_token) return null;
      if (t.expires_at && Date.now() > t.expires_at) return null;   // истёк
      return t;
    } catch (e) { return null; }
  };

  YS.setToken = function (token, expiresIn) {
    const rec = {
      access_token: token,
      expires_in: expiresIn || null,
      expires_at: expiresIn ? Date.now() + Number(expiresIn) * 1000 : null,
      saved_at: Date.now(),
    };
    try { localStorage.setItem(LS.token, JSON.stringify(rec)); } catch (e) { /* ignore */ }
    return rec;
  };

  YS.logout = function () {
    try {
      localStorage.removeItem(LS.token);
      localStorage.removeItem(LS.login);
      localStorage.removeItem(LS.lastSync);
    } catch (e) { /* ignore */ }
  };

  YS.getLogin = function () {
    try { return localStorage.getItem(LS.login) || ''; } catch (e) { return ''; }
  };
  YS.setLogin = function (l) {
    try { localStorage.setItem(LS.login, String(l || '')); } catch (e) { /* ignore */ }
  };

  YS.getLastSync = function () {
    try { return Number(localStorage.getItem(LS.lastSync) || 0); } catch (e) { return 0; }
  };
  YS.setLastSync = function (ts) {
    try { localStorage.setItem(LS.lastSync, String(ts || Date.now())); } catch (e) { /* ignore */ }
  };

  /**
   * Разобрать токен из адресной строки (после редиректа с oauth.yandex.ru).
   * Токен приходит во фрагменте: #access_token=...&expires_in=...
   * @returns {object|null} {access_token, expires_in} либо null
   */
  YS.captureTokenFromUrl = function () {
    const href = String(location.href || '');
    const hashIdx = href.indexOf('#');
    if (hashIdx < 0) return null;
    const hash = href.slice(hashIdx + 1);
    if (hash.indexOf('access_token') < 0 && hash.indexOf('error') < 0) return null;
    const p = new URLSearchParams(hash);
    const err = p.get('error');
    if (err) {
      YS.clearHash();
      return { error: err, error_description: p.get('error_description') || '' };
    }
    const tok = p.get('access_token');
    if (!tok) return null;
    const exp = p.get('expires_in');
    YS.setToken(tok, exp);
    YS.clearHash();
    return { access_token: tok, expires_in: exp ? Number(exp) : null };
  };

  YS.clearHash = function () {
    try {
      const clean = location.href.split('#')[0];
      history.replaceState(null, '', clean);
    } catch (e) { /* ignore */ }
  };

  /** Сформировать URL страницы авторизации */
  YS.authUrl = function (clientId, redirectUri, opts) {
    opts = opts || {};
    const u = new URL(OAUTH);
    u.searchParams.set('response_type', 'token');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    if (opts.forceConfirm) u.searchParams.set('force_confirm', 'yes');
    return u.toString();
  };

  /** Открыть окно авторизации */
  YS.authorize = function (clientId) {
    const redirect = String(location.href).split('#')[0];
    const url = YS.authUrl(clientId, redirect);
    const w = window.open(url, 'yandex-oauth', 'width=720,height=760');
    return { url, win: w, blocked: !w };
  };

  /* -------------------------------------------------------------
   * 2. Низкоуровневые HTTP-вызовы к API Диска
   * ----------------------------------------------------------- */
  function authHeader() {
    const t = YS.getToken();
    if (!t) throw new Error('Нет доступа к Яндекс.Диску — подключите диск.');
    return 'OAuth ' + t.access_token;
  }

  async function apiFetch(path, opts) {
    opts = opts || {};
    const url = path.startsWith('http') ? path : API + path;
    const headers = Object.assign({}, opts.headers || {});
    if (!opts.noAuth) headers.Authorization = authHeader();
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || 'GET',
        headers,
        body: opts.body,
      });
    } catch (e) {
      throw new Error('Нет связи с Яндекс.Диском. Проверьте интернет. (' + e.message + ')');
    }
    if (res.status === 401) throw new Error('Доступ к Диску истёк. Подключите Диск заново.');
    return res;
  }

  /** Ошибка API -> понятный текст */
  async function apiError(res, what) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const j = await res.json();
      if (j && (j.message || j.description || j.error)) {
        msg = (j.message || j.description || j.error) + (j.error ? ' (' + j.error + ')' : '');
      }
    } catch (e) { /* ignore */ }
    return new Error((what ? what + ': ' : '') + msg);
  }

  /** Данные о пользователе / диске (проверка токена) */
  YS.checkAuth = async function () {
    const res = await apiFetch('/?fields=user.login,total_space,used_space');
    if (!res.ok) throw await apiError(res, 'Диск');
    const j = await res.json();
    const login = j && j.user ? j.user.login : '';
    if (login) YS.setLogin(login);
    return { login, total: j.total_space, used: j.used_space };
  };

  /** Создать папку (если уже есть — не ошибка) */
  YS.ensureDir = async function (path) {
    path = path || DIR;
    // mkdir вложенных папок не умеет — создаём по частям
    const parts = path.replace(/^app:\//, '').split('/').filter(Boolean);
    let cur = 'app:/';
    for (const part of parts) {
      cur += (cur.endsWith('/') ? '' : '/') + part;
      const res = await apiFetch('/resources?path=' + encodeURIComponent(cur));
      if (res.status === 200) continue;          // уже есть
      if (res.status === 404) {
        const mk = await apiFetch('/resources?path=' + encodeURIComponent(cur), { method: 'PUT' });
        if (!mk.ok && mk.status !== 409) throw await apiError(mk, 'Создание папки');
      } else {
        throw await apiError(res, 'Папка');
      }
    }
    return cur;
  };

  /** Список файлов в папке синхронизации */
  YS.list = async function (dir) {
    dir = dir || DIR;
    const fields = '_embedded.items.name,_embedded.items.path,_embedded.items.size,_embedded.items.modified,_embedded.items.resource_id,_embedded.total';
    const res = await apiFetch('/resources?path=' + encodeURIComponent(dir) + '&limit=1000&fields=' + encodeURIComponent(fields));
    if (res.status === 404) return [];
    if (!res.ok) throw await apiError(res, 'Список файлов');
    const j = await res.json();
    const items = (j._embedded && j._embedded.items) || [];
    return items.filter((x) => x && !x.type || x.type !== 'dir');
  };

  /** Загрузить файл (content: Blob|string|Uint8Array) */
  YS.upload = async function (name, content, dir) {
    dir = dir || DIR;
    const path = dir + '/' + name;
    const ures = await apiFetch('/resources/upload?path=' + encodeURIComponent(path) + '&overwrite=true');
    if (!ures.ok) throw await apiError(ures, 'Подготовка загрузки');
    const link = await ures.json();
    let body = content;
    if (typeof content === 'string') body = new Blob([content], { type: 'application/json' });
    let up;
    try {
      up = await fetch(link.href, { method: link.method || 'PUT', body });
    } catch (e) {
      throw new Error('Не удалось передать файл на Диск: ' + e.message);
    }
    if (!up.ok) throw await apiError(up, 'Загрузка файла');
    return path;
  };

  /** Скачать файл как текст/Blob */
  YS.download = async function (path) {
    const res = await apiFetch('/resources/download?path=' + encodeURIComponent(path));
    if (!res.ok) throw await apiError(res, 'Скачивание');
    const j = await res.json();
    let fileRes;
    try {
      fileRes = await fetch(j.href);           // ссылка на хранилище, токен не нужен
    } catch (e) {
      throw new Error('Не удалось скачать файл с Диска: ' + e.message);
    }
    if (!fileRes.ok) throw new Error('Не удалось скачать файл: ' + fileRes.status);
    return fileRes;
  };

  YS.DIR = DIR;
  YS.LS = LS;

  /* -------------------------------------------------------------
   * 3. Формат обмена: «архив» приложения одним файлом
   * ----------------------------------------------------------- */
  const SNAPSHOT = 'audit-snapshot.json';

  /** Собрать снимок для выгрузки из текущих данных */
  YS.buildSnapshot = async function (store) {
    const audits = await store.all('audits');
    const templates = await store.all('templates');
    return {
      format: 'audit-app-snapshot',
      version: 1,
      exportedAt: new Date().toISOString(),
      device: deviceName(),
      audits: audits.map(stripAudit),
      templates: templates.map((t) => ({
        id: t.id, code: t.code, name: t.name, fileName: t.fileName,
        importedAt: t.importedAt,
        summary: t.summary || null,
        bytes: t.bytes ? XIO.bytesToBase64(t.bytes instanceof Uint8Array ? t.bytes : new Uint8Array(t.bytes)) : null,
      })),
    };
  };

  function stripAudit(a) {
    return {
      id: a.id, templateId: a.templateId, code: a.code, name: a.name, site: a.site,
      source: a.source, version: a.version, developedBy: a.developedBy, date1904: a.date1904,
      auditDateSerial: a.auditDateSerial, commission: a.commission, representative: a.representative,
      sections: a.sections, items: a.items, generalComment: a.generalComment,
      actions: a.actions, meta: a.meta, importedPhotos: a.importedPhotos || [],
      createdAt: a.createdAt, updatedAt: a.updatedAt, importedFileName: a.importedFileName,
    };
  }

  function deviceName() {
    try {
      const ua = navigator.userAgent || '';
      if (/Android/i.test(ua)) return 'Android';
      if (/iPhone|iPad/i.test(ua)) return 'iOS';
      if (/Windows/i.test(ua)) return 'Windows';
      if (/Mac/i.test(ua)) return 'Mac';
      return 'Браузер';
    } catch (e) { return 'Устройство'; }
  }
  YS.deviceName = deviceName;

  /** Разбор входящего снимка */
  YS.parseSnapshot = function (text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { throw new Error('Файл синхронизации повреждён.'); }
    if (!j || j.format !== 'audit-app-snapshot') throw new Error('Это не файл синхронизации этого приложения.');
    return j;
  };

  /**
   * Слить входящий снимок с локальными данными.
   * Правило: побеждает запись с более свежим updatedAt.
   * @returns {object} статистика { added, updated, skipped, templatesAdded, templatesUpdated }
   */
  YS.merge = async function (store, snapshot) {
    const stats = { added: 0, updated: 0, skipped: 0, templatesAdded: 0, templatesUpdated: 0 };
    const localAudits = await store.all('audits');
    const byId = new Map(localAudits.map((a) => [a.id, a]));

    for (const inc of snapshot.audits || []) {
      if (!inc || !inc.id) continue;
      const cur = byId.get(inc.id);
      if (!cur) {
        await store.put('audits', inc);
        stats.added++;
      } else {
        const tIn = Date.parse(inc.updatedAt || 0) || 0;
        const tCur = Date.parse(cur.updatedAt || 0) || 0;
        if (tIn > tCur) {
          await store.put('audits', inc);
          stats.updated++;
        } else {
          stats.skipped++;
        }
      }
    }

    for (const inc of snapshot.templates || []) {
      if (!inc || !inc.id) continue;
      const cur = await store.get('templates', inc.id);
      const bytes = inc.bytes ? XIO.base64ToBytes(inc.bytes) : null;
      const rec = {
        id: inc.id, code: inc.code, name: inc.name, fileName: inc.fileName,
        importedAt: inc.importedAt, summary: inc.summary, bytes,
      };
      if (!cur) {
        await store.put('templates', rec);
        stats.templatesAdded++;
      } else {
        // шаблон обновляем, только если локального нет байтов
        if (!cur.bytes && bytes) {
          await store.put('templates', rec);
          stats.templatesUpdated++;
        }
      }
    }
    return stats;
  };

  /** Полная выгрузка локальных данных на Диск (снимок) */
  YS.push = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const snap = await YS.buildSnapshot(store);
    const text = JSON.stringify(snap);
    const name = SNAPSHOT;
    await YS.upload(name, text, DIR);
    YS.setLastSync();
    return { bytes: text.length, audits: snap.audits.length, templates: snap.templates.length, name };
  };

  /** Забрать снимок с Диска и слить с локальными */
  YS.pull = async function (store) {
    await YS.checkAuth();
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    if (!snap) throw new Error('На Диске пока нет данных этого приложения. Сначала загрузите.');
    const res = await YS.download(snap.path);
    const text = await res.text();
    const parsed = YS.parseSnapshot(text);
    const stats = await YS.merge(store, parsed);
    YS.setLastSync();
    return stats;
  };

  /** Обмен «туда и обратно» одним нажатием: сначала забрать чужое, потом отдать своё */
  YS.sync = async function (store) {
    await YS.checkAuth();
    await YS.ensureDir(DIR);
    const files = await YS.list(DIR);
    const snap = files.find((f) => f.name === SNAPSHOT);
    let pullStats = null;
    if (snap) {
      const res = await YS.download(snap.path);
      const parsed = YS.parseSnapshot(await res.text());
      pullStats = await YS.merge(store, parsed);
    }
    const pushInfo = await YS.push(store);
    return { pull: pullStats, push: pushInfo };
  };

  /* -------------------------------------------------------------
   * 4a. Автоматическая синхронизация
   * ----------------------------------------------------------- */
  let autoTimer = null;
  let autoBusy = false;
  const autoListeners = [];

  /** Подписаться на события автоматической синхронизации */
  YS.onAuto = function (fn) {
    autoListeners.push(fn);
    return function () {
      const i = autoListeners.indexOf(fn);
      if (i >= 0) autoListeners.splice(i, 1);
    };
  };

  function emit(evt) {
    for (const fn of autoListeners) {
      try { fn(evt); } catch (e) { console.warn('sync listener', e); }
    }
  }

  /**
   * Однократная автоматическая синхронизация.
   * Молча завершается, если:
   *   • нет токена (пользователь ещё не входил в этом браузере);
   *   • нет сети;
   *   • база на Диске пуста (тогда только выгружаем своё).
   * @returns {object|null} статистика либо null, если синхронизация не выполнялась
   */
  YS.autoSync = async function (store) {
    if (autoBusy) return null;
    if (!YS.getToken()) return null;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
    autoBusy = true;
    const t0 = Date.now();
    try {
      emit({ type: 'start' });
      const r = await YS.sync(store);
      emit({ type: 'done', result: r, ms: Date.now() - t0 });
      return r;
    } catch (e) {
      // истёк токен — молча разлогиниваемся, чтобы не мешать диалогами
      if (/истёк|401|авториз/i.test(e.message || '')) {
        YS.logout();
        emit({ type: 'auth-lost', error: e });
      } else {
        emit({ type: 'error', error: e });
      }
      return null;
    } finally {
      autoBusy = false;
    }
  };

  /** Запустить фоновую синхронизацию по таймеру */
  YS.startAuto = function (store, minutes) {
    YS.stopAuto();
    const cfg = global.APP_CONFIG || {};
    const every = Number(minutes !== undefined ? minutes : cfg.autoSyncMinutes);
    if (!every || every <= 0) return;
    autoTimer = setInterval(() => { YS.autoSync(store); }, every * 60 * 1000);
  };

  YS.stopAuto = function () {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  };

  YS.isAutoBusy = function () { return autoBusy; };

  /* -------------------------------------------------------------
   * 5. Экспорт/импорт архива файлом (работает без Диска)
   * ----------------------------------------------------------- */
  YS.downloadBackup = async function (store) {
    const snap = await YS.buildSnapshot(store);
    const name = 'audit-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    return { snap, name, text: JSON.stringify(snap, null, 1) };
  };

  YS.importBackup = async function (store, text) {
    return YS.merge(store, YS.parseSnapshot(text));
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.YS = YS;
  if (typeof module !== 'undefined' && module.exports) module.exports = YS;
})(this);
