/**
 * checklist.js — разбор и запись чек-листа.
 * Работает на уровне XML, поэтому «шапка с индексами» и все стили
 * остаются ровно такими, какими были.
 */
(function (global) {
  'use strict';
  const CL = {};

  const SKIP_SECTIONS = /^(результат проверки зоны|точки, параметры контроля|результаты|итоги)/i;
  const HEAD_SECTIONS = /^требования\s+(пб|пожарн|охраны)/i;

  function norm(s) {
    return String(s || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
  CL.norm = norm;

  function isNumberish(v) {
    if (v === null || v === undefined || v === '') return false;
    const n = Number(String(v).replace(',', '.'));
    return isFinite(n) && /^-?\d+([.,]\d+)?$/.test(String(v).trim());
  }

  /** Значение ячейки в виде строки/числа (по уже прочитанным cells+sst) */
  function cellValue(c, sst) {
    if (!c) return null;
    if (c.t === 's') {
      const idx = parseInt(c.v, 10);
      return isNaN(idx) ? '' : sst[idx] !== undefined ? sst[idx] : '';
    }
    if (c.t === 'inlineStr') return c.is !== null ? c.is : c.v;
    if (c.t === 'str') return c.v === null ? '' : c.v;
    if (c.t === 'b') return c.v === '1';
    if (c.v === null || c.v === undefined) return null;
    return isNumberish(c.v) ? Number(String(c.v).replace(',', '.')) : c.v;
  }
  CL.cellValue = cellValue;

  /* ==============================================================
   * РАЗБОР
   * ============================================================ */
  CL.parse = function (parts, opts) {
    opts = opts || {};
    const wb = XIO.readWorkbook(parts);
    const sst = XIO.readSharedStrings(XIO.getXml(parts, 'xl/sharedStrings.xml'));

    // --- лист бланка оценки ---
    let sheet = null;
    for (const s of wb.sheets) {
      const x = XIO.getXml(parts, s.target) || '';
      if (/Точки, параметры контроля/i.test(x) || /Результат проверки зоны/i.test(x)) {
        sheet = s;
        break;
      }
    }
    if (!sheet) sheet = wb.sheets[0];
    const sheetXml = XIO.getXml(parts, sheet.target) || '';

    const rows = XIO.parseRows(sheetXml);
    const cellMap = new Map(); // "R:C" -> {value, cell}
    const rowInfo = new Map(); // r -> {cells, attrs, idx}
    const maxCol = { v: 8 };
    rows.forEach((r, i) => {
      const cells = XIO.parseCells(r.body);
      const byCol = new Map();
      for (const c of cells) {
        const cn = XIO.colToNum(c.ref);
        byCol.set(cn, c);
        if (cn > maxCol.v) maxCol.v = cn;
      }
      rowInfo.set(r.num, { cells: byCol, attrs: r.attrs, idx: i });
    });
    const val = (row, col) => {
      const ri = rowInfo.get(row);
      if (!ri) return null;
      return cellValue(ri.cells.get(col), sst);
    };

    // --- шапка ---
    const head = {};
    // код/дата/версия — ищем по метка-значение (B1..D2, как в образце)
    head.code = norm(val(2, 2) || '');
    head.company = norm(val(3, 1) || '');
    head.source = norm(val(3, 4) || '');
    head.createdSerial = val(2, 3);
    head.version = val(2, 4);
    head.modifiedSerial = val(2, 5);
    head.developedBy = norm(val(2, 7) || '');

    // площадка/участок
    for (let r = 1; r <= 14; r++) {
      const v = norm(val(r, 1));
      if (/^Площадка/i.test(v)) head.site = v;
      if (!head.areaTitle && v.length > 8 && /участ|территор|склад/i.test(v) && !/^(Площадка|Дата|Члены|Представитель|Итоговая)/i.test(v)) {
        head.areaTitle = v;
      }
    }
    head.auditDateSerial = val(11, 6);
    if (head.auditDateSerial === null) head.auditDateSerial = val(11, 5);
    head.commission = norm(val(12, 6) || '');
    head.representative = norm(val(13, 6) || '');

    // --- заголовки таблицы и итоговые метки ---
    let headerRow = 0;
    let scoreCol = 6;
    let docCol = 5;
    let commentCol = 7;
    let scoreLabelRow = 0;
    let resultRow = 0;
    let legendRow = 0;
    let commentsRow = 0;
    let scoreFormula = null;
    let maxDataRow = 0;

    for (const r of rows) {
      const nums = r.num;
      let a = norm(val(nums, 1));
      const joined = [1, 2, 3, 4, 5, 6, 7, 8].map((c) => norm(val(nums, c))).join(' | ');
      if (!headerRow && /Ссылка на документ/i.test(joined) && /Баллы/i.test(joined)) {
        headerRow = nums;
        const ri = rowInfo.get(nums);
        for (const [cn, c] of ri.cells) {
          const t = norm(cellValue(c, sst));
          if (/^Ссылка на документ/i.test(t)) docCol = cn;
          if (/^Баллы/i.test(t)) scoreCol = cn;
          if (/^Комментарии/i.test(t)) commentCol = cn;
        }
      }
      if (!scoreLabelRow && /^Оценка$/i.test(a)) scoreLabelRow = nums;
      if (!resultRow && /^Результат проверки зоны/i.test(a)) resultRow = nums;
      if (!legendRow && /^3\s*[-–—]\s*соответствие/i.test(a)) legendRow = nums;
      if (!commentsRow && /^Комментарии к результатам/i.test(a)) commentsRow = nums;
      if (/^\d+$/.test(a) && nums > (headerRow || 0)) maxDataRow = Math.max(maxDataRow, nums);
    }

    // формула итоговой оценки
    if (scoreLabelRow) {
      const ri = rowInfo.get(scoreLabelRow);
      if (ri) {
        for (const c of ri.cells.values()) {
          if (c.f) {
            scoreFormula = { ref: c.ref, f: c.f, s: c.s };
            break;
          }
        }
      }
    }
    // итоговая оценка в шапке (F14 = H72)
    let headScore = null;
    for (let r = 10; r <= 15; r++) {
      const ri = rowInfo.get(r);
      if (!ri) continue;
      for (const c of ri.cells.values()) {
        if (c.f && XIO.colToNum(c.ref) === (scoreCol === 6 ? 6 : scoreCol) && /^[A-Z]+\d+$/.test(c.f)) {
          headScore = { ref: c.ref, s: c.s };
        }
      }
    }
    // описание участка в шапке — если не нашли, берём из второй строки листа
    if (!head.areaTitle) {
      for (let r = 6; r <= 12; r++) {
        for (let c = 1; c <= 3; c++) {
          const v = norm(val(r, c));
          if (/участ|территор|склад/i.test(v) && v.length > 8) { head.areaTitle = v; break; }
        }
        if (head.areaTitle) break;
      }
    }

    if (!headerRow) {
      // не смогли распознать структуру
      throw new Error('Не удалось распознать структуру чек-листа (нет строки заголовка «Баллы»).');
    }

    // --- элементы и секции ---
    const sections = [];
    const items = [];
    let curSection = null;
    const rowHist = [];
    let maxItemNum = 0;
    for (const r of rows) {
      const n = r.num;
      if (n <= headerRow) continue;
      if (scoreLabelRow && n >= scoreLabelRow) break;
      const a = norm(val(n, 1));
      const b = norm(val(n, 2));
      const d = norm(val(n, 5));
      const sv = val(n, scoreCol);
      const cm = norm(val(n, commentCol));
      const isEmpty = (sv === null || sv === '') && !d && !cm;

      // Строка-заголовок секции: текст в колонке A (или B), без номера,
      // без балла, без ссылки, без комментария.
      const aIsNum = /^\d+$/.test(a);
      if (!aIsNum && isEmpty && (a || b)) {
        const title = a || b;
        if (SKIP_SECTIONS.test(title)) { curSection = null; continue; }
        curSection = {
          title: title,
          kind: HEAD_SECTIONS.test(title) ? 'head' : 'section',
          row: n,
          items: [],
        };
        sections.push(curSection);
        continue;
      }
      if (aIsNum) {
        if (!curSection) {
          curSection = { title: '', kind: 'section', row: n, items: [] };
          sections.push(curSection);
        }
        const it = {
          row: n,
          label: a,
          num: parseInt(a, 10),
          text: b || '',
          doc: d,
          score: sv === null || sv === '' ? null : Number(String(sv).replace(',', '.')),
          textStyle: (rowInfo.get(n).cells.get(2) || {}).s,
          comment: cm,
        };
        if (!it.text && it.score === null) {
          // «пустая заготовка» под запись — не выводим как полноценный пункт,
          // но запоминаем номер, чтобы не терять нумерацию
          maxItemNum = Math.max(maxItemNum, it.num);
          continue;
        }
        it.isBlank = !it.text;
        maxItemNum = Math.max(maxItemNum, it.num);
        items.push(it);
        curSection.items.push(it);
        rowHist.push({ row: n, textStyle: it.textStyle, score: it.score });
        continue;
      }
      // строка без номера и без текста — служебная, пропускаем
    }
    // убираем пустые секции
    for (let i = sections.length - 1; i >= 0; i--) {
      if (!sections[i].items.length) sections.splice(i, 1);
    }

    // стили: самый частый и «несоответствие»
    const stCount = {};
    for (const h of rowHist) stCount[h.textStyle] = (stCount[h.textStyle] || 0) + 1;
    const commonStyle = Object.keys(stCount).sort((a, b) => stCount[b] - stCount[a])[0];
    const zeroStyle = (rowHist.find((h) => h.score === 0) || {}).textStyle;

    // --- общий комментарий ---
    let generalComment = '';
    const generalCells = [];
    if (commentsRow) {
      for (let r = commentsRow + 1; r <= commentsRow + 12; r++) {
        const v = val(r, 1);
        if (v !== null && norm(v) !== '') {
          generalComment += (generalComment ? '\n' : '') + String(v).replace(/\r\n?/g, '\n');
          generalCells.push({ row: r, col: 1 });
        }
      }
    }

    // --- первая линия на фото: с какого ряда можно класть фото ---
    const arrRow1 = rows.length ? Math.max.apply(null, rows.map((r) => r.num)) + 1 : 40;

    const result = {
      kind: 'checklist',
      fileName: opts.fileName || '',
      code: head.code,
      name: head.areaTitle || sheet.name,
      site: head.site,
      source: head.source,
      version: head.version,
      developedBy: head.developedBy,
      createdSerial: head.createdSerial,
      modifiedSerial: head.modifiedSerial,
      date1904: wb.date1904,
      auditDateSerial: head.auditDateSerial,
      commission: head.commission,
      representative: head.representative,
      sections: sections,
      items: items,
      generalComment: generalComment,
      meta: {
        sheetName: sheet.name,
        sheetTarget: sheet.target,
        headerRow: headerRow,
        scoreCol: scoreCol,
        docCol: docCol,
        commentCol: commentCol,
        scoreLabelRow: scoreLabelRow,
        resultRow: resultRow,
        legendRow: legendRow,
        commentsRow: commentsRow,
        scoreFormula: scoreFormula,
        headScore: headScore,
        commonStyle: commonStyle,
        zeroStyle: zeroStyle || commonStyle,
        generalCells: generalCells,
        photoRowStart: arrRow1,
        maxCol: maxCol.v,
      },
    };

    // --- лист «Мероприятия по результатам» ---
    result.actions = CL.parseActions(parts, wb, sst, rows, rowInfo, val);

    // --- лист «Фото несоответствий» ---
    result.photos = CL.parsePhotos(parts, wb, sst);

    return result;
  };

  /* ==============================================================
   * Лист мероприятий — читаем, чтобы сохранить в приложении и в файле
   * ============================================================ */
  CL.parseActions = function (parts, wb, sst, rows, rowInfo, val) {
    const sh = wb.sheets.find((s) => /Мероприятия/i.test(s.name)) || wb.sheets[1];
    if (!sh) return [];
    const xml = XIO.getXml(parts, sh.target) || '';
    const rws = XIO.parseRows(xml);
    const localVal = (row, col) => {
      const r = rws.find((x) => x.num === row);
      if (!r) return null;
      for (const c of XIO.parseCells(r.body)) {
        if (XIO.colToNum(c.ref) === col) return cellValue(c, sst);
      }
      return null;
    };
    let headerRow = 0;
    for (const r of rws) {
      const joined = [1, 2, 4, 5, 6].map((c) => norm(localVal(r.num, c))).join('|');
      if (/Задача\/проблема/i.test(joined)) { headerRow = r.num; break; }
    }
    if (!headerRow) return [];
    const out = [];
    for (const r of rws) {
      if (r.num <= headerRow) continue;
      const num = norm(localVal(r.num, 1));
      const task = norm(localVal(r.num, 2));
      if (!num && !task) continue;
      out.push({
        row: r.num,
        num: num,
        task: String(localVal(r.num, 2) || '').replace(/\r\n?/g, '\n'),
        owner: norm(localVal(r.num, 4) || ''),
        dueSerial: localVal(r.num, 5),
        status: norm(localVal(r.num, 6) || ''),
      });
    }
    CL.actionsMeta = { sheetName: sh.name, sheetTarget: sh.target, headerRow };
    return out;
  };

  /* ==============================================================
   * Лист фото — только для импорта (в приложение), в файл не пишем
   * ============================================================ */
  CL.parsePhotos = function (parts, wb, sst) {
    const sh = wb.sheets.find((s) => /Фото/i.test(s.name)) || wb.sheets[2];
    if (!sh) return [];
    const out = [];
    try {
      const imgs = XIO.sheetImages(parts, sh);
      if (imgs.length) {
        for (const im of imgs) {
          out.push({
            dataUrl: 'data:' + im.mime + ';base64,' + XIO.bytesToBase64(im.bytes),
            caption: '',
          });
        }
      }
      // подписи — из текста листа (короткие строки), для информации
      const xml = XIO.getXml(parts, sh.target) || '';
      const caps = [];
      for (const r of XIO.parseRows(xml)) {
        for (const c of XIO.parseCells(r.body)) {
          const v = norm(cellValue(c, sst));
          if (v && v.length > 12 && v.length < 400) caps.push(v);
        }
      }
      out.forEach((o, i) => { o.caption = caps[i] || ''; });
    } catch (e) {
      console.warn('parse photos:', e);
    }
    return out;
  };

  /**
   * Определить тип файла: 'summary' (итоговая таблица ПУ-СК-ТБ-092)
   * или 'checklist' (бланк оценки).
   *
   * ВАЖНО: текст ячеек лежит в sharedStrings, а в XML листа — только
   * числовые индексы, поэтому искать заголовок регуляркой по XML нельзя.
   * Читаем значения ячеек по-настоящему.
   */
  CL.detect = function (parts) {
    const wb = XIO.readWorkbook(parts);
    const sst = XIO.readSharedStrings(XIO.getXml(parts, 'xl/sharedStrings.xml'));
    const texts = [];
    for (const sh of wb.sheets) {
      const xml = XIO.getXml(parts, sh.target) || '';
      for (const row of XIO.parseRows(xml)) {
        for (const c of XIO.parseCells(row.body)) {
          const v = cellValue(c, sst);
          if (typeof v === 'string' && v.length > 3) texts.push(v);
        }
      }
    }
    const all = texts.join('\n');
    const has = (re) => re.test(all);

    // Признаки чек-листа: строка заголовка таблицы и легенда оценки
    if (has(/Баллы/i) && has(/Ссылка на документ/i)) return 'checklist';
    // Признаки итоговой таблицы: титул, KPI-сетка, итоговые колонки
    if (has(/РЕЗУЛЬТАТЫ\s+РАСШИРЕННЫХ/i) || (has(/Дата аудита/i) && has(/квартал/i))) return 'summary';

    // нечего сопоставить — считаем чек-листом (дадим понятную ошибку дальше)
    return 'checklist';
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.CL = CL;
  if (typeof module !== 'undefined' && module.exports) module.exports = CL;
})(this);
