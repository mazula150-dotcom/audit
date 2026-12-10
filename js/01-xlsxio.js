/* =====================================================================
 * xlsxio.js — низкоуровневый слой работы с XLSX поверх JSZip.
 *
 * Ключевая идея: КАЖДЫЙ zip-элемент исходного файла хранится как
 * { name, bytes }. При экспорте мы копируем ВСЕ элементы байт-в-байт
 * и изменяем только те XML-части, где действительно изменились данные.
 * Остальные части не проходят через пересборку библиотекой, поэтому
 * сохраняется всё, что может потерять сторонний писатель:
 * тема, стили, принтер, изображения, расположение картинок, calcChain и т.д.
 * ===================================================================== */
(function (global) {
  'use strict';
  const XIO = {};

  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8');

  XIO.utf8 = {
    encode: (s) => enc.encode(s),
    decode: (b) => dec.decode(b),
  };

  /* ------------------------------------------------------------------
   * Открытие файла
   * ---------------------------------------------------------------- */
  async function openZip(arrayBuffer) {
    const zip = await JSZip.loadAsync(arrayBuffer);
    const parts = new Map(); // name -> Uint8Array
    const names = [];
    for (const p of Object.values(zip.files)) {
      if (p.dir) continue;
      names.push(p.name);
      parts.set(p.name, await p.async('uint8array'));
    }
    return { parts, names };
  }

  XIO.openZip = openZip;

  XIO.getXml = function (parts, name) {
    const b = parts.get(name);
    if (!b) return null;
    const s = XIO.utf8.decode(b);
    return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
  };

  XIO.setXml = function (parts, name, str) {
    const b = XIO.utf8.encode(str);
    parts.set(name, b);
    return b;
  };

  XIO.setBytes = function (parts, name, bytes) {
    parts.set(name, bytes);
  };

  XIO.has = (parts, name) => parts.has(name);

  /* ------------------------------------------------------------------
   * Сборка XLSX: неизменённые части копируются побайтово.
   * ---------------------------------------------------------------- */

  /**
   * Открыть zip и запомнить метаданные записей (включая сжатые потоки
   * оригинала) — чтобы при сборке неизменённые части копировались побайтово.
   */
  XIO.openZipMeta = async function (arrayBuffer) {
    const src = new Uint8Array(arrayBuffer);
    const dv = new DataView(src.buffer, src.byteOffset, src.byteLength);
    let eocd = -1;
    for (let i = src.length - 22; i >= 0 && i > src.length - 70000; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Файл не является XLSX (ZIP): не найден каталог.');
    const cdCount = dv.getUint16(eocd + 10, true);
    const cdOffset = dv.getUint32(eocd + 16, true);
    const commentLen = dv.getUint16(eocd + 20, true);
    const comment = src.subarray(eocd + 22, eocd + 22 + commentLen);
    const meta = new Map();
    let off = cdOffset;
    for (let i = 0; i < cdCount; i++) {
      if (dv.getUint32(off, true) !== 0x02014b50) throw new Error('Повреждён центральный каталог XLSX.');
      const flags = dv.getUint16(off + 8, true);
      const method = dv.getUint16(off + 10, true);
      const nl = dv.getUint16(off + 28, true);
      const el = dv.getUint16(off + 30, true);
      const cl = dv.getUint16(off + 32, true);
      const localOffset = dv.getUint32(off + 42, true);
      const nameBytes = src.subarray(off + 46, off + 46 + nl);
      const name = dec.decode(nameBytes);
      // сжатый поток берём по смещению из локального заголовка
      const lnl = dv.getUint16(localOffset + 26, true);
      const lel = dv.getUint16(localOffset + 28, true);
      const dataStart = localOffset + 30 + lnl + lel;
      const compSize = dv.getUint32(off + 20, true);
      meta.set(name, {
        flags, method,
        time: dv.getUint16(off + 12, true),
        date: dv.getUint16(off + 14, true),
        crc: dv.getUint32(off + 16, true),
        compSize,
        uncompSize: dv.getUint32(off + 24, true),
        extra: src.subarray(off + 46 + nl, off + 46 + nl + el),
        comment: src.subarray(off + 46 + nl + el, off + 46 + nl + el + cl),
        externalAttrs: dv.getUint32(off + 38, true),
        intAttrs: dv.getUint16(off + 36, true),
        versionMadeBy: dv.getUint16(off + 4, true),
        versionNeeded: dv.getUint16(off + 6, true),
        nameBytes,
        comp: src.subarray(dataStart, dataStart + compSize),
      });
      off += 46 + nl + el + cl;
    }
    return { src, meta, comment };
  };

  /**
   * Сборка XLSX из изменённых частей.
   * Неизменённые части копируются вместе с их сжатым потоком (без
   * пересжатия, CRC и размеры — из оригинала). Пересжимаются только
   * изменённые XML: это гарантирует, что пострадали только те байты,
   * которые мы действительно меняли.
   *
   * @param orig ArrayBuffer исходного файла
   * @param parts Map name->Uint8Array (полный набор частей, читаемый)
   * @param changed Map name->Uint8Array (только изменённые)
   */
  XIO.buildPatched = async function (orig, parts, changed) {
    const om = XIO._metaCache && XIO._metaCache.orig === orig ? XIO._metaCache.m : await XIO.openZipMeta(orig);
    XIO._metaCache = { orig, m: om };
    const { meta, comment } = om;

    const chunks = [];
    let pos = 0;
    const push = (b) => { chunks.push(b); pos += b.length; };
    const cdEntries = [];

    const addEntry = async (name, body, m) => {
      const nameBytes = m ? m.nameBytes : enc.encode(name);
      let flags, method, comp, crc, compSize, uncompSize, time, date;
      if (m) {
        time = m.time; date = m.date;
        if (body === null) {
          // без изменений — берём оригинальный поток как есть
          flags = (m.flags & ~0x0008) | 0x0800;
          method = m.method;
          comp = m.comp;
          crc = m.crc;
          compSize = m.compSize;
          uncompSize = m.uncompSize;
        } else {
          flags = 0x0800;
          method = 8;
          comp = await XIO.deflateRawAsync(body);
          crc = crc32(body);
          compSize = comp.length;
          uncompSize = body.length;
        }
      } else {
        flags = 0x0800; method = 8; time = 0; date = 0x21;
        comp = await XIO.deflateRawAsync(body);
        crc = crc32(body);
        compSize = comp.length;
        uncompSize = body.length;
      }
      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, flags, true);
      lv.setUint16(8, method, true);
      lv.setUint16(10, time, true);
      lv.setUint16(12, date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, compSize, true);
      lv.setUint32(22, uncompSize, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      lh.set(nameBytes, 30);
      const localOffset = pos;
      push(lh);
      push(comp);
      cdEntries.push({
        nameBytes, flags, method, time, date, crc, compSize, uncompSize, localOffset,
        extra: m ? m.extra : null, cmt: m ? m.comment : null,
        ext: m ? m.externalAttrs : 0, int: m ? m.intAttrs : 0,
        vmb: m ? m.versionMadeBy : 20, vn: m ? m.versionNeeded : 20,
      });
    };

    // порядок частей — как в оригинале, затем новые
    for (const [name, m] of meta) {
      if (!parts.has(name)) continue; // удалено
      await addEntry(name, changed.has(name) ? changed.get(name) : null, m);
    }
    for (const [name, body] of changed) {
      if (meta.has(name)) continue;
      await addEntry(name, body, null);
    }

    const cdStart = pos;
    for (const e of cdEntries) {
      const extra = e.extra || new Uint8Array(0);
      const cmt = e.cmt || new Uint8Array(0);
      const cd = new Uint8Array(46 + e.nameBytes.length + extra.length + cmt.length);
      const cv = new DataView(cd.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, e.vmb, true);
      cv.setUint16(6, e.vn, true);
      cv.setUint16(8, e.flags, true);
      cv.setUint16(10, e.method, true);
      cv.setUint16(12, e.time, true);
      cv.setUint16(14, e.date, true);
      cv.setUint32(16, e.crc, true);
      cv.setUint32(20, e.compSize, true);
      cv.setUint32(24, e.uncompSize, true);
      cv.setUint16(28, e.nameBytes.length, true);
      cv.setUint16(30, extra.length, true);
      cv.setUint16(32, cmt.length, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, e.int, true);
      cv.setUint32(38, e.ext, true);
      cv.setUint32(42, e.localOffset, true);
      cd.set(e.nameBytes, 46);
      if (extra.length) cd.set(extra, 46 + e.nameBytes.length);
      if (cmt.length) cd.set(cmt, 46 + e.nameBytes.length + extra.length);
      push(cd);
    }
    const cdSize = pos - cdStart;

    const end = new Uint8Array(22 + comment.length);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, cdEntries.length, true);
    ev.setUint16(10, cdEntries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdStart, true);
    ev.setUint16(20, comment.length, true);
    if (comment.length) end.set(comment, 22);
    push(end);

    const out = new Uint8Array(pos);
    let p = 0;
    for (const c of chunks) { out.set(c, p); p += c.length; }
    return out;
  };

  /** Сохранить оригинал рядом с частями — buildPatched использует его кэш */
  XIO.rememberOriginal = function (arrayBuffer) {
    XIO._metaCache = null;
    return XIO.openZipMeta(arrayBuffer).then((m) => { XIO._metaCache = { orig: arrayBuffer, m }; });
  };

  const CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  XIO.crc32 = crc32;

  /** DEFLATE raw через встроенный CompressionStream */
  async function deflateRawAsync(bytes) {
    const cs = new CompressionStream('deflate-raw');
    const stream = new Blob([bytes]).stream().pipeThrough(cs);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }

  XIO.deflateRawAsync = deflateRawAsync;

  /* ------------------------------------------------------------------
   * XML: разбор и запись
   * ---------------------------------------------------------------- */
  const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  XIO.unescape = function (s) {
    if (s.indexOf('&') < 0) return s;
    return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, g) => {
      const t = ENT[g];
      if (t) return t;
      if (g[0] === '#') {
        const cp = g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
        try { return String.fromCodePoint(cp); } catch (e) { return m; }
      }
      return m;
    });
  };

  XIO.escape = function (s) {
    return String(s)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };

  /** Атрибуты тега -> объект */
  XIO.attrs = function (tagStr) {
    const o = {};
    const re = /([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
    let m;
    while ((m = re.exec(tagStr))) {
      o[m[1]] = m[3] !== undefined ? m[3] : m[4];
    }
    return o;
  };

  /** Количество открывающих тегов name (без самозакрывающихся) */
  XIO.countOpen = function (xml, name) {
    const re = new RegExp('<' + name + '(?=[\\s/>])', 'g');
    const all = (xml.match(re) || []).length;
    const sc = (xml.match(new RegExp('<' + name + '(?=[\\s/>])[^>]*/>', 'g')) || []).length;
    return all - sc;
  };

  /**
   * Найти конец блока элемента `name`, открывающий тег которого начинается
   * на позиции startIdx. Возвращает индекс СРАЗУ ПОСЛЕ закрывающего тега,
   * либо -1. Корректно учитывает вложенные одноимённые элементы.
   */
  XIO.findBlockEnd = function (xml, startIdx, name) {
    const re = new RegExp('<' + name + '(?=[\\s/>])[^>]*?(/?)>|</' + name + '\\s*>', 'g');
    re.lastIndex = startIdx;
    let depth = 0;
    let m;
    while ((m = re.exec(xml))) {
      if (m[0].startsWith('</')) {
        depth--;
        if (depth === 0) return m.index + m[0].length;
        if (depth < 0) return -1;
      } else if (m[1] === '/') {
        // самозакрывающийся
        if (depth === 0) return m.index + m[0].length;
      } else {
        depth++;
      }
    }
    return -1;
  };

  /**
   * Заменить блок элемента, начинающегося на startIdx, на replacement.
   */
  XIO.replaceBlock = function (xml, startIdx, name, replacement) {
    const end = XIO.findBlockEnd(xml, startIdx, name);
    if (end < 0) return null;
    return xml.slice(0, startIdx) + replacement + xml.slice(end);
  };

  /** Простой обход элементов листа: <row r="N"> ... </row> */
  XIO.parseRows = function (sheetXml) {
    const rows = [];
    const re = /<row\b([^>]*?)(\/>|>([\s\S]*?)<\/row>)/g;
    let m;
    while ((m = re.exec(sheetXml))) {
      const a = XIO.attrs(m[1]);
      const r = parseInt(a.r, 10);
      rows.push({
        num: r,
        attrs: a,
        body: m[3] || '',
        start: m.index,
        end: m.index + m[0].length,
        raw: m[0],
      });
    }
    return rows;
  };

  /**
   * Ячейки строки: ref, s(style), t(type), v (сырое значение), f (формула), is (inline)
   */
  XIO.parseCells = function (rowBody) {
    const cells = [];
    const re = /<c\b([^>]*?)(\/>|>([\s\S]*?)<\/c>)/g;
    let m;
    const openIdx = [];
    while ((m = re.exec(rowBody))) {
      const a = XIO.attrs(m[1]);
      const inner = m[3] || '';
      const fm = inner.match(/<f\b([^>]*?)(\/>|>([\s\S]*?)<\/f>)/);
      const vm = inner.match(/<v>([\s\S]*?)<\/v>/);
      let isText = null;
      if (/<is>/.test(inner)) {
        let txt = '';
        const tAlt = inner.match(/<is>([\s\S]*?)<\/is>/);
        if (tAlt) {
          const tre = /<t[^>]*>([\s\S]*?)<\/t>/g;
          let tt;
          while ((tt = tre.exec(tAlt[1]))) txt += XIO.unescape(tt[1]);
          isText = txt;
        }
      }
      cells.push({
        ref: a.r,
        s: a.s,
        t: a.t || 'n',
        v: vm ? XIO.unescape(vm[1]) : null,
        f: fm ? XIO.unescape((fm[3] || '').trim()) : null,
        fattrs: fm ? XIO.attrs(fm[1]) : null,
        is: isText,
        raw: m[0],
        start: m.index,
        end: m.index + m[0].length,
      });
    }
    return cells;
  };

  XIO.colToNum = function (ref) {
    const letters = ref.replace(/\d+/g, '');
    let n = 0;
    for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n;
  };
  XIO.colLetter = function (n) {
    let s = '';
    while (n > 0) {
      const r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  };
  XIO.rowOf = function (ref) { return parseInt(ref.replace(/[A-Z]+/g, ''), 10); };

  /* ------------------------------------------------------------------
   * sharedStrings.xml
   * ---------------------------------------------------------------- */
  XIO.readSharedStrings = function (xml) {
    if (!xml) return [];
    const sst = [];
    const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
    let m;
    while ((m = re.exec(xml))) {
      const inner = m[1] || '';
      const noPh = inner.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
      let txt = '';
      const tre = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let t;
      while ((t = tre.exec(noPh))) txt += XIO.unescape(t[1]);
      sst.push(txt);
    }
    return sst;
  };

  XIO.writeSharedString = function (s) {
    const txt = XIO.escape(s);
    const needPreserve = /^\s|\s$/.test(s) || /[\r\n\t]/.test(s);
    return '<si><t' + (needPreserve ? ' xml:space="preserve"' : '') + '>' + txt + '</t></si>';
  };

  XIO.setSharedStrings = function (xml, list) {
    const total = list.length;
    const unique = list.length;
    const head = xml.match(/<sst\b[^>]*>/);
    let newHead = head ? head[0] : '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
    newHead = newHead
      .replace(/\scount="\d+"/, '')
      .replace(/\suniqueCount="\d+"/, '')
      .replace(/<sst\b/, '<sst count="' + unique + '" uniqueCount="' + unique + '"');
    const body = list.map(XIO.writeSharedString).join('');
    return (
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
      newHead + body + '</sst>'
    );
  };

  /* ------------------------------------------------------------------
   * Стили: карта s -> формат числа (для распознавания дат)
   * ---------------------------------------------------------------- */
  const BUILTIN_DATE_FMTS = new Set([
    14, 15, 16, 17, 18, 19, 20, 21, 22,
    27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
    45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
  ]);

  XIO.readStyleFormats = function (parts) {
    const xml = XIO.getXml(parts, 'xl/styles.xml');
    const map = new Map();
    if (!xml) return map;
    const custom = {};
    const nfBlock = xml.match(/<numFmts\b[^>]*>([\s\S]*?)<\/numFmts>/);
    if (nfBlock) {
      for (const m of nfBlock[1].matchAll(/<numFmt\b([^>]*?)\/?>/g)) {
        const a = XIO.attrs(m[1]);
        custom[a.numFmtId] = XIO.unescape(a.formatCode || '');
      }
    }
    const xfBlock = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
    if (!xfBlock) return map;
    let i = 0;
    for (const m of xfBlock[1].matchAll(/<xf\b([^>]*?)(\/>|>([\s\S]*?)<\/xf>)/g)) {
      const a = XIO.attrs(m[1]);
      const id = parseInt(a.numFmtId || '0', 10);
      let code = custom[id] !== undefined ? custom[id] : null;
      const isDate = BUILTIN_DATE_FMTS.has(id) || (code ? /[dmyhs]/i.test(code.replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '')) : false);
      map.set(String(i), { numFmtId: id, code, isDate });
      i++;
    }
    return map;
  };

  /** Ячейка — дата? (по встроенному формату) */
  XIO.isDateStyle = function (styleMap, s) {
    if (s === undefined || s === null || !styleMap) return false;
    const f = styleMap.get(String(s));
    return !!(f && f.isDate);
  };

  /* ------------------------------------------------------------------
   * Сдвиг строк листа: вставить `count` пустых строк перед строкой atRow.
   * Правит номера строк, объединения и ссылки в формулах ниже вставки.
   * ---------------------------------------------------------------- */

  XIO.shiftRowsDown = function (xml, atRow, count) {
    if (count <= 0) return xml;
    const shiftFormula = (f) => XIO._shiftRefs(f, atRow, count);
    const fixFormulas = (raw) => raw.replace(/<f\b([^>]*)>([\s\S]*?)<\/f>/g, (mm, a, body) => {
      // разделяемые формулы (t="shared") переносим как есть — Excel пересчитает
      const attrs = XIO.attrs(a);
      if (attrs.t === 'shared' && !attrs.ref) return mm;
      return '<f' + a + '>' + XIO.escape(shiftFormula(XIO.unescape(body))) + '</f>';
    });

    const recs = XIO.parseRows(xml);
    let out = '';
    let last = 0;
    for (const r of recs) {
      out += xml.slice(last, r.start);
      let raw = r.raw;
      if (r.num >= atRow) {
        const newNum = r.num + count;
        raw = raw.replace(/^<row\b([^>]*?)(\/>|>)/, (mm, attrs, close) => {
          const a2 = attrs.replace(/\sr="\d+"/, ' r="' + newNum + '"');
          return '<row' + a2 + close;
        });
        // перенумеровать ячейки строки (r="A11" -> r="A12")
        raw = raw.replace(/<c\b([^>]*?)(\/>|>)/g, (mm, attrs, close) => {
          const a3 = attrs.replace(/\sr="([A-Z]+)\d+"/, (r2, col) => ' r="' + col + newNum + '"');
          return '<c' + a3 + close;
        });
      }
      raw = fixFormulas(raw);
      out += raw;
      last = r.end;
    }
    out += xml.slice(last);

    // объединения
    out = out.replace(/<mergeCell ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"\/>/g, (mm, c1, r1, c2, r2) => {
      let a = parseInt(r1, 10), b = parseInt(r2, 10);
      if (a >= atRow) { a += count; b += count; }
      else if (b >= atRow) { b += count; }
      return '<mergeCell ref="' + c1 + a + ':' + c2 + b + '"/>';
    });
    // гиперссылки / условное форматирование / проверка данных
    out = out.replace(/(<hyperlink\b[^>]*\bref=")([^"]+)(")/g, (mm, p1, ref, p2) => p1 + shiftFormula(ref) + p2);
    out = out.replace(/(<conditionalFormatting\b[^>]*\bsqref=")([^"]+)(")/g, (mm, p1, ref, p2) => p1 + shiftFormula(ref) + p2);
    out = out.replace(/(<dataValidation\b[^>]*\bsqref=")([^"]+)(")/g, (mm, p1, ref, p2) => p1 + shiftFormula(ref) + p2);
    out = out.replace(/(<formula1>)([\s\S]*?)(<\/formula1>)/g, (mm, p1, body, p2) => p1 + XIO.escape(shiftFormula(XIO.unescape(body))) + p2);
    out = out.replace(/(<formula2>)([\s\S]*?)(<\/formula2>)/g, (mm, p1, body, p2) => p1 + XIO.escape(shiftFormula(XIO.unescape(body))) + p2);

    return out;
  };

  /**
   * Сдвинуть номера строк в строке ссылок: "A1" / "A1:B5" / "A:A" / "1:1".
   * Только если номер строки >= atRow.
   */
  XIO._shiftRefs = function (text, atRow, count) {
    if (!text) return text;
    return text.replace(
      /(^|[^A-Za-zА-Яа-я0-9_$'.])(\$?[A-Z]{1,3})(\$?)(\d{1,7})(?![0-9A-Za-z_])/g,
      (m, pre, col, dollar, num) => {
        const n = parseInt(num, 10);
        if (n >= atRow) return pre + col + dollar + (n + count);
        return m;
      }
    );
  };

  /* ------------------------------------------------------------------
   * workbook.xml / rels
   * ---------------------------------------------------------------- */
  XIO.readWorkbook = function (parts) {
    const xml = XIO.getXml(parts, 'xl/workbook.xml') || '';
    const relsXml = XIO.getXml(parts, 'xl/_rels/workbook.xml.rels') || '';
    const relMap = {};
    const rre = /<Relationship\b([^>]*?)\/?>/g;
    let m;
    while ((m = rre.exec(relsXml))) {
      const a = XIO.attrs(m[1]);
      if (a.Id) relMap[a.Id] = a.Target;
    }
    const sheets = [];
    const sre = /<sheet\b([^>]*?)\/?>/g;
    while ((m = sre.exec(xml))) {
      const a = XIO.attrs(m[1]);
      const rid = a['r:id'];
      let target = relMap[rid] || '';
      if (target.startsWith('/')) target = target.slice(1);
      else target = 'xl/' + target.replace(/^\.\//, '');
      sheets.push({ name: a.name, rid, target, state: a.state || 'visible' });
    }
    const date1904 = /<workbookPr[^>]*date1904="(1|true)"/.test(xml);
    return { xml, relsXml, relMap, sheets, date1904 };
  };

  /** Найти файл листа по имени (или по индексу) */
  XIO.findSheet = function (wb, nameOrIndex) {
    if (typeof nameOrIndex === 'number') return wb.sheets[nameOrIndex];
    const n = String(nameOrIndex || '').trim().toLowerCase();
    return (
      wb.sheets.find((s) => s.name.trim().toLowerCase() === n) ||
      wb.sheets.find((s) => s.name.trim().toLowerCase().includes(n)) ||
      null
    );
  };

  /* ------------------------------------------------------------------
   * Изображения листа (только чтение, для импорта в приложение)
   * ---------------------------------------------------------------- */
  XIO.EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/jpg': 'jpg', 'image/gif': 'gif' };
  XIO.MIME_BY_EXT = { png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', gif: 'image/gif' };

  XIO.sheetImages = function (parts, sheet) {
    const out = [];
    const base = sheet.target.replace(/[^/]+$/, '');
    const relPath = base + '_rels/' + sheet.target.split('/').pop() + '.rels';
    const relsXml = XIO.getXml(parts, relPath);
    if (!relsXml) return out;
    const drawRel = {};
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const a = XIO.attrs(m[1]);
      if (/\/drawing$/.test(a.Type || '')) drawRel[a.Id] = a.Target;
    }
    /** Разрешить относительный путь OPC от базового каталога */
    const resolve = (baseDir, target) => {
      if (target.startsWith('/')) return target.slice(1);
      const stack = baseDir.split('/').filter((s) => s && s !== '.');
      for (const seg of target.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') stack.pop();
        else stack.push(seg);
      }
      return stack.join('/');
    };
    for (const drTarget of Object.values(drawRel)) {
      const dp = resolve(base, drTarget);
      const dxml = XIO.getXml(parts, dp);
      if (!dxml) continue;
      const dbase = dp.replace(/[^/]+$/, '');
      const drelsXml = XIO.getXml(parts, dbase + '_rels/' + dp.split('/').pop() + '.rels') || '';
      const imgRel = {};
      for (const m of drelsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
        const a = XIO.attrs(m[1]);
        if (/\/image$/.test(a.Type || '')) imgRel[a.Id] = a.Target;
      }
      const ancRe = /<xdr:twoCellAnchor\b[^>]*>[\s\S]*?<\/xdr:twoCellAnchor>|<xdr:oneCellAnchor\b[^>]*>[\s\S]*?<\/xdr:oneCellAnchor>/g;
      let am;
      let seq = 0;
      while ((am = ancRe.exec(dxml))) {
        const anc = am[0];
        const blip = anc.match(/<a:blip\b[^>]*r:embed="([^"]+)"/);
        if (!blip) continue;
        const target = imgRel[blip[1]];
        if (!target) continue;
        const ip = resolve(dbase, target);
        const bytes = parts.get(ip);
        if (!bytes) continue;
        const g = (tag) => {
          const mm = anc.match(new RegExp('<xdr:' + tag + '>([\\s\\S]*?)</xdr:' + tag + '>'));
          if (!mm) return null;
          const c = mm[1].match(/<xdr:col>(\d+)<\/xdr:col>/);
          const cOff = mm[1].match(/<xdr:colOff>(\d+)<\/xdr:colOff>/);
          const r = mm[1].match(/<xdr:row>(\d+)<\/xdr:row>/);
          const rOff = mm[1].match(/<xdr:rowOff>(\d+)<\/xdr:rowOff>/);
          return {
            col: c ? parseInt(c[1], 10) : 0,
            colOff: cOff ? parseInt(cOff[1], 10) : 0,
            row: r ? parseInt(r[1], 10) : 0,
            rowOff: rOff ? parseInt(rOff[1], 10) : 0,
          };
        };
        const from = g('from');
        const to = g('to');
        const ext = ip.split('.').pop().toLowerCase();
        out.push({
          index: seq++,
          path: ip,
          ext,
          mime: XIO.MIME_BY_EXT[ext] || 'image/' + ext,
          bytes,
          from,
          to,
          editAs: (anc.match(/editAs="([^"]+)"/) || [])[1] || 'oneCell',
          anchorXml: anc,
        });
      }
    }
    out.sort((a, b) => a.from.row - b.from.row || a.from.col - b.from.col);
    return out;
  };

  /* ------------------------------------------------------------------
   * Утилиты
   * ---------------------------------------------------------------- */
  XIO.bytesToBase64 = function (bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  };

  XIO.base64ToBytes = function (b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  };

  /** Excel serial date <-> JS Date (с учётом 1904) */
  XIO.serialToDate = function (n, date1904) {
    if (n === null || n === undefined || n === '') return null;
    const v = Number(n);
    if (!isFinite(v)) return null;
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    return new Date(base + Math.round(v * 86400000));
  };
  XIO.dateToSerial = function (d, date1904) {
    if (!d) return null;
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    const u = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
    return Math.round((u - base) / 86400000);
  };

  XIO.fmtDate = function (d) {
    if (!d) return '';
    const p = (x) => String(x).padStart(2, '0');
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear();
  };

  XIO.parseDateStr = function (s) {
    if (!s) return null;
    s = String(s).trim();
    let m = s.match(/^(\d{1,2})[.\/\-](\d{1,2})[.\/\-](\d{4})$/);
    if (m) return new Date(+m[3], +m[2] - 1, +m[1]);
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  };

  /** Нормализация текста ячейки: убираем \r, лишние пробелы по краям */
  XIO.cleanText = function (s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/\r\n?/g, '\n');
  };

  /** Первые N слов — для краткого заголовка */
  XIO.shortTitle = function (s, words) {
    const parts = String(s || '').replace(/\s+/g, ' ').trim().split(' ');
    return parts.slice(0, words || 8).join(' ');
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.XIO = XIO;
  if (typeof module !== 'undefined' && module.exports) module.exports = XIO;
})(this);