/**
 * app.js — приложение «Чек-листы расширенного аудита».
 *
 * Разделы (левое меню):
 *   • Чек-листы        — список сохранённых аудитов;
 *   • Новый аудит      — импорт шаблона / копия;
 *   • Архив            — отбор по датам и периоду;
 *   • Итоговая таблица — сводная ПУ-СК-ТБ-092 и выгрузка в Excel;
 *   • Сводки и дайджест — аудит / месяц / квартал / год + PDF.
 */
(function () {
  'use strict';

  /* =============================================================
   * 1. Хранилище
   * =========================================================== */
  const DB_NAME = 'audit-app';
  const DB_VER = 1;
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('no-idb'));
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('idb-timeout'));
      }, 2500);
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VER);
      } catch (e) {
        clearTimeout(timer);
        return reject(e);
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('audits')) db.createObjectStore('audits', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('templates')) db.createObjectStore('templates', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('media')) db.createObjectStore('media', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        if (settled) { try { req.result.close(); } catch (e) { /* ignore */ } return; }
        settled = true;
        const db = req.result;
        db.onversionchange = () => { try { db.close(); } catch (e) { /* ignore */ } };
        resolve(db);
      };
      req.onerror = () => { clearTimeout(timer); if (!settled) { settled = true; reject(req.error || new Error('idb-error')); } };
      req.onblocked = () => { clearTimeout(timer); if (!settled) { settled = true; reject(new Error('idb-blocked')); } };
    });
    dbPromise.catch(() => { dbPromise = Promise.reject(new Error('idb-unavailable')); });
    return dbPromise;
  }

  let backendResolved = null;
  let backendTask = null;
  function getDB() {
    if (backendResolved !== null) return Promise.resolve(backendResolved);
    if (!backendTask) {
      backendTask = openDB().then(
        (db) => { backendResolved = db; return db; },
        () => { backendResolved = false; return false; }
      );
    }
    return backendTask;
  }

  function toStorable(val) {
    if (!val || typeof val !== 'object') return val;
    const out = {};
    for (const k in val) {
      if (!Object.prototype.hasOwnProperty.call(val, k)) continue;
      const v = val[k];
      if (v instanceof Uint8Array) out[k] = { __b64: XIO.bytesToBase64(v) };
      else if (v instanceof ArrayBuffer) out[k] = { __b64: XIO.bytesToBase64(new Uint8Array(v)) };
      else out[k] = v;
    }
    return out;
  }

  function fromStorable(val) {
    if (!val || typeof val !== 'object') return val;
    const out = {};
    for (const k in val) {
      if (!Object.prototype.hasOwnProperty.call(val, k)) continue;
      const v = val[k];
      if (v && typeof v === 'object' && typeof v.__b64 === 'string') out[k] = XIO.base64ToBytes(v.__b64);
      else out[k] = v;
    }
    return out;
  }

  const Store = {
    async get(store, key) {
      try {
        const db = await getDB();
        if (!db) throw new Error('no-idb');
        const raw = await new Promise((res, rej) => {
          const tx = db.transaction(store, 'readonly');
          const r = tx.objectStore(store).get(key);
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        return raw === undefined ? undefined : fromStorable(raw);
      } catch (e) {
        const s = localStorage.getItem('aa:' + store + ':' + key);
        return s ? fromStorable(JSON.parse(s)) : undefined;
      }
    },
    async put(store, val) {
      const data = toStorable(val);
      try {
        const db = await getDB();
        if (!db) throw new Error('no-idb');
        return await new Promise((res, rej) => {
          const tx = db.transaction(store, 'readwrite');
          tx.objectStore(store).put(data);
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error);
          tx.onabort = () => rej(tx.error || new Error('abort'));
        });
      } catch (e) {
        try {
          localStorage.setItem('aa:' + store + ':' + val.id, JSON.stringify(data));
        } catch (e2) {
          throw new Error('Не удалось сохранить: локальное хранилище переполнено. Удалите старые аудиты или фотографии.');
        }
      }
    },
    async del(store, key) {
      try {
        const db = await getDB();
        if (!db) throw new Error('no-idb');
        return await new Promise((res, rej) => {
          const tx = db.transaction(store, 'readwrite');
          tx.objectStore(store).delete(key);
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error);
        });
      } catch (e) {
        localStorage.removeItem('aa:' + store + ':' + key);
      }
    },
    async all(store) {
      try {
        const db = await getDB();
        if (!db) throw new Error('no-idb');
        const raw = await new Promise((res, rej) => {
          const tx = db.transaction(store, 'readonly');
          const r = tx.objectStore(store).getAll();
          r.onsuccess = () => res(r.result || []);
          r.onerror = () => rej(r.error);
        });
        return raw.map(fromStorable);
      } catch (e) {
        const out = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.startsWith('aa:' + store + ':')) {
            try { out.push(fromStorable(JSON.parse(localStorage.getItem(k)))); } catch (e2) { /* ignore */ }
          }
        }
        return out;
      }
    },
  };

  /* =============================================================
   * 2. Состояние
   * =========================================================== */
  const State = {
    view: 'audits',
    audits: [],
    templates: [],
    current: null,
    filter: '',
    archiveFilter: { q: '', mode: 'all', year: '', month: '', quarter: '', from: '', to: '' },
    digestSel: { kind: 'audit', auditId: '', year: '', month: '', quarter: '' },
    collapsed: {},
    lastView: 'audits',
  };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const uid = () => 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  let LOGO = 'img/logo.png';
  try { LOGO = new URL('img/logo.png', location.href).href; } catch (e) { /* keep relative */ }

  function toast(msg, kind) {
    let box = $('.toasts');
    if (!box) { box = document.createElement('div'); box.className = 'toasts'; document.body.appendChild(box); }
    const el = document.createElement('div');
    el.className = 'toast ' + (kind || '');
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 320); }, kind === 'err' ? 6500 : 3200);
  }

  function confirmDialog(title, text, okLabel) {
    return new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'modal-back';
      back.innerHTML = '<div class="modal" style="max-width:440px">' +
        '<div class="modal-head"><h3>' + esc(title) + '</h3></div>' +
        '<div class="modal-body">' + esc(text) + '</div>' +
        '<div class="modal-foot"><button class="btn" data-r="0">Отмена</button>' +
        '<button class="btn danger" data-r="1">' + esc(okLabel || 'Удалить') + '</button></div></div>';
      document.body.appendChild(back);
      back.addEventListener('click', (e) => {
        const b = e.target.closest('[data-r]');
        if (b) { back.remove(); resolve(b.dataset.r === '1'); }
        else if (e.target === back) { back.remove(); resolve(false); }
      });
    });
  }

  function modal(html, opts) {
    opts = opts || {};
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = '<div class="modal ' + (opts.wide ? 'wide' : '') + '">' + html + '</div>';
    document.body.appendChild(back);
    const close = () => { back.remove(); if (opts.onClose) opts.onClose(); };
    back.addEventListener('click', (e) => {
      if (e.target === back || e.target.closest('[data-close]')) close();
    });
    return { el: back, close, body: $('.modal-body', back) };
  }

  /* =============================================================
   * 3. Утилиты
   * =========================================================== */
  function fmtDate(serial, date1904) {
    if (serial === null || serial === undefined || serial === '') return '';
    const d = XIO.serialToDate(serial, date1904);
    return d ? XIO.fmtDate(d) : '';
  }
  function dateInputValue(serial, date1904) {
    if (serial === null || serial === undefined || serial === '') return '';
    const d = XIO.serialToDate(serial, date1904);
    if (!d) return '';
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function pctClass(p) { return p === null || p === undefined || isNaN(p) ? '' : p < 85 ? 'bad' : p < 92 ? 'warn' : 'ok'; }
  function levelOf(p) { return p === null || p === undefined || isNaN(p) ? 'na' : p < 85 ? 'bad' : p < 92 ? 'warn' : 'ok'; }
  function levelColor(lv) { return lv === 'bad' ? 'var(--bad)' : lv === 'warn' ? 'var(--warn)' : lv === 'ok' ? 'var(--ok)' : 'inherit'; }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function readFileAsArrayBuffer(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(file);
    });
  }

  async function compressImage(file, maxSide, quality) {
    maxSide = maxSide || 1500;
    quality = quality || 0.8;
    const dataUrl = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(fr.error);
      fr.readAsDataURL(file);
    });
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = () => rej(new Error('bad image'));
      im.src = dataUrl;
    });
    let { width, height } = img;
    const scale = Math.min(1, maxSide / Math.max(width, height));
    width = Math.round(width * scale);
    height = Math.round(height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', quality);
  }

  /* =============================================================
   * 4. Данные
   * =========================================================== */
  async function refreshData() {
    State.audits = (await Store.all('audits')).sort((a, b) => {
      const da = XIO.serialToDate(a.auditDateSerial, a.date1904);
      const db2 = XIO.serialToDate(b.auditDateSerial, b.date1904);
      if (da && db2) return db2.getTime() - da.getTime();
      if (da) return -1;
      if (db2) return 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });
    State.templates = await Store.all('templates');
    const badge = $('#badge-audits');
    if (badge) badge.textContent = State.audits.length;
  }

  function score(a) {
    const r = EX.computeScore(a);
    return { ratio: r.ratio, percent: r.percent, sum: r.sum, count: r.count };
  }

  /* =============================================================
   * 5. Навигация
   * =========================================================== */
  function setView(view, opts) {
    if (State.current && view !== 'editor') flushSave();
    if (view !== 'editor') State.current = null;
    State.view = view;
    $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('#sidebar').classList.remove('open');
    updateTopbar();
    render();
    if (!opts || !opts.keepScroll) window.scrollTo(0, 0);
  }

  function updateTopbar() {
    const c = $('#top-actions');
    const crumbs = $('#crumbs');
    if (State.view === 'editor' && State.current) {
      crumbs.innerHTML = '<a href="#" id="crumb-back">Чек-листы</a><span class="sep">/</span><b>' + esc(State.current.code || '') + '</b>';
      c.innerHTML = '<button class="btn" id="btn-tpl-dl">Шаблон формата</button>' +
        '<button class="btn" id="btn-digest-one">📄 Сводка</button>' +
        '<button class="btn primary" id="btn-export">⬇ Экспорт в Excel</button>';
      const b = $('#crumb-back');
      if (b) b.addEventListener('click', (e) => { e.preventDefault(); closeEditor(); });
      $('#btn-export').addEventListener('click', () => exportAudit(State.current.id));
      $('#btn-tpl-dl').addEventListener('click', downloadTemplate);
      $('#btn-digest-one').addEventListener('click', () => openAuditDigest(State.current));
    } else {
      const titles = { audits: 'Чек-листы', new: 'Новый аудит', archive: 'Архив', summary: 'Итоговая таблица', digest: 'Сводки и дайджест', sync: 'Синхронизация' };
      crumbs.innerHTML = '<b>' + (titles[State.view] || 'Чек-листы') + '</b>';
      c.innerHTML = '<button class="btn" id="btn-import-top"><span class="ico">↓</span> Импорт</button>';
      $('#btn-import-top').addEventListener('click', pickFiles);
    }
  }

  function render() {
    const root = $('#root');
    if (State.view === 'editor' && State.current) return renderEditor(root, State.current);
    if (State.view === 'new') return renderNew(root);
    if (State.view === 'archive') return renderArchive(root);
    if (State.view === 'summary') return renderSummary(root);
    if (State.view === 'digest') return renderDigest(root);
    if (State.view === 'sync') return renderSync(root);
    return renderList(root);
  }

  /* =============================================================
   * 6. Список чек-листов
   * =========================================================== */
  function statCard(label, value, hint, color) {
    return '<div class="stat"><div class="lbl">' + esc(label) + '</div>' +
      '<div class="val" style="color:' + (color || 'inherit') + '">' + value + '</div>' +
      '<div class="hint">' + esc(hint) + '</div></div>';
  }

  function auditCard(a) {
    const si = score(a);
    const empty = (a.items || []).filter((i) => i.score === null).length;
    const bad = (a.items || []).filter((i) => i.score === 0).length;
    const p = si.count ? Math.round(si.percent * 10) / 10 : null;
    const lv = levelOf(p);
    return '<div class="audit-card lv-' + lv + '" data-id="' + esc(a.id) + '">' +
      '<div class="code">' + esc(a.code) + '</div>' +
      '<div class="name">' + esc(a.name) + '</div>' +
      '<div class="meta"><span>📅 ' + esc(fmtDate(a.auditDateSerial, a.date1904) || 'дата не указана') + '</span>' +
      (bad ? '<span class="chip bad">' + bad + ' несоотв.</span>' : '') +
      (empty ? '<span class="chip warn">' + empty + ' без оценки</span>' : '') +
      '</div>' +
      '<div class="row2"><div>' +
      '<div class="pct" style="color:' + levelColor(lv) + '">' + (p === null ? '—' : p + '%') + '</div>' +
      '<div class="bar ' + pctClass(p) + ' mt8" style="width:120px"><i style="width:' + Math.max(0, Math.min(100, p || 0)) + '%"></i></div>' +
      '</div><div class="tools">' +
      '<button class="btn sm ghost" data-act="digest" data-id="' + esc(a.id) + '" title="Сводка / PDF">📄</button>' +
      '<button class="btn sm ghost" data-act="copy" data-id="' + esc(a.id) + '" title="Новый аудит на основе этого">⧉</button>' +
      '<button class="btn sm ghost" data-act="export" data-id="' + esc(a.id) + '" title="Экспорт в Excel">⬇</button>' +
      '<button class="btn sm ghost danger" data-act="delete" data-id="' + esc(a.id) + '" title="Удалить">🗑</button>' +
      '</div></div></div>';
  }

  function renderList(root) {
    const all = State.audits;
    const f = State.listFilter || (State.listFilter = { q: '', mode: 'all', year: '', month: '', quarter: '', from: '', to: '' });

    const years = Array.from(new Set(all.map((a) => {
      const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
      return d ? d.getFullYear() : null;
    }).filter(Boolean))).sort((a, b) => b - a);
    const curYear = years.length ? years[0] : new Date().getFullYear();

    const list = all.filter((a) => archiveMatches(a, f));
    const scored = all.map((a) => score(a)).filter((s) => s.count > 0);
    const avg = scored.length ? scored.reduce((x, s) => x + s.percent, 0) / scored.length : null;
    const badTotal = all.reduce((n, a) => n + (a.items || []).filter((i) => i.score === 0).length, 0);

    // группируем по дате аудита: сначала свежие
    const groups = new Map();
    for (const a of list) {
      const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
      const key = d ? d.toISOString().slice(0, 10) : '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(a);
    }
    const orderedKeys = Array.from(groups.keys()).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    const groupLabel = (key) => {
      if (!key) return 'Дата не указана';
      const d = new Date(key + 'T00:00:00');
      const DD = String(d.getDate()).padStart(2, '0');
      const MM = String(d.getMonth() + 1).padStart(2, '0');
      return DD + '.' + MM + '.' + d.getFullYear();
    };

    root.innerHTML =
      '<div class="stat-grid">' +
      statCard('Проведено аудитов', all.length, 'сохранено в приложении') +
      statCard('Средняя оценка', avg === null ? '—' : avg.toFixed(1) + '<small>%</small>', 'по всем участкам', levelColor(levelOf(avg))) +
      statCard('Несоответствий', badTotal, 'всего выявлено') +
      statCard('Шаблонов формата', State.templates.filter((t) => t.id !== 'tpl-summary').length, 'для выгрузки Excel') +
      '</div>' +

      '<div class="card"><div class="card-head"><h2>Чек-листы аудитов</h2>' +
      '<span class="sub">' + list.length + ' шт.</span>' +
      '<div class="right toolbar">' +
      '<input class="search" id="flt" placeholder="Поиск по участку, комиссии…" value="' + esc(f.q) + '">' +
      '<button class="btn primary" id="btn-import"><span class="ico">↓</span> Импорт чек-листа</button>' +
      '</div></div><div class="card-body">' +

      // отбор по дате / периоду — как в архиве
      (all.length ? '<div class="period-bar">' +
        '<div class="field"><label>Тип отбора</label><div class="seg" id="lst-mode">' +
        '<button data-m="all" class="' + (f.mode === 'all' ? 'on' : '') + '">Все</button>' +
        '<button data-m="period" class="' + (f.mode === 'period' ? 'on' : '') + '">Период</button>' +
        '<button data-m="range" class="' + (f.mode === 'range' ? 'on' : '') + '">Даты</button>' +
        '</div></div>' +
        (f.mode === 'period' ? (
          '<div class="field"><label>Год</label><select class="select" id="lst-year">' +
          (years.length ? years : [curYear]).map((y) => '<option ' + (String(f.year) === String(y) ? 'selected' : '') + '>' + y + '</option>').join('') +
          '</select></div>' +
          '<div class="field"><label>Квартал</label><select class="select" id="lst-quarter">' +
          '<option value="">все</option>' +
          [1, 2, 3, 4].map((q) => '<option value="' + q + '"' + (String(f.quarter) === String(q) ? ' selected' : '') + '>' + q + '</option>').join('') +
          '</select></div>' +
          '<div class="field"><label>Месяц</label><select class="select" id="lst-month">' +
          '<option value="">все</option>' +
          DG.MONTHS.map((m, i) => '<option value="' + i + '"' + (String(f.month) === String(i) ? ' selected' : '') + '>' + m + '</option>').join('') +
          '</select></div>'
        ) : '') +
        (f.mode === 'range' ? (
          '<div class="field"><label>С даты</label><input class="input" type="date" id="lst-from" value="' + esc(f.from) + '"></div>' +
          '<div class="field"><label>По дату</label><input class="input" type="date" id="lst-to" value="' + esc(f.to) + '"></div>'
        ) : '') +
        '<button class="btn" id="lst-reset">Сбросить</button>' +
        '</div>' : '') +

      (all.length === 0 ?
        '<div class="drop" id="drop"><div class="big">📋</div>' +
        '<div><b>Перетащите сюда файл чек-листа</b> (.xlsx)</div>' +
        '<div class="mt8">или нажмите, чтобы выбрать файл.<br>' +
        'Поддерживаются ПУ-СК-БК-184…191 и итоговая таблица ПУ-СК-ТБ-092.</div></div>' :
        (list.length === 0 ?
          '<div class="empty-hint">За выбранный период чек-листов не найдено</div>' :
          '<div class="kpi-wrap"><table class="kpi list-table">' +
          '<thead><tr><th>Участок</th><th>Код</th><th>Дата</th><th>Оценка</th>' +
          '<th>Несоотв.</th><th class="left">Комиссия</th><th></th></tr></thead><tbody>' +
          orderedKeys.map((key) => {
            const rows = groups.get(key);
            return '<tr class="date-row"><td colspan="7">' + esc(groupLabel(key)) +
              ' <span class="cnt">' + rows.length + ' шт.</span></td></tr>' +
              rows.map((a) => {
                const si = score(a);
                const bad = (a.items || []).filter((i) => i.score === 0).length;
                return '<tr data-open="' + esc(a.id) + '" style="cursor:pointer">' +
                  '<td class="left"><b>' + esc(a.name) + '</b></td>' +
                  '<td>' + esc(a.code) + '</td>' +
                  '<td>' + esc(fmtDate(a.auditDateSerial, a.date1904) || '—') + '</td>' +
                  '<td><span class="chip ' + pctClass(si.percent) + '">' + (si.count ? si.percent.toFixed(1) + '%' : '—') + '</span></td>' +
                  '<td class="num">' + (bad ? '<b style="color:var(--bad)">' + bad + '</b>' : '0') + '</td>' +
                  '<td class="left">' + esc(a.commission || '') + '</td>' +
                  '<td><button class="btn sm ghost" data-act="export" data-id="' + esc(a.id) + '" title="Excel">⬇</button>' +
                  '<button class="btn sm ghost" data-act="digest" data-id="' + esc(a.id) + '" title="Сводка">📄</button>' +
                  '<button class="btn sm ghost" data-act="copy" data-id="' + esc(a.id) + '" title="Новый аудит на основе этого">⧉</button>' +
                  '<button class="btn sm ghost danger" data-act="delete" data-id="' + esc(a.id) + '" title="Удалить">🗑</button></td></tr>';
              }).join('');
          }).join('') +
          '</tbody></table></div>')) +
      '</div></div>' +

      (State.templates.length ? '<div class="card"><div class="card-head"><h2>Шаблоны формата</h2>' +
        '<span class="sub">исходные файлы — по ним формируется Excel при экспорте</span></div>' +
        '<div class="card-body"><div class="audit-grid">' +
        State.templates.map((t) => '<div class="audit-card" style="cursor:default">' +
          '<div class="code">' + esc(t.code) + '</div><div class="name">' + esc(t.name) + '</div>' +
          '<div class="meta"><span>' + esc(t.fileName || '') + '</span></div></div>').join('') +
        '</div></div></div>' : '');

    const flt = $('#flt');
    if (flt) flt.addEventListener('input', (e) => {
      f.q = e.target.value;
      renderList($('#root'));
      const el = $('#flt');
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    });
    $$('#lst-mode button').forEach((b) => b.addEventListener('click', () => { f.mode = b.dataset.m; renderList(root); }));
    const bindF = (id, key) => {
      const el = $('#' + id);
      if (el) el.addEventListener('change', (e) => { f[key] = e.target.value; renderList(root); });
    };
    bindF('lst-year', 'year');
    bindF('lst-quarter', 'quarter');
    bindF('lst-month', 'month');
    bindF('lst-from', 'from');
    bindF('lst-to', 'to');
    const rst = $('#lst-reset');
    if (rst) rst.addEventListener('click', () => {
      State.listFilter = { q: '', mode: 'all', year: '', month: '', quarter: '', from: '', to: '' };
      renderList(root);
    });

    const imp = $('#btn-import');
    if (imp) imp.addEventListener('click', pickFiles);
    const drop = $('#drop');
    if (drop) {
      drop.addEventListener('click', pickFiles);
      drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
      drop.addEventListener('dragleave', () => drop.classList.remove('over'));
      drop.addEventListener('drop', async (e) => {
        e.preventDefault(); drop.classList.remove('over');
        for (const f2 of e.dataTransfer.files) await handleImportedFile(f2);
      });
    }

    $$('[data-open]').forEach((tr) => tr.addEventListener('click', (e) => {
      if (e.target.closest('[data-act]')) return;
      openAudit(tr.dataset.open);
    }));
    bindAuditCardEvents();
  }

  function bindAuditCardEvents() {
    $$('.audit-card[data-id]').forEach((el) => {
      el.addEventListener('click', (e) => { if (!e.target.closest('[data-act]')) openAudit(el.dataset.id); });
    });
    $$('[data-act]').forEach((b) => {
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = b.dataset.id;
        const act = b.dataset.act;
        if (act === 'export') await exportAudit(id);
        if (act === 'digest') {
          const a = State.audits.find((x) => x.id === id);
          if (a) openAuditDigest(a);
        }
        if (act === 'delete') {
          if (await confirmDialog('Удалить чек-лист?', 'Данные и фотографии этого аудита будут удалены безвозвратно.', 'Удалить')) {
            await Store.del('audits', id);
            await refreshData();
            toast('Чек-лист удалён');
            render();
          }
        }
        if (act === 'copy') await copyAudit(id);
      });
    });
  }

  async function copyAudit(id) {
    const a = State.audits.find((x) => x.id === id);
    if (!a) return;
    const copy = JSON.parse(JSON.stringify(a));
    copy.id = uid();
    copy.createdAt = new Date().toISOString();
    copy.updatedAt = copy.createdAt;
    (copy.items || []).forEach((it) => { it.score = 3; it.comment = ''; it.photos = []; it.textEdited = false; });
    copy.auditDateSerial = XIO.dateToSerial(new Date(), copy.date1904);
    await Store.put('audits', copy);
    await refreshData();
    toast('Создан новый аудит: все пункты отмечены «3», оценки можно изменить', 'ok');
    openAudit(copy.id);
  }

  /* =============================================================
   * 7. Импорт
   * =========================================================== */
  function pickFiles() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.xlsx';
    inp.multiple = true;
    inp.addEventListener('change', async () => {
      for (const f of inp.files) await handleImportedFile(f);
    });
    inp.click();
  }

  async function handleImportedFile(file) {
    if (!/\.xlsx$/i.test(file.name)) {
      toast('Нужен файл Excel с расширением .xlsx', 'err');
      return;
    }
    const buf = await readFileAsArrayBuffer(file);
    let zip, kind;
    try {
      zip = await XIO.openZip(buf);
      kind = CL.detect(zip.parts);
    } catch (e) {
      console.error(e);
      toast('Не удалось открыть файл: ' + e.message, 'err');
      return;
    }

    if (kind === 'summary') { openSummaryImport(file.name, buf.split ? buf : buf, zip.parts, buf); return; }

    let parsed;
    try {
      parsed = CL.parse(zip.parts, { fileName: file.name });
    } catch (e) {
      console.error(e);
      modal('<div class="modal-head"><h3>Не удалось прочитать файл</h3><button class="btn ghost sm" data-close>✕</button></div>' +
        '<div class="modal-body"><div class="err-box">' + esc(e.message) + '</div>' +
        '<p class="mt12 muted">Файл должен быть чек-листом расширенного аудита (ПУ-СК-БК-184…191) ' +
        'либо итоговой таблицей ПУ-СК-ТБ-092.</p></div>' +
        '<div class="modal-foot"><button class="btn primary" data-close>Понятно</button></div>');
      return;
    }

    const tplId = 'tpl-' + parsed.code;
    const existingTpl = await Store.get('templates', tplId);

    // Разделы и общий список пунктов должны ссылаться на ОДНИ И ТЕ ЖЕ объекты,
    // иначе правка в разделе не видна в общем списке (и наоборот).
    const itemByKey = new Map();
    const dataItems = parsed.items.map((it) => {
      // Оценки в приложении бывают только 3 или 0. Если в файле «н/д»,
      // пусто или иное значение — ставим 3 (соответствует), пользователь
      // изменит на 0 там, где найдёт несоответствие.
      const sc = it.score === 0 ? 0 : (it.score === 3 ? 3 : 3);
      const item = {
        row: it.row, num: it.num, text: it.text, doc: it.doc,
        score: sc, comment: it.comment, textEdited: false, photos: [],
      };
      itemByKey.set(it.row, item);
      return item;
    });
    const dataSections = parsed.sections.map((s) => ({
      title: s.title,
      kind: s.kind,
      row: s.row,
      items: (s.items || []).map((x) => itemByKey.get(x.row)).filter(Boolean),
    }));

    const audit = {
      id: uid(),
      templateId: tplId,
      code: parsed.code,
      name: parsed.name,
      site: parsed.site,
      source: parsed.source,
      version: parsed.version,
      developedBy: parsed.developedBy,
      date1904: parsed.date1904,
      auditDateSerial: parsed.auditDateSerial === null ? XIO.dateToSerial(new Date(), parsed.date1904) : parsed.auditDateSerial,
      commission: parsed.commission,
      representative: parsed.representative,
      sections: dataSections,
      items: dataItems,
      generalComment: parsed.generalComment,
      actions: parsed.actions,
      meta: parsed.meta,
      importedPhotos: parsed.photos || [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      importedFileName: file.name,
    };

    if (!existingTpl) {
      await Store.put('templates', {
        id: tplId, code: parsed.code, name: parsed.name,
        bytes: new Uint8Array(buf), fileName: file.name, importedAt: new Date().toISOString(),
      });
    }

    await Store.put('audits', audit);
    await refreshData();
    toast('Импортирован чек-лист ' + audit.code, 'ok');
    openAudit(audit.id);
  }

  /* =============================================================
   * 8. Экспорт
   * =========================================================== */
  function buildFileName(audit) {
    const d = fmtDate(audit.auditDateSerial, audit.date1904).replace(/\./g, '-');
    const safe = String(audit.code || 'checklist').replace(/[\\/:*?"<>|]/g, '_');
    const area = String(audit.name || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60).trim();
    return (safe + ' ' + area + (d ? ' ' + d : '')).trim() + '.xlsx';
  }

  async function exportAudit(auditId) {
    const audit = State.audits.find((a) => a.id === auditId) ||
      (State.current && State.current.id === auditId ? State.current : null);
    if (!audit) return;
    const tpl = await Store.get('templates', audit.templateId);
    if (!tpl) {
      toast('Не найден шаблон формата. Импортируйте исходный файл ещё раз.', 'err');
      return;
    }
    try {
      const b = tpl.bytes;
      const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      const out = await EX.exportChecklist(ab, audit, { photos: true });
      saveBlob(new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), buildFileName(audit));
      toast('Файл сохранён: ' + buildFileName(audit), 'ok');
    } catch (e) {
      console.error(e);
      toast('Ошибка экспорта: ' + e.message, 'err');
    }
  }

  async function downloadTemplate() {
    const a = State.current;
    if (!a) return;
    const tpl = await Store.get('templates', a.templateId);
    if (!tpl) return toast('Шаблон не найден', 'err');
    saveBlob(new Blob([tpl.bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), tpl.fileName || (tpl.code + '.xlsx'));
  }

  /* =============================================================
   * 9. Редактор
   * =========================================================== */
  function openAudit(id) {
    const a = State.audits.find((x) => x.id === id);
    if (!a) { toast('Чек-лист не найден', 'err'); return; }
    if (State.view !== 'editor') State.lastView = State.view;
    State.current = a;
    State.view = 'editor';
    $$('#nav button').forEach((b) => b.classList.remove('active'));
    updateTopbar();
    render();
    window.scrollTo(0, 0);
  }

  function closeEditor() {
    flushSave();
    State.current = null;
    setView(State.lastView === 'editor' ? 'audits' : State.lastView);
  }

  let saveTimer = null;
  let pendingSave = null;
  function saveCurrent() {
    if (!State.current) return;
    clearTimeout(saveTimer);
    pendingSave = State.current;
    saveTimer = setTimeout(async () => {
      const a = pendingSave;
      if (!a) return;
      a.updatedAt = new Date().toISOString();
      try {
        await Store.put('audits', a);
        const idx = State.audits.findIndex((x) => x.id === a.id);
        if (idx >= 0) State.audits[idx] = a; else State.audits.unshift(a);
        const st = $('#save-state');
        if (st) st.textContent = 'Сохранено ' + new Date().toLocaleTimeString('ru-RU');
      } catch (e) {
        toast(e.message, 'err');
      }
    }, 400);
  }
  function flushSave() {
    if (!State.current) return;
    clearTimeout(saveTimer);
    const a = State.current;
    a.updatedAt = new Date().toISOString();
    Store.put('audits', a).catch(() => {});
  }

  const QUICK_COMMENTS = [
    'Требование выполнено, замечаний нет.',
    'Поверхности/оборудование загрязнены. Требуется уборка.',
    'Отсутствует маркировка/идентификация.',
    'Нарушение требований 5S (порядок на рабочем месте).',
    'Нет записи/отчёта о выполнении.',
    'Требуется ремонт/замена.',
  ];

  function sectionHtml(s) {
    const collapsed = State.collapsed[s.title] ? 'collapsed' : '';
    const its = s.items || [];
    const sc = its.filter((i) => typeof i.score === 'number');
    const pct = sc.length ? (sc.reduce((x, i) => x + i.score, 0) / (sc.length * 3)) * 100 : null;
    return '<div class="section-block ' + collapsed + '" data-sec="' + esc(s.title) + '">' +
      '<div class="section-title"><span class="caret">▾</span><span>' + esc(s.title || 'Пункты контроля') + '</span>' +
      '<span class="cnt">' + its.length + ' пункт(ов)</span>' +
      (pct === null ? '' : '<span class="pct-badge chip ' + pctClass(pct) + '">' + pct.toFixed(0) + '%</span>') +
      '</div><div class="items">' + its.map((it) => itemHtml(it)).join('') + '</div></div>';
  }

  function itemHtml(it) {
    const isBad = it.score === 0;
    const isNa = it.score === 'NA';
    const cls = isBad ? 'is-bad' : isNa ? 'is-na' : '';
    return '<div class="item ' + cls + '" data-row="' + it.row + '" id="item-' + it.row + '">' +
      '<div class="item-head">' +
      '<div class="item-num">' + esc(it.num) + '</div>' +
      '<div class="item-text">' +
      '<textarea class="item-title" data-title="' + it.row + '" rows="1" ' +
      'placeholder="Точка, параметр контроля, требование">' + esc(it.text || '') + '</textarea>' +
      (it.doc ? '<span class="doc">📄 ' + esc(it.doc) + '</span>' : '') + '</div>' +
      '<div class="score">' +
      '<button data-score="3" class="' + (it.score === 3 ? 'on-ok' : '') + '" title="Соответствует (3 балла)">3</button>' +
      '<button data-score="0" class="' + (it.score === 0 ? 'on-bad' : '') + '" title="Не соответствует (0 баллов)">0</button>' +
      '</div></div>' +
      '<div class="item-extra">' +
      '<div class="lbl"><span>Комментарий / выявленное несоответствие</span>' +
      ((it.photos || []).length ? '<span class="muted">📷 ' + it.photos.length + '</span>' : '') + '</div>' +
      '<textarea class="textarea" data-comment="' + it.row + '" rows="1" placeholder="' +
      (isBad ? 'Опишите выявленное несоответствие…' : 'При необходимости добавьте уточнение') + '">' + esc(it.comment || '') + '</textarea>' +
      (isBad ? '<div class="quick">' + QUICK_COMMENTS.map((c) => '<button data-quick="' + esc(c) + '" data-row="' + it.row + '">' +
        esc(c.length > 42 ? c.slice(0, 40) + '…' : c) + '</button>').join('') + '</div>' : '') +
      '<div class="photo-strip" data-photos="' + it.row + '">' + photosHtml(it) + '</div>' +
      '</div></div>';
  }

  function photosHtml(it) {
    return (it.photos || []).map((ph, pi) => '<div class="photo-thumb">' +
      '<img src="' + ph + '" data-zoom="' + esc(ph) + '" alt="">' +
      '<button class="x" data-delphoto="' + it.row + '" data-pi="' + pi + '" title="Удалить фото">×</button></div>').join('') +
      '<button class="photo-add" data-addphoto="' + it.row + '" title="Добавить фото (можно несколько)">＋</button>';
  }

  /** Связать разделы и общий список (данные из старых версий могут быть «разорваны») */
  function relinkSections(a) {
    if (!a || !a.sections || !a.items) return a;
    const byRow = new Map(a.items.map((it) => [it.row, it]));
    for (const s of a.sections) {
      if (!s.items) { s.items = []; continue; }
      for (let i = 0; i < s.items.length; i++) {
        const live = byRow.get(s.items[i].row);
        if (live && live !== s.items[i]) s.items[i] = live;
      }
      // если пунктов в разделе нет вовсе — подберём по диапазону строк
      if (!s.items.length && a.items.length) {
        const next = a.sections.indexOf(s) + 1;
        const nextRow = next < a.sections.length ? a.sections[next].row : Number.MAX_SAFE_INTEGER;
        s.items = a.items.filter((it) => it.row > s.row && it.row < nextRow);
      }
    }
    return a;
  }

  function renderEditor(root, a) {
    relinkSections(a);
    const si = score(a);
    const p = si.count ? Math.round(si.percent * 10) / 10 : null;
    const counts = {
      ok: a.items.filter((i) => i.score === 3).length,
      bad: a.items.filter((i) => i.score === 0).length,
      na: a.items.filter((i) => i.score === 'NA').length,
      empty: a.items.filter((i) => i.score === null).length,
    };
    const lv = levelOf(p);

    root.innerHTML =
      '<div class="card"><div class="card-head">' +
      '<div><div class="code muted" style="font-size:11.5px;font-weight:700;letter-spacing:.04em">' + esc(a.code) + '</div>' +
      '<h2>' + esc(a.name) + '</h2></div>' +
      '<span class="muted" id="save-state" style="font-size:12px"></span>' +
      '</div><div class="card-body"><div class="grid2">' +
      '<div class="field"><label>Дата проведения аудита</label>' +
      '<input class="input" type="date" id="f-date" value="' + dateInputValue(a.auditDateSerial, a.date1904) + '"></div>' +
      '<div class="field"><label>Члены комиссии</label>' +
      '<input class="input" id="f-commission" value="' + esc(a.commission || '') + '" placeholder="Фамилии через запятую"></div>' +
      '<div class="field"><label>Представитель участка</label>' +
      '<input class="input" id="f-rep" value="' + esc(a.representative || '') + '"></div>' +
      '</div>' +
      // строка быстрого поиска пунктов
      '<div class="card search-row mt12"><div class="card-body" style="padding:10px 14px">' +
      '<div class="flex" style="gap:10px;align-items:center">' +
      '<span style="font-size:17px">🔎</span>' +
      '<input class="input" id="nav-search" placeholder="Быстрый поиск пункта: текст, № или требование…" autocomplete="off" style="flex:1">' +
      '<span class="muted" id="nav-search-count" style="font-size:12.5px;white-space:nowrap"></span>' +
      '<button class="btn sm ghost" id="nav-search-clear" title="Очистить">✕</button>' +
      '</div></div></div>' +
      '</div></div>' +

      '<div class="cmp mt16"><div>' +
      a.sections.map((s) => sectionHtml(s)).join('') +

      '<div class="card mt16"><div class="card-head"><h2>Комментарии к результатам проверки</h2>' +
      '<span class="sub">/ Возможности для улучшения</span></div>' +
      '<div class="card-body"><textarea class="textarea" id="f-general" rows="4" ' +
      'placeholder="Общие выводы, возможности для улучшения…">' + esc(a.generalComment || '') + '</textarea></div></div>' +

      ((a.actions && a.actions.length) ?
        '<div class="card"><div class="card-head"><h2>Мероприятия по результатам</h2>' +
        '<span class="sub">записываются на второй лист Excel</span></div>' +
        '<div class="card-body" style="padding:0"><div class="kpi-wrap"><table class="kpi">' +
        '<thead><tr><th style="width:44px">№</th><th class="left">Задача / проблема</th>' +
        '<th>Ответственный</th><th>Контрольная дата</th><th>Статус</th></tr></thead><tbody>' +
        a.actions.map((act, i) => '<tr>' +
          '<td>' + esc(act.num || i + 1) + '</td>' +
          '<td class="left"><input class="input" data-act-row="' + i + '" data-k="task" value="' + esc(act.task || '') + '" style="min-width:300px"></td>' +
          '<td><input class="input" data-act-row="' + i + '" data-k="owner" value="' + esc(act.owner || '') + '" style="width:140px"></td>' +
          '<td><input class="input" type="date" data-act-row="' + i + '" data-k="due" value="' + dateInputValue(act.dueSerial, a.date1904) + '" style="width:150px"></td>' +
          '<td><input class="input" data-act-row="' + i + '" data-k="status" value="' + esc(act.status || '') + '" style="width:120px" placeholder="Статус"></td>' +
          '</tr>').join('') + '</tbody></table></div></div></div>' : '') +

      ((a.importedPhotos && a.importedPhotos.length) ?
        '<div class="card"><div class="card-head"><h2>Фото из исходного файла</h2>' +
        '<span class="sub">' + a.importedPhotos.length + ' шт. — сохраняются в файле при экспорте</span></div>' +
        '<div class="card-body"><div class="photo-strip">' +
        a.importedPhotos.map((ph) => '<div class="photo-thumb" style="width:104px;height:104px">' +
          '<img src="' + ph.dataUrl + '" data-zoom="' + esc(ph.dataUrl) + '" alt=""></div>').join('') +
        '</div></div></div>' : '') +
      '</div>' +

      '<div class="cmp-side">' +
      '<div class="side-block">' +
      '<div class="muted" style="font-size:12px;font-weight:700;margin-bottom:4px">Итоговая оценка</div>' +
      '<div class="big-pct" style="color:' + levelColor(lv) + '">' +
      (p === null ? '—' : p) + '<small>%</small></div>' +
      '<div class="bar ' + pctClass(p) + ' mt8"><i style="width:' + (p || 0) + '%"></i></div>' +
      '<div class="muted mt8" style="font-size:12px" id="pts">' + si.sum + ' из ' + si.count * 3 + ' баллов</div>' +
      '<div class="mt12">' +
      '<div class="stat-row"><span>Соответствует</span><b class="stat-ok">' + counts.ok + '</b></div>' +
      '<div class="stat-row"><span>Не соответствует</span><b class="stat-bad">' + counts.bad + '</b></div>' +
      '<div class="stat-row"><span>Не заполнено</span><b class="stat-empty">' + counts.empty + '</b></div>' +
      '<div class="stat-row"><span>Всего пунктов</span><b>' + a.items.length + '</b></div>' +
      '</div></div>' +

      '<div class="side-block"><div class="flex"><b style="font-size:12.5px">Пункты</b>' +
      '<button class="btn sm ghost right" id="btn-nav-bad">только 0 и пустые</button></div>' +
      '<div class="nav-list" id="nav-list">' + a.items.map((it) => navItem(it)).join('') + '</div>' +
      '</div></div></div>';

    bindEditorEvents(a);
  }

  function navItem(it) {
    const cls = it.score === 3 ? 's-3' : it.score === 0 ? 's-0' : it.score === null ? 's-x' : 's-n';
    return '<div class="nav-item ' + cls + '" data-goto="' + it.row + '">' +
      '<span class="n">' + esc(it.num) + '</span><span class="pin"></span>' +
      '<span class="t" title="' + esc(it.text) + '">' + esc(XIO.shortTitle(it.text, 7)) + '</span></div>';
  }

  function itemOf(row) {
    const a = State.current;
    if (!a) return null;
    return a.items.find((i) => i.row === Number(row));
  }

  function setScore(item, v) {
    item.score = v === 'NA' ? 'NA' : v === 'null' ? null : Number(v);
    saveCurrent();
    const el = $('#item-' + item.row);
    if (!el) return;
    const holder = document.createElement('div');
    holder.innerHTML = itemHtml(item);
    el.replaceWith(holder.firstElementChild);
    rebindItem(item.row);
    updateSidePanel(State.current);
    refreshNav(item);
    refreshSectionBadge(item);
  }

  function rebindItem(row) {
    const el = $('#item-' + row);
    if (!el) return;
    enablePhotoDrop(el, row);
    $$('[data-score]', el).forEach((b) => {
      b.addEventListener('click', () => { const it = itemOf(row); if (it) setScore(it, b.dataset.score); });
    });
    $$('[data-comment]', el).forEach((t) => {
      t.addEventListener('input', () => { const it = itemOf(row); if (it) { it.comment = t.value; saveCurrent(); } autosize(t); });
      autosize(t);
    });
    $$('[data-quick]', el).forEach((b) => b.addEventListener('click', () => {
      const it = itemOf(row);
      if (!it) return;
      const t = $('[data-comment="' + row + '"]', el);
      it.comment = (t.value ? t.value.replace(/\s*$/, ' ') : '') + b.dataset.quick;
      t.value = it.comment; autosize(t); saveCurrent();
    }));
    $$('[data-addphoto]', el).forEach((b) => b.addEventListener('click', () => addPhotos(row)));
    $$('[data-delphoto]', el).forEach((b) => b.addEventListener('click', () => {
      const it = itemOf(row);
      if (!it) return;
      it.photos.splice(Number(b.dataset.pi), 1);
      saveCurrent();
      rerenderPhotos(row);
    }));
    $$('img[data-zoom]', el).forEach((im) => im.addEventListener('click', () => zoomImage(im.dataset.zoom)));
  }

  function bindEditorEvents(a) {
    // перетаскивание фото на любой пункт
    $$('.item[data-row]').forEach((el) => enablePhotoDrop(el, Number(el.dataset.row)));

    $('#f-date').addEventListener('change', (e) => {
      const d = XIO.parseDateStr(e.target.value);
      a.auditDateSerial = d ? XIO.dateToSerial(d, a.date1904) : null;
      saveCurrent();
    });
    $('#f-commission').addEventListener('input', (e) => { a.commission = e.target.value; saveCurrent(); });
    $('#f-rep').addEventListener('input', (e) => { a.representative = e.target.value; saveCurrent(); });
    const gen = $('#f-general');
    if (gen) gen.addEventListener('input', (e) => { a.generalComment = e.target.value; saveCurrent(); });

    $$('[data-score]').forEach((b) => {
      b.addEventListener('click', () => {
        const item = itemOf(b.closest('.item').dataset.row);
        if (!item) return;
        setScore(item, b.dataset.score);
      });
    });

    $$('[data-comment]').forEach((t) => {
      t.addEventListener('input', () => {
        const item = itemOf(t.dataset.comment);
        if (item) { item.comment = t.value; saveCurrent(); }
      });
      autosize(t);
      t.addEventListener('input', () => autosize(t));
    });

    $$('[data-quick]').forEach((b) => {
      b.addEventListener('click', () => {
        const item = itemOf(b.dataset.row);
        if (!item) return;
        const t = $('[data-comment="' + item.row + '"]');
        item.comment = (t.value ? t.value.replace(/\s*$/, ' ') : '') + b.dataset.quick;
        t.value = item.comment; autosize(t); saveCurrent();
      });
    });

    $$('[data-addphoto]').forEach((b) => b.addEventListener('click', () => addPhotos(Number(b.dataset.addphoto))));
    $$('[data-delphoto]').forEach((b) => b.addEventListener('click', () => {
      const item = itemOf(b.dataset.delphoto);
      item.photos.splice(Number(b.dataset.pi), 1);
      saveCurrent();
      rerenderPhotos(item.row);
    }));

    $$('img[data-zoom]').forEach((im) => im.addEventListener('click', () => zoomImage(im.dataset.zoom)));

    $('#nav-list').addEventListener('click', (e) => {
      const it = e.target.closest('[data-goto]');
      if (it) gotoItem(Number(it.dataset.goto));
    });
    $('#btn-nav-bad').addEventListener('click', () => {
      const next = a.items.find((i) => i.score === 0 || i.score === null);
      if (next) gotoItem(next.row); else toast('Нет пунктов с оценкой 0 или пустых', 'ok');
    });

    /* ===== быстрый поиск пунктов ===== */
    const searchBox = $('#nav-search');
    if (searchBox) {
      const applySearch = () => {
        const q = (searchBox.value || '').toLowerCase().trim();
        const items = $$('.item[data-row]');
        let shown = 0;
        items.forEach((el) => {
          const it = a.items.find((x) => x.row === Number(el.dataset.row));
          if (!it) return;
          const hay = ((it.text || '') + ' ' + (it.doc || '') + ' ' + (it.num || '') + ' ' + (it.comment || '')).toLowerCase();
          const hit = !q || hay.includes(q);
          el.style.display = hit ? '' : 'none';
          if (hit) shown++;
        });
        // пустые разделы прячем
        $$('.section-block').forEach((blk) => {
          const vis = Array.from(blk.querySelectorAll('.item[data-row]')).some((el) => el.style.display !== 'none');
          blk.style.display = (!q || vis) ? '' : 'none';
        });
        const cnt = $('#nav-search-count');
        if (cnt) cnt.textContent = q ? ('найдено: ' + shown) : '';
      };
      searchBox.addEventListener('input', applySearch);
      const clearBtn = $('#nav-search-clear');
      if (clearBtn) clearBtn.addEventListener('click', () => { searchBox.value = ''; applySearch(); searchBox.focus(); });
    }

    $$('.section-title').forEach((t) => t.addEventListener('click', () => {
      const blk = t.closest('.section-block');
      blk.classList.toggle('collapsed');
      State.collapsed[blk.dataset.sec] = blk.classList.contains('collapsed');
    }));

    $$('[data-act-row]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const act = a.actions[Number(inp.dataset.actRow)];
        if (!act) return;
        const k = inp.dataset.k;
        if (k === 'due') {
          const d = XIO.parseDateStr(inp.value);
          act.dueSerial = d ? XIO.dateToSerial(d, a.date1904) : null;
        } else act[k] = inp.value;
        saveCurrent();
      });
    });

    /* Текст пункта («Точки, параметры контроля и требования») — редактируемый */
    $$('[data-title]').forEach((ta) => {
      const auto = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
      auto();
      ta.addEventListener('input', () => {
        const it = a.items.find((x) => x.row === Number(ta.dataset.title));
        if (!it) return;
        it.text = ta.value;
        it.textEdited = true;      // помечаем: текст изменён → попадёт в Excel
        auto();
        saveCurrent();
      });
    });
  }

  function refreshSectionBadge(item) {
    const el = $('#item-' + item.row);
    if (!el) return;
    const blk = el.closest('.section-block');
    if (!blk) return;
    const a = State.current;
    const sec = (a.sections || []).find((s) => s.title === blk.dataset.sec);
    if (!sec) return;
    const sc = (sec.items || []).filter((i) => typeof i.score === 'number');
    const pct = sc.length ? (sc.reduce((x, i) => x + i.score, 0) / (sc.length * 3)) * 100 : null;
    const badge = $('.pct-badge', blk);
    if (badge) {
      badge.textContent = pct === null ? '—' : pct.toFixed(0) + '%';
      badge.className = 'pct-badge chip ' + pctClass(pct);
    }
  }

  function autosize(t) {
    t.style.height = 'auto';
    t.style.height = Math.min(220, Math.max(42, t.scrollHeight + 2)) + 'px';
  }

  function rerenderPhotos(row) {
    const item = itemOf(row);
    if (!item) return;
    const box = $('[data-photos="' + row + '"]');
    if (!box) return;
    box.innerHTML = photosHtml(item);
    $$('[data-addphoto]', box).forEach((b) => b.addEventListener('click', () => addPhotos(row)));
    $$('[data-delphoto]', box).forEach((b) => b.addEventListener('click', () => {
      item.photos.splice(Number(b.dataset.pi), 1);
      saveCurrent();
      rerenderPhotos(row);
    }));
    $$('img[data-zoom]', box).forEach((im) => im.addEventListener('click', () => zoomImage(im.dataset.zoom)));
    const lbl = $('.item-extra .lbl .muted', $('#item-' + row));
    if (lbl) lbl.textContent = (item.photos || []).length ? '📷 ' + item.photos.length : '';
  }

  /** Добавить переданные файлы-изображения в пункт */
  async function addFilesToItem(row, files) {
    const item = itemOf(row);
    if (!item) return;
    const imgs = Array.from(files || []).filter((f) => f && /^image\//.test(f.type || ''));
    if (!imgs.length) { toast('Перетащите файлы изображений', 'err'); return; }
    try {
      for (const f of imgs) {
        const dataUrl = await compressImage(f, 1500, 0.8);
        item.photos = item.photos || [];
        item.photos.push(dataUrl);
      }
      rerenderPhotos(row);
      saveCurrent();
      toast(imgs.length + ' фото добавлено', 'ok');
    } catch (e) {
      toast('Не удалось обработать фото: ' + e.message, 'err');
    }
  }

  /** Включить перетаскивание фото на элемент (пункт или зона) */
  function enablePhotoDrop(el, row) {
    if (!el) return;
    let depth = 0;
    const over = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    };
    el.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      over(e);
      depth++;
      el.classList.add('drop-target');
    });
    el.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      over(e);
    });
    el.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) el.classList.remove('drop-target');
    });
    el.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      depth = 0;
      el.classList.remove('drop-target');
      await addFilesToItem(row, e.dataTransfer.files);
    });
  }

  function hasFiles(e) {
    try {
      const dt = e.dataTransfer;
      if (!dt) return false;
      if (dt.types) {
        for (let i = 0; i < dt.types.length; i++) {
          if (String(dt.types[i]).indexOf('Files') >= 0) return true;
        }
        return false;
      }
      return !!(dt.files && dt.files.length);
    } catch (err) { return false; }
  }

  /** Это смартфон/планшет (узкий экран или сенсорный ввод)? */
  function isTouchDevice() {
    try {
      if (navigator.maxTouchPoints && navigator.maxTouchPoints > 0 && window.innerWidth <= 900) return true;
      if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  /** Открыть системный выбор файлов: с камерой или без */
  function pickImageFiles(row, useCamera) {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    if (useCamera) inp.capture = 'environment';   // сразу открыть камеру
    else inp.multiple = true;
    inp.addEventListener('change', async () => {
      const files = Array.from(inp.files);
      if (!files.length) return;
      await addFilesToItem(row, files);
    });
    inp.click();
  }

  /**
   * Кнопка «＋» у пункта.
   * На телефоне спрашиваем: сфотографировать или выбрать из галереи.
   * На компьютере — сразу выбор файлов (там камеры обычно нет).
   */
  async function addPhotos(row) {
    const item = itemOf(row);
    if (!item) return;

    if (isTouchDevice()) {
      const m = modal(
        '<div class="modal-head"><h3>Добавить фото</h3>' +
        '<button class="btn ghost sm" data-close>✕</button></div>' +
        '<div class="modal-body">' +
        '<div class="photo-pick">' +
        '<button class="pick-btn primary" data-pick="camera">' +
        '<span class="pick-ico">📷</span><b>Сделать фото</b>' +
        '<span class="muted">открыть камеру</span></button>' +
        '<button class="pick-btn" data-pick="gallery">' +
        '<span class="pick-ico">🖼</span><b>Загрузить с диска</b>' +
        '<span class="muted">выбрать файлы</span></button>' +
        '</div>' +
        '<div class="muted mt12" style="font-size:12.5px">' +
        'Можно перетащить файлы на пункт или выбрать сразу несколько.</div>' +
        '</div>', { });
      m.el.addEventListener('click', (e) => {
        const b = e.target.closest('[data-pick]');
        if (!b) return;
        m.close();
        pickImageFiles(row, b.dataset.pick === 'camera');
      });
      return;
    }

    pickImageFiles(row, false);
  }

  function zoomImage(src) {
    const m = modal('<div class="modal-head"><h3>Фотография</h3><button class="btn ghost sm" data-close>✕</button></div>' +
      '<div class="modal-body center"><img src="' + src + '" style="max-width:100%;max-height:76vh;border-radius:8px" alt=""></div>', { wide: true });
    m.el.addEventListener('click', (ev) => { if (ev.target === m.el) m.close(); });
  }

  function gotoItem(row) {
    const el = $('#item-' + row);
    if (!el) return;
    const blk = el.closest('.section-block');
    if (blk && blk.classList.contains('collapsed')) {
      blk.classList.remove('collapsed');
      State.collapsed[blk.dataset.sec] = false;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('focus');
    setTimeout(() => el.classList.remove('focus'), 1400);
    const ta = $('[data-comment]', el);
    if (ta) setTimeout(() => ta.focus({ preventScroll: true }), 400);
  }

  function refreshNav(item) {
    const el = $('[data-goto="' + item.row + '"]');
    if (!el) return;
    el.className = 'nav-item ' + (item.score === 3 ? 's-3' : item.score === 0 ? 's-0' : item.score === null ? 's-x' : 's-n');
  }

  function updateSidePanel(a) {
    const si = score(a);
    const p = si.count ? Math.round(si.percent * 10) / 10 : null;
    const lv = levelOf(p);
    const blk = $('.cmp-side .side-block');
    if (!blk) return;
    const big = $('.big-pct', blk);
    big.innerHTML = (p === null ? '—' : p) + '<small>%</small>';
    big.style.color = levelColor(lv);
    const bar = $('.bar', blk);
    bar.className = 'bar mt8 ' + pctClass(p);
    $('i', bar).style.width = (p || 0) + '%';
    const pts = $('#pts', blk);
    if (pts) pts.textContent = si.sum + ' из ' + si.count * 3 + ' баллов';
    const vals = [
      a.items.filter((i) => i.score === 3).length,
      a.items.filter((i) => i.score === 0).length,
      a.items.filter((i) => i.score === 'NA').length,
      a.items.filter((i) => i.score === null).length,
      a.items.length,
    ];
    $$('.stat-row b', blk).forEach((r, i) => { if (vals[i] !== undefined) r.textContent = vals[i]; });
  }

  /* =============================================================
   * 10. Новый аудит
   * =========================================================== */
  function renderNew(root) {
    // Уникальные чек-листы: один код = одна строка (берём самый свежий аудит).
    // Раньше в списке были все аудиты подряд, и одинаковые коды повторялись.
    const byCode = new Map();
    for (const a of State.audits) {
      const key = String(a.code || a.name || '').trim() || a.id;
      const prev = byCode.get(key);
      if (!prev) { byCode.set(key, a); continue; }
      const tNew = Date.parse(a.updatedAt || 0) || 0;
      const tPrev = Date.parse(prev.updatedAt || 0) || 0;
      if (tNew > tPrev) byCode.set(key, a);
    }
    const uniq = Array.from(byCode.values()).sort((x, y) => {
      const dx = XIO.serialToDate(x.auditDateSerial, x.date1904);
      const dy = XIO.serialToDate(y.auditDateSerial, y.date1904);
      const tx = dx ? dx.getTime() : 0;
      const ty = dy ? dy.getTime() : 0;
      return ty - tx;   // свежие сверху
    });

    root.innerHTML =
      '<div class="card"><div class="card-head"><h2>Новый аудит</h2>' +
      '<span class="sub">загрузите чек-лист или создайте новый на основе шаблона</span></div>' +
      '<div class="card-body">' +
      '<div class="drop" id="drop-new"><div class="big">📋</div>' +
      '<div><b>Перетащите файл чек-листа</b> (.xlsx) или нажмите, чтобы выбрать</div>' +
      '<div class="mt8 muted">Файл станет и рабочим документом, и шаблоном формата для экспорта.</div></div>' +
      '</div></div>' +

      (uniq.length ?
        '<div class="card"><div class="card-head"><h2>Выберите чек-лист</h2>' +
        '<span class="sub">' + uniq.length + ' шаблон(ов) — новый аудит с оценками «3»</span>' +
        '<div class="right"><input class="search" id="new-q" placeholder="Поиск по участку, коду…" value=""></div></div>' +
        '<div class="card-body" style="padding:0"><div class="kpi-wrap"><table class="kpi" id="new-table">' +
        '<thead><tr><th>Код</th><th class="left">Участок / наименование</th>' +
        '<th>Последний аудит</th><th></th></tr></thead><tbody>' +
        uniq.map((a) => {
          return '<tr data-copy="' + esc(a.id) + '" style="cursor:pointer" ' +
            'data-search="' + esc((a.code + ' ' + a.name).toLowerCase()) + '">' +
            '<td><b>' + esc(a.code) + '</b></td>' +
            '<td class="left">' + esc(a.name) + '</td>' +
            '<td>' + esc(fmtDate(a.auditDateSerial, a.date1904) || '—') + '</td>' +
            '<td><button class="btn sm primary" data-copy-btn="' + esc(a.id) + '" ' +
            'title="Создать новый аудит по этому чек-листу">＋ Новый</button></td></tr>';
        }).join('') +
        '</tbody></table></div>' +
        '<div class="muted" style="padding:10px 14px;font-size:12.5px">' +
        'Новый аудит создаётся копией: все пункты отмечены «3», комментарии и фото очищаются, ' +
        'дата ставится текущая.</div>' +
        '</div></div>' : '');

    const d = $('#drop-new');
    d.addEventListener('click', pickFiles);
    d.addEventListener('dragover', (e) => { e.preventDefault(); d.classList.add('over'); });
    d.addEventListener('dragleave', () => d.classList.remove('over'));
    d.addEventListener('drop', async (e) => {
      e.preventDefault(); d.classList.remove('over');
      for (const f of e.dataTransfer.files) await handleImportedFile(f);
    });

    // клик по строке — создать новый аудит
    $$('#new-table tr[data-copy]').forEach((tr) => tr.addEventListener('click', (e) => {
      if (e.target.closest('[data-copy-btn]')) return;
      copyAudit(tr.dataset.copy);
    }));
    $$('[data-copy-btn]').forEach((b) => b.addEventListener('click', (e) => {
      e.stopPropagation();
      copyAudit(b.dataset.copyBtn);
    }));

    // поиск по таблице
    const q = $('#new-q');
    if (q) q.addEventListener('input', () => {
      const s = q.value.toLowerCase().trim();
      $$('#new-table tbody tr').forEach((tr) => {
        tr.style.display = !s || (tr.dataset.search || '').includes(s) ? '' : 'none';
      });
    });
  }

  /* =============================================================
   * 11. Архив
   * =========================================================== */
  function renderArchive(root) {
    const f = State.archiveFilter;
    const years = Array.from(new Set(State.audits.map((a) => {
      const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
      return d ? d.getFullYear() : null;
    }).filter(Boolean))).sort((a, b) => b - a);
    const curYear = years.length ? years[0] : new Date().getFullYear();

    root.innerHTML =
      '<div class="card"><div class="card-head"><h2>Архив аудитов</h2>' +
      '<span class="sub">отбор по дате проведения и периоду</span>' +
      '<div class="right"><span class="chip brand">' + State.audits.length + ' аудитов</span></div></div>' +
      '<div class="card-body"><div class="period-bar">' +
      '<div class="field" style="min-width:220px"><label>Поиск</label>' +
      '<input class="search" id="arc-q" placeholder="участок, комиссия…" value="' + esc(f.q) + '"></div>' +
      '<div class="field"><label>Тип отбора</label><div class="seg" id="arc-mode">' +
      '<button data-m="all" class="' + (f.mode === 'all' ? 'on' : '') + '">Все</button>' +
      '<button data-m="period" class="' + (f.mode === 'period' ? 'on' : '') + '">Период</button>' +
      '<button data-m="range" class="' + (f.mode === 'range' ? 'on' : '') + '">Даты</button>' +
      '</div></div>' +
      (f.mode === 'period' ? (
        '<div class="field"><label>Год</label><select class="select" id="arc-year">' +
        (years.length ? years : [curYear]).map((y) => '<option ' + (String(f.year) === String(y) ? 'selected' : '') + '>' + y + '</option>').join('') +
        '</select></div>' +
        '<div class="field"><label>Квартал</label><select class="select" id="arc-quarter">' +
        '<option value="">все</option>' +
        [1, 2, 3, 4].map((q) => '<option value="' + q + '"' + (String(f.quarter) === String(q) ? ' selected' : '') + '>' + q + '</option>').join('') +
        '</select></div>' +
        '<div class="field"><label>Месяц</label><select class="select" id="arc-month">' +
        '<option value="">все</option>' +
        DG.MONTHS.map((m, i) => '<option value="' + i + '"' + (String(f.month) === String(i) ? ' selected' : '') + '>' + m + '</option>').join('') +
        '</select></div>'
      ) : '') +
      (f.mode === 'range' ? (
        '<div class="field"><label>С даты</label><input class="input" type="date" id="arc-from" value="' + esc(f.from) + '"></div>' +
        '<div class="field"><label>По дату</label><input class="input" type="date" id="arc-to" value="' + esc(f.to) + '"></div>'
      ) : '') +
      '<button class="btn" id="arc-reset">Сбросить</button>' +
      '</div><div class="legend mt12"><span>Найдено: <b id="arc-count">0</b></span>' +
      '<span>Средняя оценка: <b id="arc-avg">—</b></span></div></div></div>' +
      '<div id="arc-results" class="mt12"></div>';

    $('#arc-q').addEventListener('input', (e) => { f.q = e.target.value; renderArchiveResults(); });
    $$('#arc-mode button').forEach((b) => b.addEventListener('click', () => { f.mode = b.dataset.m; renderArchive(root); }));
    const bind = (id, key) => {
      const el = $('#' + id);
      if (el) el.addEventListener('change', (e) => { f[key] = e.target.value; renderArchiveResults(); });
    };
    bind('arc-year', 'year');
    bind('arc-quarter', 'quarter');
    bind('arc-month', 'month');
    bind('arc-from', 'from');
    bind('arc-to', 'to');
    $('#arc-reset').addEventListener('click', () => {
      State.archiveFilter = { q: '', mode: 'all', year: '', month: '', quarter: '', from: '', to: '' };
      renderArchive(root);
    });
    renderArchiveResults();
  }

  function archiveMatches(a, f) {
    const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
    if (f.mode === 'period') {
      if (!d) return false;
      if (f.year && String(d.getFullYear()) !== String(f.year)) return false;
      if (f.quarter && (Math.floor(d.getMonth() / 3) + 1) !== Number(f.quarter)) return false;
      if (f.month !== '' && f.month !== null && f.month !== undefined && d.getMonth() !== Number(f.month)) return false;
    }
    if (f.mode === 'range') {
      if (!d) return false;
      const t = d.getTime();
      const from = XIO.parseDateStr(f.from);
      const to = XIO.parseDateStr(f.to);
      if (from && t < from.getTime()) return false;
      if (to && t > to.getTime() + 86399999) return false;
    }
    const q = (f.q || '').toLowerCase().trim();
    if (q) {
      const hay = (a.code + ' ' + a.name + ' ' + (a.commission || '') + ' ' + (a.representative || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function renderArchiveResults() {
    const f = State.archiveFilter;
    const list = State.audits.filter((a) => archiveMatches(a, f));
    const avg = list.length ? list.reduce((n, a) => n + (score(a).percent || 0), 0) / list.length : null;
    const c = $('#arc-count');
    if (c) c.textContent = list.length;
    const av = $('#arc-avg');
    if (av) av.textContent = avg === null ? '—' : avg.toFixed(1) + '%';

    const box = $('#arc-results');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = '<div class="card"><div class="card-body"><div class="empty-hint">За выбранный период аудитов не найдено</div></div></div>';
      return;
    }
    box.innerHTML = '<div class="card"><div class="card-body" style="padding:0"><div class="kpi-wrap"><table class="kpi">' +
      '<thead><tr><th class="left">Участок</th><th>Код</th><th>Дата аудита</th><th>Оценка</th>' +
      '<th>Несоотв.</th><th class="left">Комиссия</th><th></th></tr></thead><tbody>' +
      list.map((a) => {
        const si = score(a);
        const bad = (a.items || []).filter((i) => i.score === 0).length;
        return '<tr data-open="' + esc(a.id) + '" style="cursor:pointer">' +
          '<td class="left">' + esc(a.name) + '</td>' +
          '<td>' + esc(a.code) + '</td>' +
          '<td>' + esc(fmtDate(a.auditDateSerial, a.date1904)) + '</td>' +
          '<td class="num"><span class="chip ' + pctClass(si.percent) + '">' + (si.count ? si.percent.toFixed(1) + '%' : '—') + '</span></td>' +
          '<td class="num">' + (bad ? '<b style="color:var(--bad)">' + bad + '</b>' : '0') + '</td>' +
          '<td class="left">' + esc(a.commission || '') + '</td>' +
          '<td><button class="btn sm ghost" data-act="export" data-id="' + esc(a.id) + '" title="Excel">⬇</button>' +
          '<button class="btn sm ghost" data-act="digest" data-id="' + esc(a.id) + '" title="Сводка">📄</button>' +
          '<button class="btn sm ghost danger" data-act="delete" data-id="' + esc(a.id) + '" title="Удалить">🗑</button></td></tr>';
      }).join('') + '</tbody></table></div></div></div>';

    $$('[data-open]', box).forEach((tr) => tr.addEventListener('click', (e) => {
      if (e.target.closest('[data-act]')) return;
      openAudit(tr.dataset.open);
    }));
    $$('[data-act]', box).forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (b.dataset.act === 'export') await exportAudit(b.dataset.id);
      if (b.dataset.act === 'digest') {
        const a = State.audits.find((x) => x.id === b.dataset.id);
        if (a) openAuditDigest(a);
      }
      if (b.dataset.act === 'delete') {
        if (await confirmDialog('Удалить чек-лист?', 'Данные и фото будут удалены безвозвратно.', 'Удалить')) {
          await Store.del('audits', b.dataset.id);
          await refreshData();
          renderArchive($('#root'));
        }
      }
    }));
  }

  /* =============================================================
   * 12. Сводки и дайджест
   * =========================================================== */
  function renderDigest(root) {
    const sel = State.digestSel;
    const years = Array.from(new Set(State.audits.map((a) => {
      const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
      return d ? d.getFullYear() : null;
    }).filter(Boolean))).sort((a, b) => b - a);
    const curYear = years.length ? years[0] : new Date().getFullYear();
    if (!sel.year) sel.year = String(curYear);
    if (!sel.auditId && State.audits.length) sel.auditId = State.audits[0].id;
    if (sel.month === '') sel.month = String(new Date().getMonth());
    if (!sel.quarter) sel.quarter = '1';

    const auditOptions = State.audits.map((a) => '<option value="' + esc(a.id) + '"' +
      (sel.auditId === a.id ? ' selected' : '') + '>' + esc(a.code + ' — ' + a.name + ' (' + fmtDate(a.auditDateSerial, a.date1904) + ')') + '</option>').join('');

    root.innerHTML =
      '<div class="card"><div class="card-head"><h2>Сводки и дайджест</h2>' +
      '<span class="sub">по аудиту, месяцу, кварталу или году — с выгрузкой в PDF</span></div>' +
      '<div class="card-body"><div class="period-bar">' +
      '<div class="field" style="min-width:190px"><label>Тип сводки</label><select class="select" id="dg-kind">' +
      '<option value="audit"' + (sel.kind === 'audit' ? ' selected' : '') + '>По одному аудиту</option>' +
      '<option value="month"' + (sel.kind === 'month' ? ' selected' : '') + '>По месяцу</option>' +
      '<option value="quarter"' + (sel.kind === 'quarter' ? ' selected' : '') + '>По кварталу</option>' +
      '<option value="year"' + (sel.kind === 'year' ? ' selected' : '') + '>За год</option>' +
      '</select></div>' +
      (sel.kind === 'audit' ?
        '<div class="field" style="min-width:320px"><label>Аудит</label><select class="select" id="dg-audit">' +
        (auditOptions || '<option>нет аудитов</option>') + '</select></div>' : '') +
      (sel.kind !== 'audit' ?
        '<div class="field"><label>Год</label><select class="select" id="dg-year">' +
        (years.length ? years : [curYear]).map((y) => '<option' + (String(sel.year) === String(y) ? ' selected' : '') + '>' + y + '</option>').join('') +
        '</select></div>' : '') +
      (sel.kind === 'month' ?
        '<div class="field"><label>Месяц</label><select class="select" id="dg-month">' +
        DG.MONTHS.map((m, i) => '<option value="' + i + '"' + (String(sel.month) === String(i) ? ' selected' : '') + '>' + m + '</option>').join('') +
        '</select></div>' : '') +
      (sel.kind === 'quarter' ?
        '<div class="field"><label>Квартал</label><select class="select" id="dg-quarter">' +
        [1, 2, 3, 4].map((q) => '<option value="' + q + '"' + (String(sel.quarter) === String(q) ? ' selected' : '') + '>' + q + '</option>').join('') +
        '</select></div>' : '') +
      '<button class="btn primary" id="dg-open">📄 Открыть дайджест / PDF</button>' +
      '</div><div class="legend mt12"><span>В диалоге печати выберите «Сохранить как PDF».</span></div>' +
      '</div></div><div id="dg-preview" class="mt12"></div>';

    $('#dg-kind').addEventListener('change', (e) => { sel.kind = e.target.value; renderDigest(root); });
    const bind = (id, key) => { const el = $('#' + id); if (el) el.addEventListener('change', (e) => { sel[key] = e.target.value; renderDigestPreview(); }); };
    bind('dg-audit', 'auditId');
    bind('dg-year', 'year');
    bind('dg-month', 'month');
    bind('dg-quarter', 'quarter');
    $('#dg-open').addEventListener('click', openDigest);
    renderDigestPreview();
  }

  function currentDigest() {
    const sel = State.digestSel;
    if (sel.kind === 'audit') {
      const a = State.audits.find((x) => x.id === sel.auditId);
      if (!a) return null;
      return { type: 'audit', digest: DG.auditDigest(a), title: 'Сводка: ' + a.name };
    }
    const p = { year: Number(sel.year) };
    if (sel.kind === 'month') p.month = Number(sel.month);
    if (sel.kind === 'quarter') p.quarter = Number(sel.quarter);
    return { type: 'period', digest: DG.periodDigest(State.audits, p), title: 'Сводка: ' + DG.label(p) };
  }

  function renderDigestPreview() {
    const box = $('#dg-preview');
    if (!box) return;
    const cur = currentDigest();
    if (!cur) {
      box.innerHTML = '<div class="card"><div class="card-body"><div class="empty-hint">Нет данных для сводки</div></div></div>';
      return;
    }
    if (cur.type === 'audit') {
      const d = cur.digest;
      const a = d.audit;
      box.innerHTML = '<div class="card"><div class="card-head"><h2>' + esc(a.name) + '</h2>' +
        '<span class="sub">' + esc(a.code) + ' · ' + esc(fmtDate(a.auditDateSerial, a.date1904)) + '</span>' +
        '<div class="right"><button class="btn sm" id="dg-open2">📄 PDF</button></div></div>' +
        '<div class="card-body"><div class="stat-grid" style="margin-bottom:14px">' +
        statCard('Итоговая оценка', (d.score.count ? d.score.percent.toFixed(1) : '—') + (d.score.count ? '<small>%</small>' : ''), '', levelColor(d.level)) +
        statCard('Соответствует', d.counts.ok, '') +
        statCard('Не соответствует', d.counts.bad, '', 'var(--bad)') +
        statCard('Не заполнено', d.counts.empty, '', 'var(--warn)') +
        '</div>' +
        (d.nonconformities.length ?
          '<h3 style="font-size:14px;margin:8px 0">Несоответствия (' + d.nonconformities.length + ')</h3>' +
          d.nonconformities.slice(0, 12).map((nc, i) => '<div style="border-left:3px solid var(--bad);padding:8px 0 8px 12px;margin:8px 0">' +
            '<b>' + (i + 1) + '. Пункт ' + esc(nc.num) + '.</b> ' + esc(XIO.shortTitle(nc.text, 22)) +
            (nc.comment ? '<div class="muted" style="font-size:12.5px">' + esc(nc.comment) + '</div>' : '') +
            (nc.photos.length ? '<div class="photo-strip">' + nc.photos.map((p) =>
              '<div class="photo-thumb" style="width:60px;height:60px"><img src="' + p + '" data-zoom="' + esc(p) + '" alt=""></div>').join('') + '</div>' : '') +
            '</div>').join('') : '<p class="chip ok">Несоответствий не выявлено</p>') +
        '</div></div>';
      const b2 = $('#dg-open2');
      if (b2) b2.addEventListener('click', openDigest);
      $$('img[data-zoom]', box).forEach((im) => im.addEventListener('click', () => zoomImage(im.dataset.zoom)));
      return;
    }
    const d = cur.digest;
    box.innerHTML = '<div class="card"><div class="card-head"><h2>' + esc(d.periodLabel) + '</h2>' +
      '<span class="sub">участков: ' + d.areas.length + ' · аудитов: ' + d.total + '</span>' +
      '<div class="right"><button class="btn sm" id="dg-open3">📄 PDF</button></div></div>' +
      '<div class="card-body"><div class="stat-grid" style="margin-bottom:14px">' +
      statCard('Средняя оценка', d.avg === null ? '—' : d.avg.toFixed(1) + '<small>%</small>', '', levelColor(d.avgLevel)) +
      statCard('Проведено аудитов', d.total, '') +
      statCard('Ниже 85 %', d.belowThreshold.length, '', 'var(--bad)') +
      statCard('Несоответствий', d.nonconformities.length, '') +
      '</div>' +
      (d.areas.length ? '<div class="kpi-wrap"><table class="kpi"><thead><tr><th class="left">Участок</th>' +
        '<th>Оценка</th><th>Несоотв.</th><th>Дата</th></tr></thead><tbody>' +
        d.areas.map((a) => '<tr><td class="left">' + esc(a.name) + '</td>' +
          '<td class="num"><span class="chip ' + a.level + '">' + (a.percent === null ? '—' : a.percent.toFixed(1) + '%') + '</span></td>' +
          '<td class="num">' + a.bad + '</td><td>' + (a.date ? XIO.fmtDate(a.date) : '') + '</td></tr>').join('') +
        '</tbody></table></div>' : '<p class="empty-hint">За период аудитов не найдено</p>') +
      '</div></div>';
    const b3 = $('#dg-open3');
    if (b3) b3.addEventListener('click', openDigest);
  }

  function openDigest() {
    const cur = currentDigest();
    if (!cur) { toast('Нет данных для сводки', 'err'); return; }
    const html = cur.type === 'audit'
      ? DG.auditHtml(cur.digest, { logo: LOGO })
      : DG.periodHtml(cur.digest, { logo: LOGO, includePhotos: true });
    const r = DG.open(cur.title, html, { logo: LOGO });
    if (r.blocked) toast('Браузер заблокировал новое окно. Разрешите всплывающие окна для этой страницы.', 'err');
  }

  function openAuditDigest(a) {
    const r = DG.open('Сводка: ' + a.name, DG.auditHtml(DG.auditDigest(a), { logo: LOGO }));
    if (r.blocked) toast('Разрешите всплывающие окна, чтобы открыть дайджест', 'err');
  }

  /* =============================================================
   * 13. Итоговая таблица
   * =========================================================== */
  function openSummaryImport(fileName, buf, parts) {
    let parsed;
    try {
      parsed = SM.parse(parts, { fileName });
    } catch (e) {
      toast('Не удалось разобрать итоговую таблицу: ' + e.message, 'err');
      return;
    }
    const m = modal('<div class="modal-head"><h3>Импорт итоговой таблицы</h3><button class="btn ghost sm" data-close>✕</button></div>' +
      '<div class="modal-body"><p>Файл <b>' + esc(fileName) + '</b> распознан как итоговая таблица ПУ-СК-ТБ-092.</p>' +
      '<div class="info-box">Участков: <b>' + parsed.areas.length + '</b>, месяцев: <b>' + parsed.meta.monthCols.length + '</b>.<br>' +
      'Он станет шаблоном формата: при выгрузке сохранятся оформление, формулы и диаграмма.</div></div>' +
      '<div class="modal-foot"><button class="btn" data-close>Отмена</button>' +
      '<button class="btn primary" id="sm-ok">Использовать как шаблон</button></div>');
    $('#sm-ok', m.el).addEventListener('click', async () => {
      await Store.put('templates', {
        id: 'tpl-summary', code: 'ПУ-СК-ТБ-092', name: 'Итоговая таблица результатов',
        bytes: new Uint8Array(buf), fileName, importedAt: new Date().toISOString(),
        summary: { monthNames: parsed.meta.monthNames, areas: parsed.areas.map((x) => ({ label: x.label })) },
      });
      m.close();
      await refreshData();
      toast('Итоговая таблица подключена как шаблон', 'ok');
      setView('summary');
    });
  }

  async function renderSummary(root) {
    const tpl = await Store.get('templates', 'tpl-summary');
    if (!tpl) {
      root.innerHTML = '<div class="card"><div class="card-head"><h2>Итоговая таблица результатов</h2>' +
        '<span class="sub">ПУ-СК-ТБ-092</span></div><div class="card-body">' +
        '<div class="drop" id="drop-sum"><div class="big">📊</div>' +
        '<div><b>Импортируйте файл «Итоговая таблица» (.xlsx)</b></div>' +
        '<div class="mt8">Он станет шаблоном формата — оформление, формулы и диаграмма сохранятся при выгрузке.</div></div>' +
        '<div class="info-box mt16">Заполняется автоматически из сохранённых чек-листов: оценка участка ' +
        'попадает в тот месяц, на который приходится дата аудита.</div></div></div>';
      const d = $('#drop-sum');
      if (d) d.addEventListener('click', pickFiles);
      return;
    }

    const info = tpl.summary || {};
    const monthNames = info.monthNames || DG.MONTHS_SHORT;
    const templateAreas = info.areas || [];
    const st = (await Store.get('kv', 'summary')) || { value: {} };
    const manual = (st.value && st.value.manual) || {};

    const groups = {};
    for (const a of State.audits) {
      const key = (a.name || a.code || '—').trim();
      const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
      if (!groups[key] || (d && groups[key].d && d > groups[key].d)) groups[key] = { d, audit: a };
    }
    const rows = Object.keys(groups).sort().map((k) => {
      const a = groups[k].audit;
      const d = XIO.serialToDate(a.auditDateSerial, a.date1904);
      const months = {};
      if (d) months[d.getMonth()] = Math.round(score(a).percent * 10) / 10;
      return { key: k, label: k, months, audit: a };
    });
    for (const r of rows) {
      const mm = manual[r.key];
      if (mm) for (const key in mm) if (Object.prototype.hasOwnProperty.call(mm, key)) r.months[key] = mm[key];
    }
    for (const ta of templateAreas) {
      if (!rows.some((r) => sameName(r.label, ta.label))) rows.push({ key: 'tpl:' + ta.label, label: ta.label, months: {}, audit: null });
    }

    const perMonth = [];
    for (let i = 0; i < 12; i++) {
      const vals = rows.map((r) => r.months[i]).filter((v) => typeof v === 'number');
      perMonth.push(vals.length ? vals.reduce((x, y) => x + y, 0) / vals.length : null);
    }

    root.innerHTML = '<div class="card"><div class="card-head"><h2>Итоговая таблица результатов</h2>' +
      '<span class="sub">' + esc(tpl.fileName || '') + '</span>' +
      '<div class="right flex"><span class="chip brand">' + State.audits.length + ' аудит(ов)</span>' +
      '<button class="btn primary" id="btn-sm-export">⬇ Экспорт в Excel</button></div></div>' +
      '<div class="card-body">' +
      (rows.length ? kpiTableHtml(rows, monthNames, perMonth) +
        '<div class="legend"><span><i style="background:var(--bad-bg)"></i>ниже 85 %</span>' +
        '<span><i style="background:var(--warn-bg)"></i>85–92 %</span>' +
        '<span><i style="background:var(--ok-bg)"></i>выше 92 %</span>' +
        '<span>Значения можно править вручную — они попадут в Excel.</span></div>'
        : '<div class="empty-hint">Пока нет чек-листов. Импортируйте их в разделе «Чек-листы».</div>') +
      '</div></div>';

    $$('input.cell').forEach((inp) => {
      inp.addEventListener('change', async () => {
        const key = inp.closest('tr').dataset.key;
        const mi = Number(inp.dataset.m);
        const cur = (await Store.get('kv', 'summary')) || { value: {} };
        const v = cur.value || {};
        v.manual = v.manual || {};
        v.manual[key] = v.manual[key] || {};
        const val = inp.value.trim();
        if (val === '') delete v.manual[key][mi];
        else v.manual[key][mi] = Number(val.replace(',', '.'));
        await Store.put('kv', { k: 'summary', value: v });
        renderSummary(root);
      });
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
    });

    const btn = $('#btn-sm-export');
    if (btn) btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const ordered = orderAreas(rows, templateAreas);
        const data = {
          areas: ordered.map((r) => ({ key: r.key, label: r.label, months: r.months })),
          auditDates: monthNames.map(() => null),
        };
        const b = tpl.bytes;
        const out = await SM.exportSummary(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength), data);
        saveBlob(new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
          'Итоговая таблица результатов расширенного аудита ' + new Date().getFullYear() + '.xlsx');
        toast('Итоговая таблица выгружена', 'ok');
      } catch (e) {
        console.error(e);
        toast('Ошибка выгрузки: ' + e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  }

  function kpiTableHtml(rows, monthNames, perMonth) {
    const head = '<tr><th class="left">Участок</th>' +
      monthNames.map((m) => '<th>' + esc(m) + '</th>').join('') +
      '<th class="avg">Ср. год</th><th class="avg">1 кв.</th><th class="avg">2 кв.</th></tr>';
    const body = rows.map((r) => {
      const avg = yearAvg(r);
      const q1 = qAvg(r, [0, 1, 2]);
      const q2 = qAvg(r, [3, 4, 5]);
      const cells = monthNames.map((m, i) => {
        const v = r.months[i];
        const cls = typeof v === 'number' ? (v < 85 ? 'low' : v < 92 ? 'mid' : 'hi') : 'empty-cell';
        return '<td class="' + cls + '"><input class="cell" data-m="' + i + '" value="' + (v === undefined ? '' : v) + '"></td>';
      }).join('');
      return '<tr data-key="' + esc(r.key) + '"><td class="left">' + esc(r.label) + '</td>' + cells +
        '<td class="avg">' + (avg === null ? '—' : avg.toFixed(1)) + '</td>' +
        '<td class="avg">' + (q1 === null ? '—' : q1.toFixed(1)) + '</td>' +
        '<td class="avg">' + (q2 === null ? '—' : q2.toFixed(1)) + '</td></tr>';
    }).join('');
    const foot = '<tr><td class="left"><b>ср. за мес.</b></td>' +
      perMonth.map((v) => '<td class="avg">' + (v === null ? '—' : v.toFixed(1)) + '</td>').join('') +
      '<td class="avg"><b>' + allAvg(rows).toFixed(1) + '</b></td><td></td><td></td></tr>';
    return '<div class="kpi-wrap"><table class="kpi"><thead>' + head + '</thead><tbody>' + body + foot + '</tbody></table></div>';
  }

  function yearAvg(r) {
    const vals = Object.keys(r.months).map((k) => r.months[k]).filter((v) => typeof v === 'number');
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }
  function qAvg(r, ms) {
    const vals = ms.map((m) => r.months[m]).filter((v) => typeof v === 'number');
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }
  function allAvg(rows) {
    const vals = [];
    for (const r of rows) for (const k of Object.keys(r.months)) if (typeof r.months[k] === 'number') vals.push(r.months[k]);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
  }
  function sameName(a, b) {
    const n = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();
    const x = n(a), y = n(b);
    return !!(x && y && (x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0));
  }
  function orderAreas(rows, templateAreas) {
    const ordered = [];
    for (const t of templateAreas) {
      const m2 = rows.find((a) => sameName(a.label, t.label));
      if (m2 && ordered.indexOf(m2) < 0) ordered.push(m2);
    }
    for (const a of rows) if (ordered.indexOf(a) < 0) ordered.push(a);
    return ordered;
  }

  /* =============================================================
   * 14. Запуск
   * =========================================================== */

  /* =============================================================
   * 15. Синхронизация с Яндекс.Диском
   * =========================================================== */
  function renderSync(root) {
    const cfg = window.APP_CONFIG || {};
    const provider = cfg.syncProvider || 'github';
    const ghOk = !!(window.GS && GS.isConnected());
    const ghLogin = window.GS ? GS.getLogin() : '';
    const ghLast = window.GS ? GS.getLastSync() : 0;
    const ghGist = window.GS ? GS.getGistId() : '';

    const ydOk = !!(window.YS && YS.getToken());
    const ydLogin = window.YS ? YS.getLogin() : '';
    const ydLast = window.YS ? YS.getLastSync() : 0;

    // ── блок GitHub ─────────────────────────────────────────────
    const ghCard =
      '<div class="card"><div class="card-head"><h2>Синхронизация между устройствами</h2>' +
      '<span class="sub">GitHub · работает автоматически</span>' +
      '<div class="right">' + (ghOk
        ? '<span class="sync-badge on"><span class="sync-dot"></span> ' + esc(ghLogin || 'подключено') + '</span>'
        : '<span class="sync-badge"><span class="sync-dot"></span> не подключён</span>') + '</div></div>' +
      '<div class="card-body">' +

      (ghOk
        ? '<div class="info-box">Данные загружаются автоматически при каждом открытии приложения' +
          (cfg.autoSyncMinutes ? ' и обновляются в фоне каждые ' + esc(cfg.autoSyncMinutes) + ' мин' : '') +
          '. Ваши правки отправляются в облако сами.</div>'
        : '<div class="info-box">Один раз введите <b>токен GitHub</b> — и данные будут ' +
          'синхронизироваться сами между телефоном и компьютером. ' +
          'Токен создаётся за минуту: <a href="https://github.com/settings/tokens/new?scopes=gist&description=Audit%20app" ' +
          'target="_blank" rel="noopener">github.com/settings/tokens</a> ' +
          '(достаточно галочки <b>gist</b>).</div>') +

      (ghOk ? '' :
        '<div class="grid2 mt12"><div class="field" style="grid-column:1/-1">' +
        '<label>Токен GitHub (право «gist»)</label>' +
        '<input class="input" id="gh-token" type="password" placeholder="ghp_… или github_pat_…" ' +
        'autocomplete="off" spellcheck="false">' +
        '<span class="muted" style="font-size:12px">Токен хранится только в этом браузере ' +
        'и передаётся напрямую в GitHub.</span></div></div>') +

      '<div class="flex mt12">' +
      (ghOk
        ? '<button class="btn primary" id="gh-now">☁ Синхронизировать сейчас</button>' +
          '<button class="btn" id="gh-pull">⬇ Забрать изменения</button>' +
          '<button class="btn" id="gh-push">⬆ Выгрузить свои</button>' +
          '<button class="btn ghost" id="gh-check">Проверить связь</button>' +
          '<button class="btn danger" id="gh-logout">Выйти</button>'
        : '<button class="btn primary" id="gh-connect">Подключить GitHub</button>') +
      '</div>' +

      (ghOk ? '<div class="legend mt12"><span>Последняя синхронизация: <b>' +
        (ghLast ? new Date(ghLast).toLocaleString('ru-RU') : 'ещё не выполнялась') + '</b></span>' +
        '<span>Хранилище: приватный Gist' + (ghGist ? ' <code>' + esc(ghGist.slice(0, 8)) + '…</code>' : '') + '</span></div>' : '') +

      '<div id="sync-log" class="mt12"></div>' +
      '</div></div>';

    // ── блок Яндекс.Диска (свернуть, если не используется) ─────────
    const ydCard = provider === 'yandex'
      ? '<div class="card"><div class="card-head"><h2>Яндекс.Диск</h2>' +
        '<span class="sub">запасной канал — только выгрузка</span></div>' +
        '<div class="card-body"><div class="warn-box">Серверы Яндекс.Диска не отдают ' +
        'CORS-заголовки, поэтому браузер может <b>выгрузить</b> данные на Диск, но не может ' +
        'прочитать их обратно. Для полноценного обмена используйте GitHub.</div>' +
        '<div class="flex mt12">' +
        (ydOk
          ? '<button class="btn" id="sync-push">⬆ Выгрузить на Диск</button>' +
            '<button class="btn ghost" id="sync-check">Проверить связь</button>' +
            '<button class="btn danger" id="sync-logout">Выйти</button>'
          : '<button class="btn" id="sync-connect">Подключить Яндекс.Диск</button>') +
        '</div></div></div>'
      : '';

    // ── резервная копия файлом ────────────────────────────────────
    const bkCard =
      '<div class="card"><div class="card-head"><h2>Резервная копия файлом</h2>' +
      '<span class="sub">работает всегда, даже без интернета</span></div>' +
      '<div class="card-body"><div class="flex">' +
      '<button class="btn" id="bk-download">⬇ Скачать копию (.json)</button>' +
      '<button class="btn" id="bk-upload">⬆ Загрузить копию</button>' +
      '</div><div class="muted mt8" style="font-size:12.5px">В копию входят все чек-листы ' +
      'с фотографиями и шаблоны формата Excel. При загрузке данные <b>добавляются</b>: ' +
      'записи с более свежей датой изменения заменяют старые.</div>' +
      '</div></div>';

    // ── как это работает ──────────────────────────────────────────
    const helpCard =
      '<div class="card"><div class="card-head"><h2>Как это работает</h2></div>' +
      '<div class="card-body muted" style="font-size:13px;line-height:1.65">' +
      '1. Введите токен GitHub один раз на каждом устройстве (телефон и компьютер).<br>' +
      '2. Дальше всё автоматически: открыли приложение — данные подтянулись, ' +
      'изменили чек-лист — правки ушли в облако.<br>' +
      '3. При объединении побеждает запись с более свежей датой изменения, ' +
      'поэтому правки с телефона не затираются компьютером.<br>' +
      '<b>Где хранятся данные:</b> в вашем приватном Gist на GitHub — он виден только вам.<br>' +
      '<b>Конфиденциальность:</b> токен не покидает браузер и передаётся только в GitHub.' +
      '</div></div>';

    // блок установки приложения (PWA)
    const installCard = '<div class="card"><div class="card-head"><h2>Приложение на телефоне</h2>' +
      '<span class="sub">работает как обычное приложение, без магазина</span></div>' +
      '<div class="card-body"><div class="muted" style="font-size:13px;line-height:1.6">' +
      'Нажмите «Установить» — на экране появится иконка «Аудит». ' +
      'Если кнопки нет: в Chrome (Android) — меню ⋮ → «Установить приложение»; ' +
      'в Safari (iPhone) — «Поделиться» → «На экран «Домой»».<br>' +
      '<b>Важно:</b> после установки данные подтянутся из облака (GitHub) автоматически.' +
      '</div><div class="flex mt12">' +
      '<button class="btn primary" id="btn-install">⬇ Установить приложение</button>' +
      '</div></div></div>';

    root.innerHTML = ghCard + ydCard + bkCard + installCard + helpCard;
    const instBtn = $('#btn-install');
    if (instBtn) {
      if (!(window.__installPrompt && window.__installPrompt.supported)) instBtn.classList.add('hidden');
      instBtn.addEventListener('click', () => promptInstall());
    }
    bindSyncEvents(root);
  }
  function syncLog(kind, text) {
    const box = $('#sync-log');
    if (!box) return;
    const cls = kind === 'ok' ? 'info-box' : kind === 'err' ? 'err-box' : 'warn-box';
    box.innerHTML = '<div class="' + cls + '">' + esc(text) + '</div>';
  }

  function busy(btn, label) {
    if (!btn) return function () {};
    const old = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span> ' + label;
    return function () { btn.disabled = false; btn.innerHTML = old; };
  }

  function bindSyncEvents(root) {
    /* ---------- GitHub: подключение ---------- */
    const ghConnect = $('#gh-connect');
    if (ghConnect) ghConnect.addEventListener('click', async () => {
      const input = $('#gh-token');
      const tok = input ? String(input.value || '').trim() : '';
      if (!tok) { syncLog('err', 'Вставьте токен GitHub.'); return; }
      const done = busy(ghConnect, 'Проверка…');
      try {
        GS.setToken(tok);
        const u = await GS.checkAuth();
        toast('GitHub подключён: ' + (u.login || ''), 'ok');
        // сразу подтягиваем данные из облака
        try {
          const r = await GS.sync(Store);
          await refreshData();
          const got = r.pull ? r.pull.added + r.pull.updated : 0;
          toast(got > 0 ? 'Загружено из облака записей: ' + got : 'Данные отправлены в облако', 'ok');
        } catch (e) {
          console.warn('first sync', e);
        }
        updateSyncBadge();
        renderSync(root);
        startAutoSyncIfNeeded();
      } catch (e) {
        GS.setToken('');
        syncLog('err', e.message);
        toast('Не удалось подключить GitHub', 'err');
      } finally { done(); }
    });

    /* ---------- GitHub: синхронизация ---------- */
    const ghNow = $('#gh-now');
    if (ghNow) ghNow.addEventListener('click', async () => {
      const done = busy(ghNow, 'Синхронизация…');
      try {
        const r = await GS.sync(Store);
        await refreshData();
        let msg = 'Выгружено в облако: чек-листов ' + r.push.audits +
          ', шаблонов ' + r.push.templates + '.';
        if (r.pull) {
          msg += ' Получено: новых ' + r.pull.added + ', обновлено ' + r.pull.updated +
            ', без изменений ' + r.pull.skipped + '.';
        }
        syncLog('ok', msg);
        toast('Синхронизация выполнена', 'ok');
        updateSyncBadge();
        renderSync(root);
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const ghPull = $('#gh-pull');
    if (ghPull) ghPull.addEventListener('click', async () => {
      const done = busy(ghPull, 'Загрузка…');
      try {
        const st = await GS.pull(Store);
        await refreshData();
        syncLog('ok', 'Получено из облака: новых ' + st.added + ', обновлено ' + st.updated +
          ', без изменений ' + st.skipped + '.');
        toast('Данные получены', 'ok');
        updateSyncBadge();
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const ghPush = $('#gh-push');
    if (ghPush) ghPush.addEventListener('click', async () => {
      const done = busy(ghPush, 'Выгрузка…');
      try {
        const r = await GS.push(Store);
        syncLog('ok', 'Выгружено: чек-листов ' + r.audits + ', шаблонов ' + r.templates +
          ' (' + fmtBytes(r.bytes) + ').');
        toast('Данные выгружены', 'ok');
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const ghCheck = $('#gh-check');
    if (ghCheck) ghCheck.addEventListener('click', async () => {
      const done = busy(ghCheck, 'Проверка…');
      try {
        const u = await GS.checkAuth();
        syncLog('ok', 'Связь есть. Аккаунт GitHub: ' + (u.login || '—'));
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const ghOut = $('#gh-logout');
    if (ghOut) ghOut.addEventListener('click', async () => {
      if (!(await confirmDialog('Отключить синхронизацию?',
        'Данные в облаке сохранятся. Чтобы снова включить, введите токен GitHub.', 'Отключить'))) return;
      GS.logout();
      GS.stopAuto();
      updateSyncBadge();
      renderSync(root);
      toast('Синхронизация отключена');
    });

    /* ---------- Яндекс.Диск: запасной канал ---------- */
    const syncConnect = $('#sync-connect');
    if (syncConnect) syncConnect.addEventListener('click', () => {
      const id = YS.getClientId();
      if (!id) { syncLog('err', 'Client ID не задан в js/00-config.js.'); return; }
      const r = YS.authorize(id);
      if (r.blocked) syncLog('err', 'Браузер заблокировал окно. Откройте: ' + r.url);
      else syncLog('', 'Разрешите доступ к Диску и вернитесь на эту страницу.');
    });

    const syncPush = $('#sync-push');
    if (syncPush) syncPush.addEventListener('click', async () => {
      const done = busy(syncPush, 'Выгрузка…');
      try {
        const r = await YS.push(Store);
        syncLog('ok', 'Выгружено на Диск: чек-листов ' + r.audits + ', шаблонов ' + r.templates + '.');
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const syncCheck = $('#sync-check');
    if (syncCheck) syncCheck.addEventListener('click', async () => {
      const done = busy(syncCheck, 'Проверка…');
      try {
        const info = await YS.checkAuth();
        syncLog('ok', 'Диск доступен. Аккаунт: ' + (info.login || '—'));
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const syncOut = $('#sync-logout');
    if (syncOut) syncOut.addEventListener('click', async () => {
      YS.logout();
      updateSyncBadge();
      renderSync(root);
      toast('Диск отключён');
    });

    /* ---------- резервная копия ---------- */
    const bkDown = $('#bk-download');
    if (bkDown) bkDown.addEventListener('click', async () => {
      const done = busy(bkDown, 'Подготовка…');
      try {
        const r = await GS.downloadBackup(Store);
        saveBlob(new Blob([r.text], { type: 'application/json' }), r.name);
        syncLog('ok', 'Копия сохранена: ' + r.name + ' (' + fmtBytes(r.text.length) +
          ', чек-листов: ' + r.snap.audits.length + ').');
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const bkUp = $('#bk-upload');
    if (bkUp) bkUp.addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.json,application/json';
      inp.addEventListener('change', async () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        const done = busy(bkUp, 'Загрузка…');
        try {
          const st = await GS.importBackup(Store, await f.text());
          await refreshData();
          syncLog('ok', 'Загружено: новых ' + st.added + ', обновлено ' + st.updated +
            ', без изменений ' + st.skipped + '.');
          toast('Копия загружена', 'ok');
        } catch (e) { syncLog('err', e.message); } finally { done(); }
      });
      inp.click();
    });
  }


  function fmtBytes(n) {
    if (n < 1024) return n + ' Б';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' КБ';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' МБ';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' ГБ';
  }

  function updateSyncBadge() {
    const b = $('#badge-sync');
    if (!b) return;
    const gh = !!(window.GS && GS.isConnected());
    const yd = !!(window.YS && YS.getToken());
    b.classList.toggle('hidden', !(gh || yd));
  }

  /** Обработать возврат с oauth.yandex.ru (токен в адресной строке) */
  async function handleOAuthReturn() {
    let r;
    try { r = YS.captureTokenFromUrl(); } catch (e) { return; }
    if (!r) return;
    if (r.error) {
      toast('Авторизация не выполнена: ' + (r.error_description || r.error), 'err');
      return;
    }
    try {
      const info = await YS.checkAuth();
      toast('Яндекс.Диск подключён' + (info.login ? ': ' + info.login : ''), 'ok');
    } catch (e) {
      toast('Токен получен, но Диск недоступен: ' + e.message, 'err');
    }
    State.view = 'sync';
    $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === 'sync'));
    updateTopbar();
    render();
  }

  function init() {
    getDB();
    $$('#nav button').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.view === 'new' || b.dataset.view !== 'editor') State.lastView = b.dataset.view;
      setView(b.dataset.view);
    }));
    const burger = $('#burger');
    if (burger) burger.addEventListener('click', () => $('#sidebar').classList.toggle('open'));

    document.addEventListener('dragenter', (e) => {
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0) {
        document.body.classList.add('dragging');
      }
    });
    document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
    document.addEventListener('drop', () => document.body.classList.remove('dragging'));

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const m = $('.modal-back');
        if (m) { m.remove(); return; }
        if (State.view === 'editor') closeEditor();
      }
      if (e.ctrlKey && (e.key === 's' || e.key === 'ы')) {
        e.preventDefault();
        if (State.current) { flushSave(); toast('Сохранено', 'ok'); }
      }
    });

    window.addEventListener('beforeunload', () => { if (State.current) flushSave(); });

    refreshData().then(async () => {
      updateTopbar();
      render();
      updateSyncBadge();
      bindAutoSyncUi();

      // вернулись с oauth.yandex.ru? забираем токен из адресной строки
      await handleOAuthReturn();

      // автоматическая подгрузка единой базы (только если вход уже выполнен)
      maybeAutoLoad();

      if (!State.audits.length && !State.templates.length) toast('Импортируйте чек-лист, чтобы начать', 'ok');
    }).catch((e) => {
      console.error(e);
      toast('Ошибка загрузки данных: ' + e.message, 'err');
    });
  }

  /* =============================================================
   * 16. Автоматическая подгрузка единой базы
   * =========================================================== */
  let autoSyncStarted = false;

  /**
   * При открытии приложения: если вход на Диск уже был выполнен,
   * тихо подтягиваем свежую базу и отправляем свои изменения.
   */
  function maybeAutoLoad() {
    const cfg = window.APP_CONFIG || {};
    if (!cfg.autoLoad) return;
    if (!(window.GS && GS.isConnected())) return;   // нет входа — не докучаем
    if (State._autoLoading) return;

    State._autoLoading = true;
    const delay = Number(cfg.startDelay || 0);
    setTimeout(async () => {
      try {
        const r = await GS.autoSync(Store);
        if (r) {
          await refreshData();
          render();
          const pulled = r.pull ? r.pull.added + r.pull.updated : 0;
          if (pulled > 0) {
            toast('Загружено из облака: ' + pulled + ' записей', 'ok');
          }
        }
      } catch (e) {
        console.warn('auto sync:', e);
      } finally {
        State._autoLoading = false;
        startAutoSyncIfNeeded();
      }
    }, delay);
  }

  /** Включить фоновую синхронизацию (один раз) */
  function startAutoSyncIfNeeded() {
    const cfg = window.APP_CONFIG || {};
    if (autoSyncStarted) return;
    if (!(window.GS && GS.isConnected())) return;
    if (!cfg.autoPush || !(cfg.autoSyncMinutes > 0)) return;
    autoSyncStarted = true;
    GS.startAuto(Store, cfg.autoSyncMinutes);
  }

  /** Обновлять «✓» в меню и статус при событиях автосинхронизации */
  function bindAutoSyncUi() {
    if (!window.GS) return;
    GS.onAuto(async (evt) => {
      if (evt.type === 'done') {
        await refreshData();
        const badge = $('#badge-sync');
        if (badge && !badge.classList.contains('hidden')) {
          badge.title = 'Синхронизировано ' + new Date().toLocaleTimeString('ru-RU');
        }
      } else if (evt.type === 'auth-lost') {
        updateSyncBadge();
        toast('Доступ к GitHub истёк — введите токен заново в разделе «Синхронизация».', 'err');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);

  /* =============================================================
   * 17. PWA: service worker + установка приложения
   * =========================================================== */
  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // на file:// service worker не работает — тихо пропускаем
    if (!/^https?:/.test(location.protocol)) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => { /* не критично */ });
    });
  }
  registerServiceWorker();

  // Кнопка «Установить приложение» (Chrome/Edge/Android)
  window.__installPrompt = { deferred: null, supported: false };

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    window.__installPrompt.deferred = e;
    window.__installPrompt.supported = true;
    const btn = $('#btn-install');
    if (btn) btn.classList.remove('hidden');
    if (State.view === 'sync' || State.view === 'audits') render();
  });

  window.addEventListener('appinstalled', () => {
    window.__installPrompt.deferred = null;
    const btn = $('#btn-install');
    if (btn) btn.classList.add('hidden');
    toast('Приложение установлено', 'ok');
  });

  /** Показать системное окно установки (вызывается из раздела «Диск»/меню) */
  async function promptInstall() {
    const p = window.__installPrompt && window.__installPrompt.deferred;
    if (!p) {
      toast('Установка недоступна: откройте сайт в Chrome/Edge (Android) или в Safari → «На экран «Домой»»', 'err');
      return;
    }
    p.prompt();
    try { await p.userChoice; } catch (e) { /* ignore */ }
    window.__installPrompt.deferred = null;
  }

  window.__app = {
    State, Store, refreshData, getDB, openDB, handleImportedFile, render, exportAudit,
    setView, openAudit, renderSync, handleOAuthReturn, updateSyncBadge, maybeAutoLoad,
    promptInstall,
  };
})();
