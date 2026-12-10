/**
 * summary.js — итоговая таблица (ПУ-СК-ТБ-092).
 *
 * Формат сохраняется как и в чек-листах: берём файл-шаблон и меняем только
 * нужные клетки. Формулы средних и строки-итоги пересчитываются под новые
 * диапазоны, номера строк правятся автоматически. Диаграммы и оформление
 * не трогаются вовсе (их части копируются побайтово).
 *
 * Структура листа (по образцу):
 *   1) шапка (код/версия/исходный документ)      строки 1..4
 *   2) KPI-блок (участки × месяцы)               строки 9..16: месяцы, даты, данные, «ср. за мес.»
 *   3) счётчик «ниже/выше 85 %»                  строки 18..19
 *   4) блок «сырые» значения 1-го аудита         строки 23..26
 *   5) блок «сырые» значения 2-го аудита         строки 33..36
 */
(function (global) {
  'use strict';
  const SM = {};

  const MONTH_ABBR = ['янв.', 'февр.', 'март', 'апр.', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

  SM.MONTH_ABBR = MONTH_ABBR;

  function norm(s) {
    return String(s === null || s === undefined ? '' : s).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }
  SM.norm = norm;

  function num(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string' && /^-?\d+([.,]\d+)?$/.test(v.trim())) return parseFloat(v.replace(',', '.'));
    return null;
  }

  /* ==============================================================
   * РАЗБОР
   * ============================================================ */
  SM.parse = function (parts, opts) {
    opts = opts || {};
    const wb = XIO.readWorkbook(parts);
    const sheet = wb.sheets[0];
    const xml = XIO.getXml(parts, sheet.target) || '';
    const sst = XIO.readSharedStrings(XIO.getXml(parts, 'xl/sharedStrings.xml'));
    const styleMap = XIO.readStyleFormats(parts);
    const rows = XIO.parseRows(xml);
    const rowMap = new Map(rows.map((r) => [r.num, r]));
    const cellAt = (row, col) => {
      const r = rowMap.get(row);
      if (!r) return null;
      for (const c of XIO.parseCells(r.body)) {
        if (XIO.colToNum(c.ref) === col) return c;
      }
      return null;
    };
    const val = (row, col) => CL.cellValue(cellAt(row, col), sst);
    const isDateCell = (row, col) => {
      const c = cellAt(row, col);
      return !!(c && XIO.isDateStyle(styleMap, c.s));
    };
    const stylesAt = (row) => {
      const out = {};
      const r = rowMap.get(row);
      if (!r) return out;
      for (const c of XIO.parseCells(r.body)) out[XIO.colToNum(c.ref)] = c.s;
      return out;
    };

    const maxRow = rows.length ? Math.max.apply(null, rows.map((r) => r.num)) : 50;

    /* ------------------------------------------------------------------
     * 1. Две полосы месяцев.
     *    В образце шапки полос две:
     *      • детализация — по каждой дате аудита (B..P, слева);
     *      • KPI — 12 месяцев (AC..AN, справа), над ней «Итого :» (AB).
     *    Ориентир, который не зависит от смещений: колонка «Итого :».
     * ---------------------------------------------------------------- */
    let totalHeaderCol = 0;
    let totalHeaderRow = 0;
    for (const r of rows) {
      for (const c of XIO.parseCells(r.body)) {
        if (/^итого\s*:?$/i.test(norm(CL.cellValue(c, sst)))) {
          totalHeaderCol = XIO.colToNum(c.ref);
          totalHeaderRow = r.num;
          break;
        }
      }
      if (totalHeaderCol) break;
    }
    if (!totalHeaderCol) throw new Error('В итоговой таблице не найдена колонка «Итого :».');

    /* ------------------------------------------------------------------
     * Строка-полоса KPI-месяцев.
     * Признак, по которому не ошибиться: непосредственно перед первым
     * месяцем стоит год («2026»), а месяцы идут подряд («янв», «февр», …).
     * Слева (B..P) — полоса дат аудита, где месяцам предшествует
     * «Дата аудита», поэтому она отсекается.
     * ---------------------------------------------------------------- */
    let kpiMonthRow = 0;
    let kpiFirstCol = 0;
    let kpiLastCol = 0;
    {
      const monthRe = /^(янв|фев|мар|апр|май|июн|июл|авг|сен|окт|ноя|дек)/i;
      for (let r = 1; r <= rows.length && !kpiMonthRow; r++) {
        const rec = rowMap.get(r);
        if (!rec) continue;
        const cells = XIO.parseCells(rec.body)
          .map((c) => ({ n: XIO.colToNum(c.ref), t: norm(CL.cellValue(c, sst)) }))
          .filter((x) => x.t)
          .sort((a, b) => a.n - b.n);
        // ищем пару «год, затем месяц»
        for (let i = 0; i + 1 < cells.length; i++) {
          if (!/^(20\d\d)$/.test(cells[i].t)) continue;
          if (!monthRe.test(cells[i + 1].t)) continue;
          // собираем подряд идущие месяцы
          const band = [];
          for (let j = i + 1; j < cells.length; j++) {
            if (!monthRe.test(cells[j].t)) break;
            band.push(cells[j].n);
          }
          if (band.length >= 6) {
            kpiMonthRow = r;
            kpiFirstCol = band[0];
            kpiLastCol = band[band.length - 1];
            break;
          }
        }
      }
    }
    // если год слева не найден (другой вариант шапки) — берём полосу,
    // стоящую вплотную слева от «Итого» и дающееся на 12 месяцев
    if (!kpiMonthRow) {
      for (let r = 1; r <= rows.length && !kpiMonthRow; r++) {
        const rec = rowMap.get(r);
        if (!rec) continue;
        const band = XIO.parseCells(rec.body)
          .map((c) => ({ n: XIO.colToNum(c.ref), t: norm(CL.cellValue(c, sst)) }))
          .filter((x) => x.t && x.n < totalHeaderCol && /^(янв|фев|мар|апр|май|июн|июл|авг|сен|окт|ноя|дек)/i.test(x.t))
          .map((x) => x.n)
          .sort((a, b) => a - b);
        if (band.length >= 6) {
          kpiMonthRow = r;
          kpiFirstCol = band[0];
          kpiLastCol = band[band.length - 1];
        }
      }
    }
    if (!kpiMonthRow) throw new Error('В итоговой таблице не найдена полоса месяцев KPI.');

    // В образце ДВЕ такие полосы: слева (B..P, детализация по датам аудита)
    // и справа (AC..AN, KPI по месяцам). Правую отличаем по ИТОГОВЫМ
    // заголовкам («Ср., год», «1 квартал») — они есть только у KPI.
    // Заголовки итогов могут стоять в этой же строке, что и месяцы,
    // либо строкой ниже/выше, поэтому проверяем окно ±2 строки.
    {
      const monthRe = /^(янв|фев|мар|апр|май|июн|июл|авг|сен|окт|ноя|дек)/i;
      const cellsOf = (r) => {
        const rec = rowMap.get(r);
        if (!rec) return [];
        return XIO.parseCells(rec.body)
          .map((c) => ({ n: XIO.colToNum(c.ref), t: norm(CL.cellValue(c, sst)) }))
          .filter((x) => x.t)
          .sort((a, b) => a.n - b.n);
      };
      // строки, где есть итоговые заголовки
      const totalsRows = [];
      for (let r = 1; r <= rows.length; r++) {
        for (const x of cellsOf(r)) {
          if (x.n > totalHeaderCol && (/квартал/i.test(x.t) || (/^ср/i.test(x.t) && !/квартал/i.test(x.t)))) {
            totalsRows.push(r);
            break;
          }
        }
      }
      const bestBand = (r) => {
        const cells = cellsOf(r);
        let band = [];
        for (let bi = 0; bi < cells.length; bi++) {
          if (!monthRe.test(cells[bi].t)) continue;
          // месяцы KPI стоят ПРАВЕЕ колонки-года («2026»), которая сама обычно
          // стоит вплотную к «Итого :». Поэтому ограничение «левее Итого»
          // применяем только к полосе детализации, а здесь ищем всё правее года.
          const b = [];
          for (let bj = bi; bj < cells.length; bj++) {
            if (!monthRe.test(cells[bj].t)) break;
            b.push(cells[bj].n);
          }
          if (b.length > band.length) band = b;
        }
        return band;
      };
      let best = null;
      for (const tr of totalsRows) {
        for (let d = -2; d <= 2; d++) {
          const r = tr + d;
          if (r < 1) continue;
          const band = bestBand(r);
          if (band.length < 6) continue;
          // ближайшая к «Итого» полоса (по правому краю) — это KPI-полоса
          const edge = band[band.length - 1];
          if (!best || edge > best.edge) best = { r, band, edge };
        }
      }
      if (best) {
        kpiMonthRow = best.r;
        kpiFirstCol = best.band[0];
        kpiLastCol = best.band[best.band.length - 1];
      }
    }

    // колонки и названия месяцев KPI
    const monthCols = [];
    const monthNames = [];
    const monthExtraCols = [];
    {
      const rec = rowMap.get(kpiMonthRow);
      const cells = XIO.parseCells(rec.body);
      // склейки строки месяцев (янв. = B:C, февр. = D:E …)
      const mergeEnd = {};
      const blocks = xml.match(/<mergeCells\b[^>]*>([\s\S]*?)<\/mergeCells>/);
      if (blocks) {
        for (const m of blocks[1].matchAll(/<mergeCell ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g)) {
          if (parseInt(m[4], 10) === kpiMonthRow && parseInt(m[2], 10) === kpiMonthRow) {
            mergeEnd[XIO.colToNum(m[1])] = XIO.colToNum(m[3]);
          }
        }
      }
      for (let c = kpiFirstCol; c <= kpiLastCol; c++) {
        const cc = cells.find((x) => XIO.colToNum(x.ref) === c);
        const t = cc ? norm(CL.cellValue(cc, sst)) : '';
        if (!t) continue;
        monthCols.push(c);
        monthNames.push(t);
        const ex = mergeEnd[c];
        if (ex && ex > c) {
          // вторая колонка склейки — куда писать «пусто» при сдвиге
          for (let k = c + 1; k <= ex; k++) monthExtraCols.push(k);
        }
      }
    }
    const monthColCount = monthCols.length;
    const kpiCol = totalHeaderCol;

    /* ------------------------------------------------------------------
     * 2. Итоговые колонки «Ср., год / за 1 квартал / за 2 квартал»
     *    ищутся по заголовкам правее вертикали «Итого».
     * ---------------------------------------------------------------- */
    const totalsCols = {};
    {
      // заголовки итогов могут лежать в строке месяцев или рядом с ней
      for (let d = 0; d <= 2 && !(totalsCols.year && totalsCols.q1 && totalsCols.q2); d++) {
        for (const r of [kpiMonthRow + d, kpiMonthRow - d]) {
          const rec = rowMap.get(r);
          if (!rec) continue;
          for (const c of XIO.parseCells(rec.body)) {
            const n = XIO.colToNum(c.ref);
            if (n <= totalHeaderCol) continue;
            const t = norm(CL.cellValue(c, sst));
            if (!t) continue;
            if (!totalsCols.year && /ср/i.test(t) && !/квартал/i.test(t)) totalsCols.year = n;
            else if (!totalsCols.q1 && /1\s*квартал/i.test(t)) totalsCols.q1 = n;
            else if (!totalsCols.q2 && /2\s*квартал/i.test(t)) totalsCols.q2 = n;
            else if (!totalsCols.q3 && /3\s*квартал/i.test(t)) totalsCols.q3 = n;
            else if (!totalsCols.q4 && /4\s*квартал/i.test(t)) totalsCols.q4 = n;
          }
        }
      }
    }
    if (!totalsCols.year) totalsCols.year = totalHeaderCol + 13;
    if (!totalsCols.q1) totalsCols.q1 = totalsCols.year + 1;
    if (!totalsCols.q2) totalsCols.q2 = totalsCols.q1 + 1;

    /* ------------------------------------------------------------------
     * 3. Строки дат KPI и «ср. за мес.»
     * ---------------------------------------------------------------- */
    // Строка дат: в образце названия месяцев и даты аудита лежат В ОДНОЙ
    // строке (AC9 «янв» и AC14 — дата). Поэтому дату ищем и в самой строке
    // месяцев, а не только под ней.
    let kpiDateRow = 0;
    for (let r = kpiMonthRow - 1; r <= kpiMonthRow + 3 && !kpiDateRow; r++) {
      if (r < 1) continue;
      if (isDateCell(r, kpiFirstCol) || isDateCell(r, kpiFirstCol + 1)) kpiDateRow = r;
    }
    // последний резерв: любая строка с числами в формате даты в полосе месяцев
    if (!kpiDateRow) {
      for (let r = 1; r <= rows.length && !kpiDateRow; r++) {
        if (isDateCell(r, kpiFirstCol) && r !== kpiMonthRow + 1) {
          const v = num(val(r, kpiFirstCol));
          if (v !== null && v > 30000 && v < 80000) kpiDateRow = r;
        }
      }
    }
    // строки участков: подпись в колонке «Итого»
    const kpiRows = [];
    for (let r = Math.max(kpiMonthRow, totalHeaderRow) + 1; r <= Math.max(kpiMonthRow, totalHeaderRow) + 16; r++) {
      const rec = rowMap.get(r);
      if (!rec) continue;
      const label = norm(val(r, kpiCol));
      if (!label) continue;
      if (/^ср\.|^итог|^выше|^ниже/i.test(label)) continue;
      if (/^20\d\d$/.test(label)) continue;
      kpiRows.push({ row: r, label });
    }
    const kpiDataRow = kpiRows.length ? kpiRows[0].row : (kpiDateRow || kpiMonthRow) + 1;
    // Строка «ср. за мес.» именно KPI-блока — ищем по подписи в колонке kpiCol
    // (в колонке A бывают «ср. за мес.» других блоков-детализаций).
    let kpiAvgRow = 0;
    for (let r = kpiDataRow; r <= kpiDataRow + 24 && !kpiAvgRow; r++) {
      if (/^ср\.\s*за мес/i.test(norm(val(r, kpiCol)))) kpiAvgRow = r;
    }


    /* ---------- 4. данные участков ---------- */
    const areas = [];
    for (const kr of kpiRows) {
      const months = {};
      for (let i = 0; i < monthColCount; i++) {
        const v = num(val(kr.row, monthCols[i]));
        if (v !== null) months[i] = v;
      }
      areas.push({ key: null, label: kr.label, row: kr.row, months });
    }

    /* ---------- 5. блоки «сырых» данных (детализация по аудитам) ---------- */
    const rawBlocks = [];
    for (const r of rows) {
      if (r.num <= (kpiAvgRow || kpiDataRow)) continue;
      if (!/^дата аудита$/i.test(norm(val(r.num, 1)))) continue;
      let end = r.num + 1;
      while (end <= maxRow) {
        const a = norm(val(end, 1));
        if (/^дата аудита$/i.test(a)) break;
        if (/^ср\.\s*за мес/i.test(a)) { end++; break; }
        end++;
        if (end - r.num > 8) break;
      }
      // ширину детализации определяем по датам: последняя колонка с датой
      let lastCol = kpiFirstCol;
      for (let c = 2; c <= 60; c++) {
        if (num(val(r.num + 1, c)) !== null) lastCol = c;
      }
      const dates = [];
      for (let c = kpiFirstCol; c <= lastCol; c++) dates.push(num(val(r.num + 1, c)));
      const monthsRaw = [];
      for (let c = kpiFirstCol; c <= lastCol; c++) monthsRaw.push(norm(val(r.num, c)));
      const series = [];
      for (let rr = r.num + 2; rr < end; rr++) {
        const label = norm(val(rr, 1));
        if (!label || /^ср\./i.test(label)) continue;
        const values = [];
        for (let c = kpiFirstCol; c <= lastCol; c++) values.push(num(val(rr, c)));
        series.push({ label, row: rr, values });
      }
      rawBlocks.push({ monthRow: r.num, dateRow: r.num + 1, endRow: end, firstCol: kpiFirstCol, lastCol, dates, months: monthsRaw, series });
    }

    /* ---------- 6. заголовок/год ---------- */
    let title = '';
    let year = null;
    for (const r of rows) {
      for (const c of XIO.parseCells(r.body)) {
        const t = norm(CL.cellValue(c, sst));
        if (/РЕЗУЛЬТАТЫ\s+РАСШИРЕННЫХ/i.test(t)) {
          title = t;
          const y = t.match(/(20\d{2})/);
          if (y) year = parseInt(y[1], 10);
          break;
        }
      }
      if (title) break;
    }
    if (!year) {
      const v = num(val(kpiDataRow - 1, kpiFirstCol));
      if (v && v > 2000 && v < 2100) year = v;
    }

    /* ---------- 7. порог «ниже/выше 85 %» ---------- */
    let threshold = 85;
    for (const r of rows) {
      for (const c of XIO.parseCells(r.body)) {
        const t = norm(CL.cellValue(c, sst));
        const m = t.match(/(\d{2})\s*%/);
        if (m && /ниже|выше/i.test(t)) { threshold = parseInt(m[1], 10); break; }
      }
    }

    /* ---------- 8. даты аудитов KPI ---------- */
    const auditDates = [];
    if (kpiDateRow) {
      for (let i = 0; i < monthColCount; i++) {
        auditDates.push({ col: monthCols[i], serial: num(val(kpiDateRow, monthCols[i])) });
      }
    }

    return {
      kind: 'summary',
      fileName: opts.fileName || '',
      sheetName: sheet.name,
      sheetTarget: sheet.target,
      title,
      year: year || new Date().getFullYear(),
      threshold,
      areas,
      auditDates: auditDates.filter((d) => d.serial !== null),
      rawBlocks,
      meta: {
        totalHeaderCol,
        totalHeaderRow,
        kpiMonthRow,
        kpiDateRow,
        kpiAvgRow,
        kpiDataRow,
        kpiCol,
        kpiFirstCol,
        kpiLastCol,
        monthCols,
        monthExtraCols,
        monthCount: monthColCount,
        monthNames,
        totalsCols,
        kpiRows: kpiRows.map((k) => ({ row: k.row, label: k.label })),
        areaStyles: kpiRows.length ? stylesAt(kpiRows[0].row) : {},
        dateStyles: stylesAt(kpiDateRow || kpiMonthRow),
        monthHeaderStyles: stylesAt(kpiMonthRow),
      },
    };
  };

  /* ==============================================================
   * Сопоставление участка с чек-листом
   * ============================================================ */
  SM.matchArea = function (areas, auditName, auditCode) {
    const n = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
    const target = n(auditName);
    if (!target) return null;
    const tok = (s) => new Set(s.split(' ').filter((w) => w.length > 3 && !/^(участок|участка|склад|всех|среднее)$/.test(w)));
    const tt = tok(target);
    let best = null;
    let bestScore = 0;
    for (const a of areas) {
      const cand = n(a.label);
      if (cand && (target.includes(cand) || cand.includes(target))) return a;
      const ct = tok(cand);
      let common = 0;
      for (const w of tt) if (ct.has(w)) common++;
      const score = common / Math.max(tt.size, 1);
      if (score > bestScore) { bestScore = score; best = a; }
    }
    return bestScore >= 0.45 ? best : null;
  };

  /* ==============================================================
   * ЗАПИСЬ ИТОГОВОЙ ТАБЛИЦЫ
   * ============================================================== */

  /**
   * @param templateBytes содержимое шаблона (ArrayBuffer / Uint8Array)
   * @param data { areas: [{key, label, months: {monthIndex: percent}}],
   *               auditDates: [serial|null × 12] }
   */
  SM.exportSummary = async function (templateBytes, data, opts) {
    opts = opts || {};
    const origBuf =
      templateBytes instanceof ArrayBuffer
        ? templateBytes
        : templateBytes.buffer.slice(templateBytes.byteOffset, templateBytes.byteOffset + templateBytes.byteLength);
    const tpl = await XIO.openZip(origBuf);
    const parts = new Map(tpl.parts);
    const changed = new Map();

    const parsed = SM.parse(parts, {});
    const m = parsed.meta;
    const wb = XIO.readWorkbook(parts);
    const sheet = XIO.findSheet(wb, parsed.sheetTarget) || wb.sheets[0];
    let xml = XIO.getXml(parts, sheet.target);
    let rowMap = new Map(XIO.parseRows(xml).map((r) => [r.num, r]));
    const sst = XIO.readSharedStrings(XIO.getXml(parts, 'xl/sharedStrings.xml'));

    const cellAt = (row, col) => {
      const r = rowMap.get(row);
      if (!r) return null;
      for (const c of XIO.parseCells(r.body)) if (XIO.colToNum(c.ref) === col) return c;
      return null;
    };
    const styleAt = (row, col, fallback) => {
      const c = cellAt(row, col);
      return c && c.s !== undefined ? c.s : fallback;
    };

    const rowChanges = new Map();
    const addChange = (row, col, str) => {
      if (!rowChanges.has(row)) rowChanges.set(row, new Map());
      rowChanges.get(row).set(col, str);
    };
    const cellWithFormula = (row, col, formula, style) => {
      const s = style !== undefined && style !== null ? ' s="' + style + '"' : '';
      return '<c r="' + XIO.colLetter(col) + row + '"' + s + '><f>' + XIO.escape(formula) + '</f></c>';
    };

    /* ---- 0. строки участков: шаблонные + (при необходимости) новые ---- */
    const templateRows = m.kpiRows.map((k) => k.row);
    const rowStyleSrc = templateRows.length ? templateRows[templateRows.length - 1] : null;
    const need = data.areas.length;
    const extra = Math.max(0, need - templateRows.length);

    if (extra > 0 && rowStyleSrc) {
      const ins = SM._insertKpiRows(xml, m, rowStyleSrc, extra);
      xml = ins.xml;
      rowMap = new Map(XIO.parseRows(xml).map((r) => [r.num, r]));
      templateRows.push.apply(templateRows, ins.newRows);
      // ВАЖНО: строки ниже вставки сдвинулись — перечитываем координаты
      // («ср. за мес.» и даты), иначе формулы попадут не в ту строку.
      const shifted = SM._locateKpi(xml, m, sst);
      if (shifted) {
        if (shifted.kpiAvgRow) m.kpiAvgRow = shifted.kpiAvgRow;
        if (shifted.kpiDateRow) m.kpiDateRow = shifted.kpiDateRow;
      }
    }

    const activeRows = templateRows.slice(0, need);
    const staleRows = templateRows.slice(need);
    const yc = m.totalsCols.year;
    const q1 = m.totalsCols.q1;
    const q2 = m.totalsCols.q2;

    /* ---- 1. даты аудитов ---- */
    // ВНИМАНИЕ: в образце строка дат и строка названий месяцев — одна и та же
    // строка (AC9 «янв» стоит рядом с датой). Поэтому дату пишем только в
    // ячейку, где уже стоит дата, — иначе затрём название месяца.
    const dateRowNum = m.kpiDateRow || m.kpiMonthRow + 1;
    if (data.auditDates && data.auditDates.length && dateRowNum !== m.kpiMonthRow) {
      for (let i = 0; i < m.monthCols.length && i < data.auditDates.length; i++) {
        const col = m.monthCols[i];
        const serial = data.auditDates[i];
        const ex = cellAt(dateRowNum, col);
        const st = ex && ex.s !== undefined ? ex.s : undefined;
        if (serial === null || serial === undefined || serial === '') {
          if (ex && ex.v !== null) addChange(dateRowNum, col, EX.cellXml(XIO.colLetter(col) + dateRowNum, st, null));
        } else {
          addChange(dateRowNum, col, EX.cellXml(XIO.colLetter(col) + dateRowNum, st, Number(serial)));
        }
      }
    } else if (data.auditDates && data.auditDates.length && dateRowNum === m.kpiMonthRow) {
      // дата живёт в той же ячейке, что и месяц — её не перезаписываем
    }

    /* ---- 2. подпись + значения по месяцам + итоговые формулы ---- */
    const firstMonthCol = m.monthCols[0];
    const lastMonthCol = m.monthCols[m.monthCols.length - 1];

    for (let i = 0; i < activeRows.length; i++) {
      const row = activeRows[i];
      const area = data.areas[i];
      const labSt = styleAt(row, m.kpiCol, styleAt(rowStyleSrc, m.kpiCol));
      const curLabCell = cellAt(row, m.kpiCol);
      const curLab = curLabCell ? SM.norm(CL.cellValue(curLabCell, sst)) : '';
      if (curLab !== SM.norm(area.label)) {
        addChange(row, m.kpiCol, EX.cellXml(XIO.colLetter(m.kpiCol) + row, labSt, area.label, true));
      }
      for (let k = 0; k < m.monthCols.length; k++) {
        const col = m.monthCols[k];
        const st = styleAt(row, col, styleAt(rowStyleSrc, col));
        const raw = area.months ? area.months[k] : null;
        const want = raw === null || raw === undefined || raw === '' ? null : Math.round(Number(raw) * 100) / 100;
        const c = cellAt(row, col);
        const cur = c ? CL.cellValue(c, sst) : null;
        const curNum = typeof cur === 'number' ? cur : null;
        if (want === null) {
          if (curNum !== null) addChange(row, col, EX.cellXml(XIO.colLetter(col) + row, st, null));
        } else if (curNum === null || Math.abs(curNum - want) > 1e-9) {
          addChange(row, col, EX.cellXml(XIO.colLetter(col) + row, st, want));
        }
      }
      if (yc) {
        const f = 'AVERAGE(' + XIO.colLetter(firstMonthCol) + row + ':' + XIO.colLetter(lastMonthCol) + row + ')';
        addChange(row, yc, cellWithFormula(row, yc, f, styleAt(row, yc, styleAt(rowStyleSrc, yc))));
      }
      if (q1) {
        const to = m.monthCols[Math.min(2, m.monthCols.length - 1)];
        const f = 'AVERAGE(' + XIO.colLetter(firstMonthCol) + row + ':' + XIO.colLetter(to) + row + ')';
        addChange(row, q1, cellWithFormula(row, q1, f, styleAt(row, q1, styleAt(rowStyleSrc, q1))));
      }
      if (q2) {
        const from = m.monthCols[Math.min(3, m.monthCols.length - 1)];
        const to = m.monthCols[Math.min(5, m.monthCols.length - 1)];
        const f = 'AVERAGE(' + XIO.colLetter(from) + row + ':' + XIO.colLetter(to) + row + ')';
        addChange(row, q2, cellWithFormula(row, q2, f, styleAt(row, q2, styleAt(rowStyleSrc, q2))));
      }
    }

    /* ---- 3. лишние шаблонные строки — очистить значения ---- */
    // Чистим только колонки ЗНАЧЕНИЙ (месяцы и итоги). Колонка kpiCol —
    // это подписи участков, её формат/содержимое трогать нельзя.
    for (const row of staleRows) {
      const rec = rowMap.get(row);
      if (!rec) continue;
      const valueCols = m.monthCols.concat([yc, q1, q2].filter(Boolean));
      for (const c of XIO.parseCells(rec.body)) {
        const n = XIO.colToNum(c.ref);
        if (valueCols.indexOf(n) < 0) continue;
        if (c.v !== null || (c.f && row !== m.kpiAvgRow)) addChange(row, n, EX.cellXml(XIO.colLetter(n) + row, c.s, null));
      }
    }

    /* ---- 4. строка «ср. за мес.» ---- */
    if (m.kpiAvgRow && activeRows.length) {
      const a = activeRows[0];
      const b = activeRows[activeRows.length - 1];
      for (const col of m.monthCols) {
        const st = styleAt(m.kpiAvgRow, col, undefined);
        addChange(m.kpiAvgRow, col, cellWithFormula(m.kpiAvgRow, col, 'AVERAGE(' + XIO.colLetter(col) + a + ':' + XIO.colLetter(col) + b + ')', st));
      }
      for (const col of [yc, q1, q2]) {
        if (!col) continue;
        const st = styleAt(m.kpiAvgRow, col, undefined);
        addChange(m.kpiAvgRow, col, cellWithFormula(m.kpiAvgRow, col, 'AVERAGE(' + XIO.colLetter(col) + a + ':' + XIO.colLetter(col) + b + ')', st));
      }
    }

    /* ---- 5. применяем построчно (с конца) ---- */
    const nums = Array.from(rowChanges.keys()).sort((x, y) => y - x);
    for (const n of nums) {
      const rec = rowMap.get(n);
      if (!rec) continue;
      xml = EX._patchRow(xml, rec, rowChanges.get(n));
      rowMap = new Map(XIO.parseRows(xml).map((r) => [r.num, r]));
    }

    XIO.setXml(parts, sheet.target, xml);
    changed.set(sheet.target, parts.get(sheet.target));
    SM._forceRecalc(parts, changed);

    return XIO.buildPatched(origBuf, parts, changed);
  };

  /** Пометить книгу «пересчитать при открытии» и убрать calcChain */
  SM._forceRecalc = function (parts, changed) {
    const wbName = 'xl/workbook.xml';
    const wbx = XIO.getXml(parts, wbName);
    if (wbx) {
      let out = wbx;
      if (/<calcPr\b/.test(out)) {
        out = out.replace(/<calcPr\b([^>]*?)\/>/, (mm, attrs) => {
          const a = attrs.replace(/\s*fullCalcOnLoad="[^"]*"/, '').replace(/\s*calcMode="[^"]*"/, '');
          return '<calcPr' + a + ' calcMode="auto" fullCalcOnLoad="1"/>';
        });
      } else {
        out = out.replace(/<\/workbook>/, '<calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1"/></workbook>');
      }
      if (out !== wbx) { XIO.setXml(parts, wbName, out); changed.set(wbName, parts.get(wbName)); }
    }
    if (parts.has('xl/calcChain.xml')) {
      parts.delete('xl/calcChain.xml');
      const ctName = '[Content_Types].xml';
      const ct = XIO.getXml(parts, ctName) || '';
      const nct = ct.replace(/<Override\b[^>]*calcChain\.xml"[^>]*\/>/g, '');
      if (nct !== ct) { XIO.setXml(parts, ctName, nct); changed.set(ctName, parts.get(ctName)); }
      const relName = 'xl/_rels/workbook.xml.rels';
      const rels = XIO.getXml(parts, relName) || '';
      const nr = rels.replace(/<Relationship\b[^>]*calcChain[^>]*\/>/g, '');
      if (nr !== rels) { XIO.setXml(parts, relName, nr); changed.set(relName, parts.get(relName)); }
    }
  };

  /**
   * После сдвига строк — заново найти «ср. за мес.» и строку дат KPI
   * по уже изменённому XML листа.
   */
  SM._locateKpi = function (xml, m, sst) {
    const rows = XIO.parseRows(xml);
    const get = (row, col) => {
      const rec = rows.find((r) => r.num === row);
      if (!rec) return null;
      for (const c of XIO.parseCells(rec.body)) {
        if (XIO.colToNum(c.ref) === col) return CL.cellValue(c, sst);
      }
      return null;
    };
    let kpiAvgRow = 0;
    // только по колонке подписей KPI: в колонке A бывают «ср. за мес.»
    // других (детализационных) блоков
    for (const r of rows) {
      if (/^ср\.\s*за мес/i.test(SM.norm(get(r.num, m.kpiCol)))) { kpiAvgRow = r.num; break; }
    }
    // строка дат — там, где в колонках месяцев лежат серийные номера дат
    let kpiDateRow = 0;
    const monthCols = m.monthCols || [];
    for (const r of rows) {
      if (r.num === kpiAvgRow) continue;
      for (const col of monthCols) {
        const v = get(r.num, col);
        if (typeof v === 'number' && v > 30000 && v < 80000) { kpiDateRow = r.num; break; }
      }
      if (kpiDateRow) break;
    }
    return { kpiAvgRow: kpiAvgRow || m.kpiAvgRow, kpiDateRow: kpiDateRow || m.kpiDateRow };
  };

  /**
   * Вставить дополнительные строки участков перед «ср. за мес.», скопировав
   * высоту и стили шаблонной строки. Возвращает { xml, newRows }.
   */
  SM._insertKpiRows = function (xml, meta, templateRowNum, count) {
    const rowRecs = XIO.parseRows(xml);
    const tpl = rowRecs.find((r) => r.num === templateRowNum);
    if (!tpl) throw new Error('Не найдена строка-образец для добавления участков.');
    // Вставляем НЕПОСРЕДСТВЕННО за последней строкой участков, иначе
    // сместились бы уже существующие строки участков.
    const lastAreaRow = meta.kpiRows && meta.kpiRows.length
      ? meta.kpiRows[meta.kpiRows.length - 1].row
      : (meta.kpiAvgRow || templateRowNum) - 1;
    const anchorNum = lastAreaRow + 1; // строка, перед которой вставляем
    if (!rowRecs.some((r) => r.num === anchorNum)) {
      throw new Error('Не найдена строка после последнего участка для вставки.');
    }

    // 1) сдвигаем всё от anchorNum вниз на count
    let out = XIO.shiftRowsDown(xml, anchorNum, count);

    // 2) строим строки-копии стилей образца
    const tplCells = XIO.parseCells(tpl.body);
    const styleByCol = new Map();
    for (const c of tplCells) styleByCol.set(XIO.colToNum(c.ref), c.s);
    const cols = Array.from(styleByCol.keys()).sort((a, b) => a - b);

    const recs2 = XIO.parseRows(out);
    const anchorRec = recs2.find((r) => r.num === anchorNum + count);
    const insertAt = anchorRec ? anchorRec.start : out.indexOf('</sheetData>');
    const newRows = [];
    let body = '';
    for (let i = 0; i < count; i++) {
      const num = anchorNum + i;
      newRows.push(num);
      const attrs = Object.assign({}, tpl.attrs, { r: String(num), spans: '1:' + Math.max(meta.kpiCol, cols[cols.length - 1] || meta.kpiCol) });
      let rowBody = '';
      for (const col of cols) {
        const st = styleByCol.get(col);
        rowBody += '<c r="' + XIO.colLetter(col) + num + '"' + (st !== undefined && st !== null ? ' s="' + st + '"' : '') + '/>';
      }
      const attrStr = Object.keys(attrs).map((k) => ' ' + k + '="' + XIO.escape(attrs[k]) + '"').join('');
      body += '<row' + attrStr + '>' + rowBody + '</row>';
    }
    out = out.slice(0, insertAt) + body + out.slice(insertAt);
    return { xml: out, newRows };
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.SM = SM;
  if (typeof module !== 'undefined' && module.exports) module.exports = SM;
})(this);