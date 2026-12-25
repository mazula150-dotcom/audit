/**
 * export.js — запись значений чек-листа обратно в XLSX.
 *
 * Формат сохраняется, потому что:
 *   • файл берётся от шаблона (тот же самый xlsx);
 *   • переписываются только ячейки, значения которых изменились
 *     (стиль каждой ячейки, формула итоговой оценки, объединения,
 *      ширины столбцов, принтер, картинки шапки — не трогаются);
 *   • стиль текста пункта подбирается из самого шаблона: при балле 0 —
 *     стиль, которым в шаблоне помечены несоответствия, иначе обычный.
 */
(function (global) {
  'use strict';
  const EX = {};

  /* --------------------------------------------------------------
   * Ячейка-заглушка с заданным значением и стилем
   * ------------------------------------------------------------ */
  function cellXml(ref, style, value, forceStr) {
    const s = style ? ' s="' + style + '"' : '';
    if (value === null || value === undefined || value === '') {
      return '<c r="' + ref + '"' + s + '/>';
    }
    if (typeof value === 'number' && isFinite(value) && !forceStr) {
      return '<c r="' + ref + '"' + s + '><v>' + trimNum(value) + '</v></c>';
    }
    if (typeof value === 'boolean') {
      return '<c r="' + ref + '"' + s + ' t="b"><v>' + (value ? 1 : 0) + '</v></c>';
    }
    return (
      '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' +
      XIO.escape(String(value)) + '</t></is></c>'
    );
  }
  function trimNum(n) {
    // аккуратная запись, без экспоненты
    if (Number.isInteger(n)) return String(n);
    return String(Math.round(n * 1e10) / 1e10);
  }

  /** Извлечь диапазон атрибутов <f ...> для сохранения shared-формул */
  function formulaXml(f, attrs) {
    if (!f) return '';
    if (attrs && attrs.t === 'shared') {
      if (attrs.si !== undefined && (attrs.ref === undefined)) {
        return '<f t="shared" si="' + attrs.si + '"/>';
      }
      if (attrs.si !== undefined) {
        return '<f t="shared" si="' + attrs.si + '" ref="' + XIO.escape(attrs.ref) + '">' + XIO.escape(f) + '</f>';
      }
    }
    return '<f>' + XIO.escape(f) + '</f>';
  }

  /**
   * Пара {cell, xml} -> заменяем исходный <c> на новый, сохраняя место в строке.
   */
  function replaceCell(rowBody, cellStart, cellEnd, xml) {
    return rowBody.slice(0, cellStart) + xml + rowBody.slice(cellEnd);
  }

  /**
   * Собрать строку из новой карты ячеек (ref -> xml), сохраняя атрибуты <row>.
   * Если строка существует — заменяем только изменённые ячейки.
   */
  function patchRow(sheetXml, rowRec, changes /* Map col -> xml */) {
    if (!changes.size) return sheetXml;
    let body = rowRec.body;
    const cells = XIO.parseCells(body);
    const byCol = new Map();
    for (const c of cells) byCol.set(XIO.colToNum(c.ref), c);

    // замены существующих ячеек
    const replaceOps = [];
    const insertOps = [];
    for (const [col, xml] of changes) {
      const c = byCol.get(col);
      const ref = XIO.colLetter(col) + rowRec.num;
      if (c) replaceOps.push({ start: c.start, end: c.end, xml: xml.replace(/r="[A-Z]+\d+"/, 'r="' + ref + '"') });
      else insertOps.push({ col, xml: xml.replace(/r="[A-Z]+\d+"/, 'r="' + ref + '"') });
    }
    replaceOps.sort((a, b) => b.start - a.start);
    for (const op of replaceOps) body = body.slice(0, op.start) + op.xml + body.slice(op.end);

    // вставки новых ячеек — в порядке возрастания колонки
    if (insertOps.length) {
      insertOps.sort((a, b) => a.col - b.col);
      for (const op of insertOps) {
        const cur = XIO.parseCells(body);
        let idx = -1;
        for (const c of cur) {
          if (XIO.colToNum(c.ref) > op.col) { idx = c.start; break; }
        }
        if (idx < 0) body = body + op.xml;
        else body = body.slice(0, idx) + op.xml + body.slice(idx);
      }
    }
    const newRowXml = '<row' + rowAttrs(rowRec.attrs) + '>' + body + '</row>';
    return sheetXml.slice(0, rowRec.start) + newRowXml + sheetXml.slice(rowRec.end);
  }

  function rowAttrs(a) {
    const order = ['r', 'spans', 's', 'customFormat', 'ht', 'hidden', 'customHeight', 'outlineLevel', 'collapsed', 'thickTop', 'thickBot', 'ph', 'x14ac:dyDescent'];
    const used = new Set();
    let out = '';
    for (const k of order) {
      if (a[k] !== undefined) { out += ' ' + k + '="' + XIO.escape(a[k]) + '"'; used.add(k); }
    }
    for (const k of Object.keys(a)) {
      if (used.has(k)) continue;
      out += ' ' + k + '="' + XIO.escape(a[k]) + '"';
    }
    return out;
  }

  /* ==============================================================
   * Основная функция экспорта
   * ============================================================ */
  /**
   * @param Uint8Array|ArrayBuffer templateBytes   содержимое файла-шаблона
   * @param object audit                           данные чек-листа (в нашей модели)
   * @param object opts                            { sharedStringsMode }
   * @returns Promise<Uint8Array>
   */
  EX.exportChecklist = async function (templateBytes, audit, opts) {
    opts = opts || {};
    const origBuf =
      templateBytes instanceof ArrayBuffer
        ? templateBytes
        : templateBytes.buffer.slice(templateBytes.byteOffset, templateBytes.byteOffset + templateBytes.byteLength);
    const tpl = await XIO.openZip(origBuf);
    const parts = new Map(tpl.parts);
    const changed = new Map(); // name -> Uint8Array  (только изменённые части)

    const wb = XIO.readWorkbook(parts);
    const sheet = XIO.findSheet(wb, audit.meta.sheetTarget) || wb.sheets[0];
    let sheetXml = XIO.getXml(parts, sheet.target);
    const rowRecs = XIO.parseRows(sheetXml);
    const rowMap = new Map(rowRecs.map((r) => [r.num, r]));
    const sst = XIO.readSharedStrings(XIO.getXml(parts, 'xl/sharedStrings.xml'));

    const date1904 = wb.date1904;
    const sc = audit.meta.scoreCol;
    const dc = audit.meta.docCol;
    const cc = audit.meta.commentCol;
    const tc = 2;
    const commonStyle = audit.meta.commonStyle;
    const zeroStyle = audit.meta.zeroStyle || commonStyle;
    const styleFor = (c) => (c && c.s !== undefined ? c.s : commonStyle);

    // ---- собираем карту изменений по строкам ----
    const rowChanges = new Map(); // rowNum -> Map(col -> xml)
    const addChange = (row, col, xml) => {
      if (!rowChanges.has(row)) rowChanges.set(row, new Map());
      rowChanges.get(row).set(col, xml);
    };

    // 1) шапка
    if (audit.auditDateSerial !== undefined && audit.auditDateSerial !== null) {
      const rec = rowMap.get(11);
      const existing = rec ? XIO.parseCells(rec.body).find((c) => XIO.colToNum(c.ref) === 6) : null;
      addChange(11, 6, cellXml('F11', styleFor(existing), audit.auditDateSerial));
    }
    if (audit.commission !== undefined) {
      const rec = rowMap.get(12);
      const existing = rec ? XIO.parseCells(rec.body).find((c) => XIO.colToNum(c.ref) === 6) : null;
      addChange(12, 6, cellXml('F12', styleFor(existing), audit.commission, true));
    }
    if (audit.representative !== undefined) {
      const rec = rowMap.get(13);
      const existing = rec ? XIO.parseCells(rec.body).find((c) => XIO.colToNum(c.ref) === 6) : null;
      addChange(13, 6, cellXml('F13', styleFor(existing), audit.representative, true));
    }

    // 2) пункты
    for (const it of audit.items) {
      const rec = rowMap.get(it.row);
      if (!rec) continue;
      const cells = XIO.parseCells(rec.body);
      const byCol = new Map(cells.map((c) => [XIO.colToNum(c.ref), c]));
      const scoreCell = byCol.get(sc);
      const textCell = byCol.get(tc);
      const commentCell = byCol.get(cc);
      const wantStyle = it.score === 0 ? zeroStyle : commonStyle;

      // балл
      const scoreVal = it.score === null || it.score === undefined || it.score === '' ? null : Number(it.score);
      addChange(it.row, sc, cellXml(XIO.colLetter(sc) + it.row, styleFor(scoreCell), scoreVal));

      // Текст пункта («Точки, параметры контроля и требования», столбец B).
      //
      // ВАЖНО: текст пункта НИКОГДА не затираем.
      //  • если он есть в приложении — пишем его (и правку, если она была);
      //  • если в приложении его нет (старые данные, копия, сбой импорта) —
      //    оставляем в файле тот текст, что был в шаблоне.
      // Раньше в ветке «текста нет» ячейка очищалась (null) — и в выгрузке
      // столбец B оказывался пустым.
      if (it.text) {
        const oldT = textCell ? (textCell.t === 's' ? sst[+textCell.v] : (textCell.is || textCell.v || '')) : '';
        if (XIO.cleanText(oldT) !== XIO.cleanText(it.text) || !textCell) {
          addChange(it.row, tc, cellXml(XIO.colLetter(tc) + it.row, styleFor(textCell), it.text, true));
          it.textEdited = true;
        }
      } else if (textCell && wantStyle && textCell.s !== wantStyle) {
        // меняем только СТИЛЬ, текст не трогаем
        const keepText = textCell.t === 's' ? sst[+textCell.v] : (textCell.is || textCell.v || '');
        addChange(it.row, tc, cellXml(XIO.colLetter(tc) + it.row, wantStyle, keepText, true));
      }

      // комментарий
      if (commentCell) {
        const newC = it.comment || '';
        const oldC = commentCell.t === 's' ? sst[+commentCell.v] : (commentCell.is || '');
        if (XIO.cleanText(oldC) !== newC) {
          addChange(it.row, cc, cellXml(XIO.colLetter(cc) + it.row, styleFor(commentCell), newC || null, true));
        } else if (wantStyle && commentCell.s !== wantStyle) {
          addChange(it.row, cc, cellXml(XIO.colLetter(cc) + it.row, wantStyle, null));
        }
      } else if (it.comment) {
        addChange(it.row, cc, cellXml(XIO.colLetter(cc) + it.row, wantStyle, it.comment, true));
      }
    }

    // 2а) новые пункты (например добавленные в приложении) — строки не создаём,
    //     поэтому просто пропускаем те, которых нет в шаблоне (см. ограничение).

    // 3) общий комментарий
    if (audit.meta.generalCells && audit.meta.generalCells.length) {
      const lines = String(audit.generalComment || '').split('\n');
      audit.meta.generalCells.forEach((gc, i) => {
        const rec = rowMap.get(gc.row);
        if (!rec) return;
        const cells = XIO.parseCells(rec.body);
        const c = cells.find((x) => XIO.colToNum(x.ref) === gc.col);
        const newV = lines[i] !== undefined ? lines[i] : '';
        const oldV = c ? (c.t === 's' ? sst[+c.v] : (c.is || c.v || '')) : '';
        if (XIO.cleanText(oldV) !== newV) {
          addChange(gc.row, gc.col, cellXml(XIO.colLetter(gc.col) + gc.row, styleFor(c), newV || null, true));
        }
      });
    }

    // 4) применяем построчно (с конца, чтобы индексы не «поехали»)
    const nums = Array.from(rowChanges.keys()).sort((a, b) => b - a);
    for (const n of nums) {
      const rec = rowMap.get(n);
      if (!rec) continue;
      sheetXml = patchRow(sheetXml, rec, rowChanges.get(n));
      // пересчитываем записи строк (индексы сместились)
      const nr = XIO.parseRows(sheetXml);
      rowMap.clear();
      for (const r of nr) rowMap.set(r.num, r);
    }

    // 5) пересчёт итоговой оценки: в шаблоне H(scoreLabel) = SUM/COUNT*3,
    //    но COUNT включает пустые ячейки; после выставления баллов формула верна.
    //    Значение пересчитаем и запишем в шапку (F14 = H72) как статику,
    //    если Excel не пересчитает (в файле оставляем формулу).
    const calc = EX.computeScore(audit);
    const scoreRef = audit.meta.headScore && audit.meta.headScore.ref;
    if (scoreRef && !(audit.meta.scoreFormula && /^[A-Z]+\d+$/.test(audit.meta.scoreFormula.f || ''))) {
      // F14 содержит ссылку на ячейку итога — оставляем формулу, только
      // убираем кэш-значение, чтобы Excel пересчитал сам
      const ref = scoreRef;
      const rn = XIO.rowOf(ref);
      const cn = XIO.colToNum(ref);
      const rec = rowMap.get(rn);
      if (rec) {
        const c = XIO.parseCells(rec.body).find((x) => XIO.colToNum(x.ref) === cn);
        if (c && c.f) {
          const isCellRef = /^[A-Z]+\d+$/.test(c.f);
          const xml = '<c r="' + ref + '"' + (c.s ? ' s="' + c.s + '"' : '') + '>' +
            formulaXml(c.f, c.fattrs) + (calc.percent > 0 ? '<v>' + trimNum(calc.ratio) + '</v>' : '') + '</c>';
          sheetXml = patchRow(sheetXml, rec, new Map([[cn, xml]]));
          const nr = XIO.parseRows(sheetXml);
          rowMap.clear();
          for (const r of nr) rowMap.set(r.num, r);
        }
      }
    }

    // 6) кэш-значение итога в строке «Оценка»
    if (audit.meta.scoreFormula) {
      const sf = audit.meta.scoreFormula;
      const rn = XIO.rowOf(sf.ref);
      const cn = XIO.colToNum(sf.ref);
      const rec = rowMap.get(rn);
      if (rec) {
        const c = XIO.parseCells(rec.body).find((x) => XIO.colToNum(x.ref) === cn);
        if (c && c.f) {
          const xml = '<c r="' + sf.ref + '"' + (c.s ? ' s="' + c.s + '"' : '') + '>' +
            formulaXml(c.f, c.fattrs) + (calc.count > 0 ? '<v>' + trimNum(calc.ratio) + '</v>' : '') + '</c>';
          sheetXml = patchRow(sheetXml, rec, new Map([[cn, xml]]));
        }
      }
    }

    XIO.setXml(parts, sheet.target, sheetXml);
    changed.set(sheet.target, parts.get(sheet.target));
    // 6а) лист «Фото несоответствий» — сетка слотов + фотографии
    if (!opts || opts.photos !== false) {
      EX.writePhotoSheet(parts, changed, wb, audit);
    }


    // 7) «Мероприятия по результатам»
    if (audit.actions && audit.actions.length) {
      EX.patchActions(parts, wb, audit, sst, changed);
    }

    return XIO.buildPatched(origBuf, parts, changed);
  };


  /* --------------------------------------------------------------
   * Лист «Фото несоответствий»: сетка под фото + вставка картинок
   * ------------------------------------------------------------ */
  EX.writePhotoSheet = function (parts, changed, wb, audit) {
    const sh = wb.sheets.find((s) => /фото/i.test(s.name));
    if (!sh) return; // в шаблоне нет такого листа — не выдумываем

    // 1) стили слайда
    const stylesName = 'xl/styles.xml';
    const st = PH.ensureStyles(XIO.getXml(parts, stylesName));
    if (!st) return;
    XIO.setXml(parts, stylesName, st.xml);
    changed.set(stylesName, parts.get(stylesName));

    // 2) сам лист (сетка слотов)
    const built = PH.sheetXml(audit, st.ids);
    XIO.setXml(parts, sh.target, built.xml);
    changed.set(sh.target, parts.get(sh.target));

    // 3) картинки
    const dr = PH.buildDrawing(built.slots, 1);
    for (const m of dr.media) {
      const p = 'xl/media/' + m.name;
      parts.set(p, m.bytes);
      changed.set(p, m.bytes);
      EX._addContentType(parts, changed, m.ext, m.ext === 'jpeg' ? 'image/jpeg' : 'image/' + m.ext);
    }

    // 4) drawing + связи
    const base = sh.target.replace(/[^/]+$/, '');
    const sheetFile = sh.target.split('/').pop();
    const relsName = base + '_rels/' + sheetFile + '.rels';

    if (dr.drawingXml) {
      const drawName = 'xl/drawings/drawingPhotos.xml';
      parts.set(drawName, XIO.utf8.encode(dr.drawingXml));
      changed.set(drawName, parts.get(drawName));

      const drawRels = 'xl/drawings/_rels/drawingPhotos.xml.rels';
      parts.set(drawRels, XIO.utf8.encode(dr.drawingRelsXml));
      changed.set(drawRels, parts.get(drawRels));

      EX._addContentType(parts, changed, null, null, '/xl/drawings/drawingPhotos.xml',
        'application/vnd.openxmlformats-officedocument.drawing+xml');

      const relXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdDraw1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawingPhotos.xml"/>' +
        '</Relationships>';
      parts.set(relsName, XIO.utf8.encode(relXml));
      changed.set(relsName, parts.get(relsName));

      // ссылка <drawing> внутри листа
      let xml = XIO.getXml(parts, sh.target);
      xml = xml.replace(/<drawing\b[^>]*\/>/g, '');
      if (!/r:id="rIdDraw1"/.test(xml)) {
        xml = xml.replace('</worksheet>', '<drawing r:id="rIdDraw1"/></worksheet>');
      }
      XIO.setXml(parts, sh.target, xml);
      changed.set(sh.target, parts.get(sh.target));
    } else if (parts.has(relsName)) {
      // фотографий нет — убираем старые ссылки на рисунки этого листа
      let xml = XIO.getXml(parts, sh.target) || '';
      const cleaned = xml.replace(/<drawing\b[^>]*\/>/g, '');
      if (cleaned !== xml) {
        XIO.setXml(parts, sh.target, cleaned);
        changed.set(sh.target, parts.get(sh.target));
      }
    }
  };

  /** Добавить <Default>/<Override> в [Content_Types].xml, если нет */
  EX._addContentType = function (parts, changed, ext, mime, partName, partType) {
    const name = '[Content_Types].xml';
    const ct = XIO.getXml(parts, name);
    if (!ct) return;
    let out = ct;
    if (partName) {
      const esc2 = partName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (!new RegExp('<Override\\b[^>]*PartName="' + esc2 + '"').test(ct)) {
        out = ct.replace('</Types>', '<Override PartName="' + partName + '" ContentType="' + partType + '"/></Types>');
      }
    } else if (ext) {
      if (!new RegExp('<Default\\b[^>]*Extension="' + ext + '"', 'i').test(ct)) {
        out = ct.replace('</Types>', '<Default Extension="' + ext + '" ContentType="' + mime + '"/></Types>');
      }
    }
    if (out !== ct) {
      XIO.setXml(parts, name, out);
      changed.set(name, parts.get(name));
    }
  };

  /* --------------------------------------------------------------
   * Лист мероприятий: обновляем тексты/ответственных/статусы
   * ------------------------------------------------------------ */
  EX.patchActions = function (parts, wb, audit, sst, changed) {
    const sh = wb.sheets.find((s) => /Мероприятия/i.test(s.name));
    if (!sh) return;
    let xml = XIO.getXml(parts, sh.target);
    if (!xml) return;
    let recs = XIO.parseRows(xml);
    // находим строку заголовка
    let headerRow = 0;
    for (const r of recs) {
      const cells = XIO.parseCells(r.body);
      const txt = cells.map((c) => (c.t === 's' ? sst[+c.v] : c.is || c.v || '')).join('|');
      if (/Задача\/проблема/i.test(txt)) { headerRow = r.num; break; }
    }
    if (!headerRow) return;
    const dataRows = recs.filter((r) => r.num > headerRow);
    for (let i = 0; i < audit.actions.length && i < dataRows.length; i++) {
      const a = audit.actions[i];
      const rec = dataRows[i];
      const cells = XIO.parseCells(rec.body);
      const byCol = new Map(cells.map((c) => [XIO.colToNum(c.ref), c]));
      const changes = new Map();
      const setTxt = (col, val) => {
        const c = byCol.get(col);
        const old = c ? (c.t === 's' ? sst[+c.v] : (c.is || c.v || '')) : '';
        if (XIO.cleanText(old) !== XIO.cleanText(val || '')) {
          changes.set(col, cellXml(XIO.colLetter(col) + rec.num, c && c.s, val || null, true));
        }
      };
      setTxt(2, a.task);
      setTxt(4, a.owner);
      setTxt(6, a.status);
      const due = byCol.get(5);
      if (a.dueSerial !== '' && a.dueSerial !== null && a.dueSerial !== undefined) {
        changes.set(5, cellXml('E' + rec.num, due && due.s, a.dueSerial));
      }
      if (changes.size) {
        xml = patchRow(xml, rec, changes);
        recs = XIO.parseRows(xml);
        const idx = recs.findIndex((r) => r.num > headerRow);
        // пересобрать dataRows после патча
        const newData = recs.filter((r) => r.num > headerRow);
        dataRows.length = 0;
        for (const d of newData) dataRows.push(d);
      }
    }
    XIO.setXml(parts, sh.target, xml);
    if (changed) changed.set(sh.target, parts.get(sh.target));
  };

  /* --------------------------------------------------------------
   * Оценка в процентах — та же логика, что в формуле листа
   * ------------------------------------------------------------ */
  EX.computeScore = function (audit) {
    const scored = audit.items.filter((i) => i.score !== null && i.score !== undefined && i.score !== '');
    const sum = scored.reduce((a, i) => a + Number(i.score), 0);
    const count = scored.length;
    const ratio = count ? sum / (count * 3) : 0;
    return { sum, count, ratio, percent: ratio * 100 };
  };

  EX.cellXml = cellXml;
  EX._patchRow = patchRow;

  const root = typeof window !== 'undefined' ? window : global;
  root.EX = EX;
  if (typeof module !== 'undefined' && module.exports) module.exports = EX;
})(this);
