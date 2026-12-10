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
    const list = all.filter((a) => {
      const q = State.filter.toLowerCase().trim();
      if (!q) return true;
      return (a.code + ' ' + a.name + ' ' + (a.commission || '') + ' ' + (a.representative || '')).toLowerCase().includes(q);
    });
    const scored = all.map((a) => score(a)).filter((s) => s.count > 0);
    const avg = scored.length ? scored.reduce((x, s) => x + s.percent, 0) / scored.length : null;
    const badTotal = all.reduce((n, a) => n + (a.items || []).filter((i) => i.score === 0).length, 0);

    root.innerHTML =
      '<div class="stat-grid">' +
      statCard('Проведено аудитов', all.length, 'сохранено в приложении') +
      statCard('Средняя оценка', avg === null ? '—' : avg.toFixed(1) + '<small>%</small>', 'по всем участкам', levelColor(levelOf(avg))) +
      statCard('Несоответствий', badTotal, 'всего выявлено') +
      statCard('Шаблонов формата', State.templates.filter((t) => t.id !== 'tpl-summary').length, 'для выгрузки Excel') +
      '</div>' +

      '<div class="card"><div class="card-head"><h2>Чек-листы аудитов</h2>' +
      '<span class="sub">' + all.length + ' шт.</span>' +
      '<div class="right toolbar">' +
      '<input class="search" id="flt" placeholder="Поиск по участку, комиссии…" value="' + esc(State.filter) + '">' +
      '<button class="btn primary" id="btn-import"><span class="ico">↓</span> Импорт чек-листа</button>' +
      '</div></div><div class="card-body">' +
      (all.length === 0 ?
        '<div class="drop" id="drop"><div class="big">📋</div>' +
        '<div><b>Перетащите сюда файл чек-листа</b> (.xlsx)</div>' +
        '<div class="mt8">или нажмите, чтобы выбрать файл.<br>' +
        'Поддерживаются ПУ-СК-БК-184…191 и итоговая таблица ПУ-СК-ТБ-092.</div></div>' :
        '<div class="audit-grid">' + list.map(auditCard).join('') + '</div>' +
        (list.length === 0 ? '<div class="empty-hint">Ничего не найдено</div>' : '')) +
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
      State.filter = e.target.value;
      renderList($('#root'));
      const f = $('#flt');
      if (f) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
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
        for (const f of e.dataTransfer.files) await handleImportedFile(f);
      });
    }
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
    (copy.items || []).forEach((it) => { it.score = null; it.comment = ''; it.photos = []; it.textEdited = false; });
    copy.auditDateSerial = XIO.dateToSerial(new Date(), copy.date1904);
    await Store.put('audits', copy);
    await refreshData();
    toast('Создан новый аудит на основе этого (оценки очищены)', 'ok');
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
      const item = {
        row: it.row, num: it.num, text: it.text, doc: it.doc,
        score: it.score, comment: it.comment, textEdited: false, photos: [],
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
      '<div class="item-text">' + esc(it.text) + (it.doc ? '<span class="doc">📄 ' + esc(it.doc) + '</span>' : '') + '</div>' +
      '<div class="score">' +
      '<button data-score="3" class="' + (it.score === 3 ? 'on-ok' : '') + '" title="Соответствует (3 балла)">3</button>' +
      '<button data-score="0" class="' + (it.score === 0 ? 'on-bad' : '') + '" title="Не соответствует (0 баллов)">0</button>' +
      '<button data-score="NA" class="' + (it.score === 'NA' ? 'on-na' : '') + '" title="Не применимо / не оценивается">н/д</button>' +
      '<button data-score="null" class="' + (it.score === null ? 'on-empty' : '') + '" title="Очистить">–</button>' +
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
      '</div></div></div>' +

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
      '<div class="stat-row"><span>Н/д (не оценивается)</span><b class="stat-na">' + counts.na + '</b></div>' +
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

  async function addPhotos(row) {
    const item = itemOf(row);
    if (!item) return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.multiple = true;
    inp.addEventListener('change', async () => {
      const files = Array.from(inp.files);
      if (!files.length) return;
      try {
        for (const f of files) {
          const dataUrl = await compressImage(f, 1500, 0.8);
          item.photos = item.photos || [];
          item.photos.push(dataUrl);
        }
        rerenderPhotos(row);
        saveCurrent();
        toast(files.length + ' фото добавлено', 'ok');
      } catch (e) {
        toast('Не удалось обработать фото: ' + e.message, 'err');
      }
    });
    inp.click();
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
    root.innerHTML =
      '<div class="card"><div class="card-head"><h2>Новый аудит</h2>' +
      '<span class="sub">загрузите чек-лист или создайте новый на основе существующего</span></div>' +
      '<div class="card-body">' +
      '<div class="drop" id="drop-new"><div class="big">📋</div>' +
      '<div><b>Перетащите файл чек-листа</b> (.xlsx) или нажмите, чтобы выбрать</div>' +
      '<div class="mt8 muted">Файл станет и рабочим документом, и шаблоном формата для экспорта.</div></div>' +
      (State.audits.length ? '<div class="mt16"><h2 style="font-size:14px;margin:0 0 10px">Или на основе сохранённого аудита</h2>' +
        '<div class="audit-grid">' + State.audits.slice(0, 12).map((a) => {
          const p = score(a).percent;
          return '<div class="audit-card lv-' + levelOf(p) + '" data-copy="' + esc(a.id) + '">' +
            '<div class="code">' + esc(a.code) + '</div><div class="name">' + esc(a.name) + '</div>' +
            '<div class="meta"><span>📅 ' + esc(fmtDate(a.auditDateSerial, a.date1904)) + '</span>' +
            '<span class="chip brand">копия с чистыми оценками</span></div></div>';
        }).join('') + '</div></div>' : '') +
      '</div></div>';

    const d = $('#drop-new');
    d.addEventListener('click', pickFiles);
    d.addEventListener('dragover', (e) => { e.preventDefault(); d.classList.add('over'); });
    d.addEventListener('dragleave', () => d.classList.remove('over'));
    d.addEventListener('drop', async (e) => {
      e.preventDefault(); d.classList.remove('over');
      for (const f of e.dataTransfer.files) await handleImportedFile(f);
    });

    $$('[data-copy]').forEach((el) => el.addEventListener('click', () => copyAudit(el.dataset.copy)));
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
    const token = YS.getToken();
    const clientId = YS.getClientId();
    const login = YS.getLogin();
    const last = YS.getLastSync();
    const connected = !!token;
    const configured = YS.isConfigured();
    const cfg = window.APP_CONFIG || {};

    root.innerHTML =
      '<div class="card"><div class="card-head"><h2>Синхронизация</h2>' +
      '<span class="sub">единая база на Яндекс.Диске</span>' +
      '<div class="right">' + (connected
        ? '<span class="sync-badge on"><span class="sync-dot"></span> ' + (login ? login : 'подключено') + '</span>'
        : '<span class="sync-badge"><span class="sync-dot"></span> не подключён</span>') + '</div></div>' +
      '<div class="card-body">' +

      // --- состояние ---
      (connected
        ? '<div class="info-box">База загружается автоматически при каждом открытии приложения' +
          (cfg.autoSyncMinutes ? ' и обновляется в фоне каждые ' + esc(cfg.autoSyncMinutes) + ' мин' : '') +
          '. Ваши правки отправляются на Диск сами.</div>'
        : (configured
          ? '<div class="info-box">Приложение уже настроено на ваш Яндекс.Диск. ' +
            'Нажмите «Войти в Яндекс» — и база подгрузится с Диска. ' +
            'На других устройствах достаточно повторить вход один раз.</div>'
          : '<div class="warn-box">Client ID не задан. Каждый раз вводить его вручную не нужно — ' +
            'впишите его <b>один раз</b> в файл <code>js/00-config.js</code> ' +
            '(<code>yandexClientId: \'ваш_client_id\'</code>), и приложение само будет ' +
            'предлагать вход на любом устройстве.</div>')) +

      // --- Client ID (показываем, но не требуем ввода, если он в конфиге) ---
      (configured
        ? '<div class="legend mt12"><span>Client ID: <code>' + esc(clientId) + '</code></span>' +
          '<span>Redirect URI: <code style="word-break:break-all">' + esc(String(location.href).split('#')[0]) + '</code></span></div>'
        : '<div class="grid2 mt12"><div class="field" style="grid-column:1/-1">' +
          '<label>Client ID приложения Яндекс OAuth</label>' +
          '<input class="input" id="sync-clientid" placeholder="например, c46f0c53093440c39f12eff95a9f2f93" value="' + esc(clientId) + '">' +
          '<span class="muted" style="font-size:12px">Redirect URI в настройках приложения укажите такой же, как адрес этой страницы: ' +
          '<code style="word-break:break-all">' + esc(String(location.href).split('#')[0]) + '</code></span></div></div>') +

      '<div class="flex mt12">' +
      (connected
        ? '<button class="btn primary" id="sync-now">☁ Синхронизировать сейчас</button>' +
          '<button class="btn" id="sync-push">⬆ Только выгрузить</button>' +
          '<button class="btn" id="sync-pull">⬇ Забрать с Диска</button>' +
          '<button class="btn" id="sync-dl">⬇ Скачать базу файлом</button>' +
          '<button class="btn ghost" id="sync-check">Проверить связь</button>' +
          '<button class="btn danger" id="sync-logout">Выйти</button>'
        : (configured
          ? '<button class="btn primary" id="sync-connect">Войти в Яндекс</button>'
          : '<button class="btn primary" id="sync-connect">Подключить Яндекс.Диск</button>' +
            '<button class="btn" id="sync-check-id">Проверить Client ID</button>')) +
      '</div>' +

      (connected ? '<div class="legend mt12"><span>Последняя синхронизация: <b>' +
        (last ? new Date(last).toLocaleString('ru-RU') : 'ещё не выполнялась') + '</b></span>' +
        '<span>Папка на Диске: <code>Определяется автоматически</code></span></div>' : '') +

      '<div id="sync-log" class="mt12"></div>' +
      '</div></div>' +

      '<div class="card"><div class="card-head"><h2>Резервная копия файлом</h2>' +
      '<span class="sub">работает и без Диска — удобно перенести данные на другой компьютер</span></div>' +
      '<div class="card-body"><div class="flex">' +
      '<button class="btn" id="bk-download">⬇ Скачать копию (.json)</button>' +
      '<button class="btn" id="bk-upload">⬆ Загрузить копию</button>' +
      '</div><div class="muted mt8" style="font-size:12.5px">В копию входят все чек-листы с фотографиями и шаблоны формата Excel. ' +
      'При загрузке данные <b>добавляются</b>: записи с более свежей датой изменения заменяют старые.</div>' +
      '</div></div>' +

      '<div class="card"><div class="card-head"><h2>Как это работает</h2></div>' +
      '<div class="card-body muted" style="font-size:13px;line-height:1.65">' +
      '1. Client ID вписан в файл <code>js/00-config.js</code> один раз — на всех устройствах ' +
      'он подставляется сам, вводить его вручную не нужно.<br>' +
      '2. На каждом устройстве достаточно <b>один раз</b> нажать «Войти в Яндекс» ' +
      '(логин и пароль Яндекса). После этого база с Диска подгружается автоматически ' +
      'при каждом открытии приложения.<br>' +
      '3. При объединении побеждает запись с более свежей датой изменения — правки ' +
      'с телефона не затираются компьютером.<br>' +
      '4. Изменения отправляются на Диск автоматически, а также обновляются в фоне.' +
      '</div></div>';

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
    const cid = $('#sync-clientid');
    if (cid) cid.addEventListener('change', () => {
      YS.setClientId(cid.value);
      toast('Client ID сохранён', 'ok');
    });

    const connect = $('#sync-connect');
    if (connect) connect.addEventListener('click', () => {
      const input = $('#sync-clientid');
      const typed = input ? (input.value || '').trim() : '';
      const id = typed || YS.getClientId();     // если Client ID в config.js — поле не нужно
      if (!id) { syncLog('err', 'Укажите Client ID приложения.'); return; }
      if (typed) YS.setClientId(typed);
      const r = YS.authorize(id);
      if (r.blocked) {
        syncLog('err', 'Браузер заблокировал окно авторизации. Откройте вручную: ' + r.url);
      } else {
        syncLog('', 'В открывшемся окне разрешите доступ к Диску. После этого вернитесь ' +
          'на эту страницу — база загрузится автоматически.');
      }
    });

    const checkId = $('#sync-check-id');
    if (checkId) checkId.addEventListener('click', () => {
      const input = $('#sync-clientid');
      const id = ((input && input.value) || '').trim();
      if (!id) { syncLog('err', 'Укажите Client ID приложения.'); return; }
      YS.setClientId(id);
      syncLog('ok', 'Client ID сохранён. Чтобы он подставлялся сам на всех устройствах, ' +
        'впишите его в файл js/00-config.js → yandexClientId.');
    });

    const check = $('#sync-check');
    if (check) check.addEventListener('click', async () => {
      const done = busy(check, 'Проверка…');
      try {
        const info = await YS.checkAuth();
        syncLog('ok', 'Связь есть. Аккаунт: ' + (info.login || '—') +
          (info.total ? ' · занято ' + fmtBytes(info.used) + ' из ' + fmtBytes(info.total) : ''));
      } catch (e) {
        syncLog('err', e.message);
      } finally { done(); }
    });

    const now = $('#sync-now');
    if (now) now.addEventListener('click', async () => {
      const done = busy(now, 'Синхронизация…');
      try {
        const r = await YS.sync(Store);
        await refreshData();
        let msg = 'Выгружено на Диск: чек-листов ' + r.push.audits +
          ', шаблонов: ' + r.push.templates + '.';
        if (r.pull) {
          msg += ' Получено с Диска: новых ' + r.pull.added + ', обновлено ' + r.pull.updated +
            ', без изменений ' + r.pull.skipped + '.';
        }
        if (r.pullError) {
          // выгрузка прошла, но прочитать файл с Диска браузер не смог
          syncLog('warn', msg + ' Забрать данные с Диска автоматически не удалось: ' +
            'браузер не может прочитать файл с серверов Диска. Нажмите «Скачать базу файлом», ' +
            'затем «Загрузить копию».');
          setTimeout(() => { openDiskDownload().catch(() => {}); }, 150);
        } else {
          syncLog('ok', msg);
          toast('Синхронизация выполнена', 'ok');
        }
        updateSyncBadge();
        renderSync(root);
      } catch (e) {
        console.error(e);
        syncLog('err', e.message);
      } finally { done(); }
    });

    const push = $('#sync-push');
    if (push) push.addEventListener('click', async () => {
      const done = busy(push, 'Выгрузка…');
      try {
        const r = await YS.push(Store);
        syncLog('ok', 'Выгружено на Диск: чек-листов ' + r.audits + ', шаблонов ' + r.templates + ' (' + fmtBytes(r.bytes) + ').');
        toast('Данные выгружены на Диск', 'ok');
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const pull = $('#sync-pull');
    if (pull) pull.addEventListener('click', async () => {
      const done = busy(pull, 'Загрузка…');
      try {
        const st = await YS.pull(Store);
        await refreshData();
        syncLog('ok', 'Получено с Диска: новых ' + st.added + ', обновлено ' + st.updated +
          ', без изменений ' + st.skipped + '. Шаблонов добавлено: ' + st.templatesAdded + '.');
        toast('Данные получены с Диска', 'ok');
        updateSyncBadge();
      } catch (e) {
        syncLog('err', e.message);
        // браузер не может прочитать файл напрямую — предлагаем скачать его
        if (e.code === 'NEED_MANUAL_DOWNLOAD' || e.snapPath) {
          setTimeout(() => { openDiskDownload(e.snapPath).catch(() => {}); }, 150);
        }
      } finally { done(); }
    });

    const dlBase = $('#sync-dl');
    if (dlBase) dlBase.addEventListener('click', async () => {
      const done = busy(dlBase, 'Подготовка…');
      try {
        await openDiskDownload();
        toast('Файл скачивается. Затем нажмите «Загрузить копию» и выберите его.', 'ok');
      } catch (e) {
        syncLog('err', e.message);
      } finally { done(); }
    });

    const out = $('#sync-logout');
    if (out) out.addEventListener('click', async () => {
      if (!(await confirmDialog('Отключить Яндекс.Диск?', 'Локальные данные останутся на месте. Данные на Диске тоже не удаляются.', 'Отключить'))) return;
      YS.logout();
      updateSyncBadge();
      renderSync(root);
      toast('Диск отключён');
    });

    const dl = $('#bk-download');
    if (dl) dl.addEventListener('click', async () => {
      const done = busy(dl, 'Подготовка…');
      try {
        const r = await YS.downloadBackup(Store);
        saveBlob(new Blob([r.text], { type: 'application/json' }), r.name);
        syncLog('ok', 'Копия сохранена: ' + r.name + ' (' + fmtBytes(r.text.length) + ', чек-листов: ' + r.snap.audits.length + ').');
      } catch (e) { syncLog('err', e.message); } finally { done(); }
    });

    const up = $('#bk-upload');
    if (up) up.addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.json,application/json';
      inp.addEventListener('change', async () => {
        const f = inp.files && inp.files[0];
        if (!f) return;
        const done = busy(up, 'Загрузка…');
        try {
          const text = await f.text();
          const st = await YS.importBackup(Store, text);
          await refreshData();
          syncLog('ok', 'Загружено: новых ' + st.added + ', обновлено ' + st.updated +
            ', без изменений ' + st.skipped + '. Шаблонов добавлено: ' + st.templatesAdded + '.');
          toast('Копия загружена', 'ok');
          updateSyncBadge();
        } catch (e) { syncLog('err', e.message); } finally { done(); }
      });
      inp.click();
    });
  }

  /**
   * Скачать файл базы с Диска обычной навигацией браузера.
   *
   * Почему так: браузер не может прочитать файл с серверов Яндекс.Диска
   * через fetch (там нет CORS-заголовков), но обычное скачивание по ссылке
   * работает всегда. Файл попадёт в «Загрузки», после чего его можно
   * загрузить кнопкой «Загрузить копию».
   */
  async function openDiskDownload(snapPath) {
    let link;
    if (snapPath) {
      link = await YS.downloadLink(snapPath);
    } else {
      const snap = await YS.findSnapshot();
      if (!snap) throw new Error('На Диске пока нет файла с данными. Сначала выгрузите свои.');
      link = await YS.downloadLink(snap.path);
    }
    // обычная навигация: CORS не применяется, файл скачается
    const a = document.createElement('a');
    a.href = link;
    a.rel = 'noopener';
    a.download = '';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 0);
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
    const on = !!YS.getToken();
    b.classList.toggle('hidden', !on);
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
    if (!YS.getToken()) return;          // не выполнен вход — не докучаем
    if (State._autoLoading) return;

    State._autoLoading = true;
    const delay = Number(cfg.startDelay || 0);
    setTimeout(async () => {
      try {
        const r = await YS.autoSync(Store);
        if (r) {
          await refreshData();
          render();
          const pulled = r.pull ? r.pull.added + r.pull.updated : 0;
          if (pulled > 0) {
            toast('Загружено с Диска: ' + pulled + ' записей', 'ok');
          }
        }
      } catch (e) {
        console.warn('auto sync:', e);
      } finally {
        State._autoLoading = false;
        // фоновая синхронизация, чтобы другие устройства видели свежие данные
        if (cfg.autoPush && cfg.autoSyncMinutes > 0 && !autoSyncStarted) {
          autoSyncStarted = true;
          YS.startAuto(Store, cfg.autoSyncMinutes);
        }
      }
    }, delay);
  }

  /** Обновлять «✓» в меню и статус при событиях автосинхронизации */
  function bindAutoSyncUi() {
    YS.onAuto(async (evt) => {
      if (evt.type === 'done') {
        await refreshData();
        const badge = $('#badge-sync');
        if (badge && !badge.classList.contains('hidden')) {
          badge.title = 'Синхронизировано ' + new Date().toLocaleTimeString('ru-RU');
        }
      } else if (evt.type === 'auth-lost') {
        updateSyncBadge();
        toast('Доступ к Диску истёк — войдите заново в разделе «Диск».', 'err');
      }
    });
  }

  document.addEventListener('DOMContentLoaded', init);

  window.__app = {
    State, Store, refreshData, getDB, openDB, handleImportedFile, render, exportAudit,
    setView, openAudit, renderSync, handleOAuthReturn, updateSyncBadge,
  };
})();
