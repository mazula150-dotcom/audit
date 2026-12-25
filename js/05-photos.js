/**
 * photos.js — лист «Фото несоответствий».
 *
 * При экспорте на лист раскладывается «сетка слотов»: под каждый пункт с
 * баллом 0 (или с прикреплёнными фото) заранее размечены ячейки-подписи
 * «№ пункта + суть несоответствия» и пустая область под 2 фотографии.
 * Пользователь в Excel просто выделяет пустую область под подписью и
 * вставляет фото — всё понятно без инструкции.
 *
 * Реализация: XML листа собирается с нуля (сетка одинакова для любых
 * шаблонов чек-листов), изображения добавляются в архив пакета как
 * xl/media/*, связи — в xl/worksheets/_rels/sheetN.xml.rels и drawing.
 */
(function (global) {
  'use strict';
  const PH = {};

  const COLS = 12;              // ширина листа в «ячейках»
  const PHOTO_COLS = 6;         // ширина фото-слота в ячейках
  const PHOTO_ROWS = 13;        // высота фото-слота в строках (~9.5 см)
  const COL_W = 11.5;           // ширина одной ячейки (символов)
  const ROW_H = 16;             // высота строки (пунктов)
  const SLOTS_PER_ROW = 2;      // фотографий в ряд

  /* ---------------------------------------------------------------
   * Стили, которые дописываются в xl/styles.xml (если их там ещё нет)
   * ------------------------------------------------------------- */
  const STYLES = {
    title: {
      font: { sz: 15, b: true, color: 'FFFFFFFF', name: 'Calibri' },
      fill: 'FF1F6FEB',
      align: { horizontal: 'left', vertical: 'center', indent: 1 },
      border: {},
    },
    subtitle: {
      font: { sz: 10, italic: true, color: 'FF44506B', name: 'Calibri' },
      align: { horizontal: 'left', vertical: 'center', indent: 1, wrapText: true },
      border: {},
    },
    th: {
      font: { sz: 10, b: true, color: 'FFFFFFFF', name: 'Calibri' },
      fill: 'FF44506B',
      align: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: 'thin',
    },
    itemNum: {
      font: { sz: 13, b: true, color: 'FFC62828', name: 'Calibri' },
      fill: 'FFFDECEC',
      align: { horizontal: 'center', vertical: 'center' },
      border: 'thin',
    },
    itemText: {
      font: { sz: 10, color: 'FF17202A', name: 'Calibri' },
      fill: 'FFFDECEC',
      align: { horizontal: 'left', vertical: 'center', wrapText: true, indent: 1 },
      border: 'thin',
    },
    itemDoc: {
      font: { sz: 9, italic: true, color: 'FF667085', name: 'Calibri' },
      fill: 'FFFDECEC',
      align: { horizontal: 'left', vertical: 'center', wrapText: true, indent: 1 },
      border: 'thin',
    },
    comment: {
      font: { sz: 10, color: 'FF17202A', name: 'Calibri' },
      fill: 'FFF7F9FC',
      align: { horizontal: 'left', vertical: 'top', wrapText: true, indent: 1 },
      border: 'thin',
    },
    slot: {
      font: { sz: 10, color: 'FF98A2B3', name: 'Calibri' },
      fill: 'FFFCFDFE',
      align: { horizontal: 'center', vertical: 'center', wrapText: true },
      border: 'dash',
    },
    empty: { font: {}, align: {}, border: {} },
  };

  /** Добавить стили в styles.xml, вернуть { xml, ids } */
  PH.ensureStyles = function (stylesXml) {
    let xml = stylesXml;
    const ids = {};

    // --- разбор существующих шрифтов/заливок/границ ---
    const fontsBlock = xml.match(/<fonts\b[^>]*>([\s\S]*?)<\/fonts>/);
    const fillsBlock = xml.match(/<fills\b[^>]*>([\s\S]*?)<\/fills>/);
    const bordersBlock = xml.match(/<borders\b[^>]*>([\s\S]*?)<\/borders>/);
    const xfsBlock = xml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
    if (!fontsBlock || !fillsBlock || !bordersBlock || !xfsBlock) return null;

    const fonts = [...fontsBlock[1].matchAll(/<font\b[\s\S]*?<\/font>|<font\b[^>]*\/>/g)].map((m) => m[0]);
    const fills = [...fillsBlock[1].matchAll(/<fill\b[\s\S]*?<\/fill>|<fill\b[^>]*\/>/g)].map((m) => m[0]);
    const borders = [...bordersBlock[1].matchAll(/<border\b[\s\S]*?<\/border>|<border\b[^>]*\/>/g)].map((m) => m[0]);
    const xfs = [...xfsBlock[1].matchAll(/<xf\b[^>]*\/>|<xf\b[^>]*>[\s\S]*?<\/xf>/g)].map((m) => m[0]);

    const findOrAdd = (arr, xmlStr, key) => {
      const i = arr.indexOf(xmlStr);
      if (i >= 0) return i;
      arr.push(xmlStr);
      return arr.length - 1;
    };

    const borderXml = (kind) => {
      if (kind === 'thin') return '<border><left style="thin"><color rgb="FFD5DBE3"/></left><right style="thin"><color rgb="FFD5DBE3"/></right><top style="thin"><color rgb="FFD5DBE3"/></top><bottom style="thin"><color rgb="FFD5DBE3"/></bottom><diagonal/></border>';
      if (kind === 'dash') return '<border><left style="dashed"><color rgb="FFB8C2CF"/></left><right style="dashed"><color rgb="FFB8C2CF"/></right><top style="dashed"><color rgb="FFB8C2CF"/></top><bottom style="dashed"><color rgb="FFB8C2CF"/></bottom><diagonal/></border>';
      return '<border><left/><right/><top/><bottom/><diagonal/></border>';
    };

    for (const name of Object.keys(STYLES)) {
      const s = STYLES[name];
      const f = s.font || {};
      let fontXml = '<font>';
      if (f.b) fontXml += '<b/>';
      if (f.i) fontXml += '<i/>';
      fontXml += '<sz val="' + (f.sz || 11) + '"/>';
      if (f.color) fontXml += '<color rgb="' + f.color + '"/>';
      fontXml += '<name val="' + (f.name || 'Calibri') + '"/><family val="2"/></font>';
      if (!f.sz && !f.b && !f.i && !f.color) fontXml = '<font><sz val="11"/><name val="Calibri"/></font>';
      const fontId = findOrAdd(fonts, fontXml);

      let fillId = 0;
      if (s.fill) {
        const fillXml = '<fill><patternFill patternType="solid"><fgColor rgb="' + s.fill + '"/><bgColor indexed="64"/></patternFill></fill>';
        fillId = findOrAdd(fills, fillXml);
      }
      const borderId = findOrAdd(borders, borderXml(s.border));

      const al = s.align || {};
      let alignAttrs = '';
      if (al.horizontal) alignAttrs += ' horizontal="' + al.horizontal + '"';
      if (al.vertical) alignAttrs += ' vertical="' + al.vertical + '"';
      if (al.wrapText) alignAttrs += ' wrapText="1"';
      if (al.indent) alignAttrs += ' indent="' + al.indent + '"';
      const xfXml = '<xf numFmtId="0" fontId="' + fontId + '" fillId="' + fillId + '" borderId="' + borderId + '" xfId="0"' +
        ' applyFont="1"' + (s.fill ? ' applyFill="1"' : '') + ' applyBorder="1"' +
        (alignAttrs ? ' applyAlignment="1"' : '') + '>' +
        (alignAttrs ? '<alignment' + alignAttrs + '/>' : '') + '</xf>';
      ids[name] = findOrAdd(xfs, xfXml);
    }

    // собрать части обратно
    const newFonts = '<fonts count="' + fonts.length + '">' + fonts.join('') + '</fonts>';
    const newFills = '<fills count="' + fills.length + '">' + fills.join('') + '</fills>';
    const newBorders = '<borders count="' + borders.length + '">' + borders.join('') + '</borders>';
    const newXfs = '<cellXfs count="' + xfs.length + '">' + xfs.join('') + '</cellXfs>';

    xml = xml.replace(/<fonts\b[^>]*>[\s\S]*?<\/fonts>/, newFonts);
    xml = xml.replace(/<fills\b[^>]*>[\s\S]*?<\/fills>/, newFills);
    xml = xml.replace(/<borders\b[^>]*>[\s\S]*?<\/borders>/, newBorders);
    xml = xml.replace(/<cellXfs\b[^>]*>[\s\S]*?<\/cellXfs>/, newXfs);
    return { xml, ids };
  };

  /* ---------------------------------------------------------------
   * Построение листа
   * ------------------------------------------------------------- */
  function colLetter(n) { return XIO.colLetter(n); }
  function cell(r, c, style, value, isNum) {
    const ref = colLetter(c) + r;
    const s = style !== undefined && style !== null ? ' s="' + style + '"' : '';
    if (value === undefined || value === null || value === '') return '<c r="' + ref + '"' + s + '/>';
    if (isNum) return '<c r="' + ref + '"' + s + '><v>' + value + '</v></c>';
    return '<c r="' + ref + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + XIO.escape(String(value)) + '</t></is></c>';
  }

  /**
   * Собрать данные листа фото.
   * @param audit  аудит (items, code, name, auditDateSerial, commission...)
   * @returns { blocks, rowsCount, slots }  — слоты: {row, col, photoIndex|null}
   */
  PH.plan = function (audit) {
    // попадают: пункты с баллом 0 ИЛИ с фото
    const items = audit.items.filter((it) => it.score === 0 || (it.photos && it.photos.length));
    const photoTotal = items.reduce((n, it) => n + (it.photos ? it.photos.length : 0), 0);
    const blocks = [];
    let row = 1;
    for (const it of items) {
      const photos = it.photos || [];
      const perRow = SLOTS_PER_ROW;
      const need = Math.max(1, Math.ceil(photos.length / perRow));
      blocks.push({ row, item: it, photoCount: photos.length, photoRows: need, photos: photos });
      // 1 строка № + 2 строки текста + 1 строка документа + 1 строка комментария
      // + need*PHOTO_ROWS строк под фото + 1 строка отступа
      row += 1 + 2 + 1 + 1 + need * PHOTO_ROWS + 1;
    }
    return { blocks, lastRow: row, items, photoTotal };
  };

  /**
   * Сгенерировать XML листа «Фото несоответствий».
   * @param audit
   * @param styleIds  идентификаторы стилей из PH.ensureStyles
   */
  PH.sheetXml = function (audit, styleIds) {
    const plan = PH.plan(audit);
    const ROWS_TOTAL = Math.max(30, plan.lastRow + 4);
    const rowsXml = [];
    const merges = [];
    const slots = [];

    const setRow = (r, cells) => {
      rowsXml.push('<row r="' + r + '"' + ' ht="' + ROW_H + '" customHeight="1">' + cells + '</row>');
    };
    const rowCells = (r, cols, style) => {
      let out = '';
      for (let c = 1; c <= cols; c++) out += cell(r, c, style, null);
      return out;
    };

    // ---- строка 1: заголовок листа (на всю ширину) ----
    let r = 1;
    merges.push('A1:' + colLetter(COLS) + '1');
    setRow(r, cell(r, 1, styleIds.title, 'Фото несоответствий') + rowCells(r, COLS, styleIds.title).slice(0)); 
    // (rowCells уже даёт все колонки; пересоберём аккуратно)
    rowsXml[rowsXml.length - 1] = '<row r="' + r + '" ht="30" customHeight="1">' +
      cell(r, 1, styleIds.title, 'Фото несоответствий') +
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cell(r, c, styleIds.title, null)).join('') + '</row>';

    r = 2;
    merges.push('A2:' + colLetter(COLS) + '2');
    const head = [];
    if (audit.code) head.push(audit.code);
    if (audit.name) head.push(audit.name);
    const info = [];
    if (audit.auditDateSerial) info.push('Дата аудита: ' + fmtDate(audit.auditDateSerial, audit.date1904));
    if (audit.commission) info.push('Комиссия: ' + audit.commission);
    if (audit.representative) info.push('Представитель участка: ' + audit.representative);
    const subtitle = head.join(' — ') + (info.length ? '   •   ' + info.join('   •   ') : '');
    setRow(r, cell(r, 1, styleIds.subtitle, subtitle) +
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cell(r, c, styleIds.subtitle, null)).join(''));
    rowsXml[rowsXml.length - 1] = rowsXml[rowsXml.length - 1].replace('ht="' + ROW_H + '"', 'ht="34"');

    r = 3;
    merges.push('A3:' + colLetter(COLS) + '3');
    const hint = plan.items.length
      ? 'Ниже — заранее размеченные места для фотографий. Выделите серую область под подписью пункта и вставьте фото (Вставка → Рисунки). Пунктов: ' + plan.items.length + ', фото приложено: ' + plan.photoTotal + '.'
      : 'Несоответствий не выявлено — фотографии не требуются.';
    setRow(r, cell(r, 1, styleIds.itemDoc, hint) +
      [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cell(r, c, styleIds.itemDoc, null)).join(''));
    rowsXml[rowsXml.length - 1] = rowsXml[rowsXml.length - 1].replace('ht="' + ROW_H + '"', 'ht="26"');

    r = 4; // пустая строка-отступ
    setRow(r, rowCells(r, COLS, styleIds.empty));
    r = 5;

    // ---- блоки по пунктам ----
    for (const b of plan.blocks) {
      const it = b.item;
      const start = r;

      // 1) строка «№ пункта» + «фото 1..N»
      rowsXml.push('<row r="' + r + '" ht="20" customHeight="1">' +
        cell(r, 1, styleIds.itemNum, '№ ' + it.num) +
        [2, 3].map((c) => cell(r, c, styleIds.itemText, c === 2 ? it.text : null)).join('') +
        [4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cell(r, c, styleIds.itemText, null)).join('') +
        '</row>');
      r++;

      // 2) строка сути несоответствия (комментарий аудитора)
      const comment = (it.comment || '').trim() || 'Несоответствие зафиксировано при аудите.';
      rowsXml.push('<row r="' + r + '" ht="16" customHeight="1">' +
        cell(r, 1, styleIds.itemText, null) +
        [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cell(r, c, styleIds.itemText, c === 2 ? comment : null)).join('') +
        '</row>');
      r++;

      // 3) строка «Документ-основание»
      if (it.doc) {
        rowsXml.push('<row r="' + r + '" ht="16" customHeight="1">' +
          cell(r, 1, styleIds.itemDoc, null) +
          [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((c) => cell(r, c, styleIds.itemDoc, c === 2 ? 'Основание: ' + it.doc : null)).join('') +
          '</row>');
      } else {
        rowsXml.push('<row r="' + r + '" ht="6" customHeight="1">' + rowCells(r, COLS, styleIds.itemDoc) + '</row>');
      }
      r++;

      // 4) фото-слоты (по 2 в ряд)
      for (let s = 0; s < b.photoRows; s++) {
        const slotRowStart = r;
        const leftPhoto = s * 2;
        const rightPhoto = s * 2 + 1;
        for (let k = 0; k < PHOTO_ROWS; k++) {
          const rr = r + k;
          const isFirst = k === 0;
          let cells = '';
          // левый слот: A..F (cols 1..6), правый: G..L (cols 7..12)
          for (let c = 1; c <= COLS; c++) {
            const inLeft = c <= PHOTO_COLS;
            const label = inLeft
              ? (isFirst ? 'ФОТО ' + (leftPhoto + 1) : null)
              : (isFirst ? 'ФОТО ' + (rightPhoto + 1) : null);
            cells += cell(rr, c, styleIds.slot, label);
          }
          rowsXml.push('<row r="' + rr + '" ht="' + ROW_H + '" customHeight="1">' + cells + '</row>');
        }
        // объединения под слоты (визуально — единая рамка)
        if (b.photoRows > 0) {
          const top = slotRowStart;
          const bottom = slotRowStart + PHOTO_ROWS - 1;
          merges.push('A' + top + ':F' + bottom);
          merges.push('G' + top + ':L' + bottom);
          slots.push({ row: top, col: 1, widthCols: 6, heightRows: PHOTO_ROWS, photoIndex: leftPhoto < b.photoCount ? leftPhoto : null, item: it });
          slots.push({ row: top, col: 7, widthCols: 6, heightRows: PHOTO_ROWS, photoIndex: rightPhoto < b.photoCount ? rightPhoto : null, item: it });
          r = bottom + 1;
        }
      }

      // 5) отступ между блоками
      rowsXml.push('<row r="' + r + '" ht="10" customHeight="1">' + rowCells(r, COLS, styleIds.empty) + '</row>');
      r++;

      // объединения подписей
      merges.push('B' + start + ':' + colLetter(COLS) + start);
      merges.push('B' + (start + 1) + ':' + colLetter(COLS) + (start + 1));
      merges.push('B' + (start + 2) + ':' + colLetter(COLS) + (start + 2));
      merges.push('A' + start + ':A' + (start + 2));
    }

    // «хвост» листа, чтобы колонки имели одинаковую высоту
    while (r <= ROWS_TOTAL) {
      rowsXml.push('<row r="' + r + '" ht="' + ROW_H + '" customHeight="1">' + rowCells(r, COLS, styleIds.empty) + '</row>');
      r++;
    }

    const xml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
      'mc:Ignorable="x14ac" xmlns:x14ac="http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac">' +
      '<dimension ref="A1:' + colLetter(COLS) + ROWS_TOTAL + '"/>' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="15" x14ac:dyDescent="0.25"/>' +
      '<cols>' +
      '<col min="1" max="1" width="7" customWidth="1"/>' +
      '<col min="2" max="12" width="' + COL_W + '" customWidth="1"/>' +
      '</cols>' +
      '<sheetData>' + rowsXml.join('') + '</sheetData>' +
      (merges.length ? '<mergeCells count="' + merges.length + '">' + merges.map((m) => '<mergeCell ref="' + m + '"/>').join('') + '</mergeCells>' : '') +
      '<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>' +
      '<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0" horizontalDpi="300" verticalDpi="300"/>' +
      '</worksheet>';

    return { xml, slots, plan, rowsTotal: ROWS_TOTAL };
  };

  function fmtDate(serial, date1904) {
    const d = XIO.serialToDate(serial, date1904);
    return d ? XIO.fmtDate(d) : '';
  }

  /* ---------------------------------------------------------------
   * Drawing + media для фотографий
   * ------------------------------------------------------------- */
  /**
   * Построить drawing XML и список новых media.
   * @param slots   слоты из PH.sheetXml
   * @param photos  общий массив {dataUrl} в порядке пунктов
   * @returns { drawingXml, media: [{name, bytes, ext}], drawingRelsXml }
   */
  PH.buildDrawing = function (slots, mediaStartIndex) {
    const anchors = [];
    const media = [];
    const rels = [];
    let rid = 1;
    let imgNo = mediaStartIndex || 1;

    for (const s of slots) {
      if (s.photoIndex === null || s.photoIndex === undefined) continue;
      const it = s.item;
      const ph = it.photos && it.photos[s.photoIndex];
      if (!ph) continue;
      const parts = parseDataUrl(ph);
      if (!parts) continue;
      const ext = parts.ext;
      const name = 'photo' + imgNo + '.' + ext;
      imgNo++;
      media.push({ name, bytes: parts.bytes, ext });
      const id = 'rId' + rid;
      rels.push('<Relationship Id="' + id + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/' + name + '"/>');
      rid++;

      // координаты: слот s.row/col, ширина widthCols ячеек, высота heightRows строк
      const fromCol = s.col - 1;
      const fromRow = s.row - 1;
      // Ширина колонки задана в «символах» (как в Excel): 1 символ ≈ 7 пикселей
      // плюс 5 пикселей служебных. 1 пиксель = 9525 EMU.
      // Раньше символы умножались на 9525 напрямую — фото выходило в 7 раз
      // уже слота и не заполняло ячейку.
      const colPx = (chars) => Math.round(chars * 7 + 5);
      let slotWpx = 0;
      for (let c = s.col; c < s.col + s.widthCols; c++) {
        slotWpx += colPx(c === 1 ? 7 : COL_W);
      }
      const slotW = slotWpx * 9525;
      // Высота строки в пунктах (pt): 1 pt = 12700 EMU
      const slotH = Math.round(s.heightRows * ROW_H * 12700);
      // Фото заполняет слот ЦЕЛИКОМ (как в Excel «Растянуть»): картинка
      // растягивается по размеру ячейки, без пропорций и без полей.
      // Раньше вписывалось с сохранением пропорций и отступами — из-за этого
      // оставались пустые места, и выглядело как «не под размер ячейки».
      const w = slotW;
      const h = slotH;
      const offX = 0;
      const offY = 0;

      // ВАЖНО: дваCellAnchor считается от границ ячеек. Если «to» указывает на
      // ту же колонку/строку с тем же отступом, Excel схлопывает картинку
      // (высота 0). Поэтому задаём абсолютный размер через oneCellAnchor.
      anchors.push(
        '<xdr:oneCellAnchor>' +
        '<xdr:from><xdr:col>' + fromCol + '</xdr:col><xdr:colOff>' + offX + '</xdr:colOff>' +
        '<xdr:row>' + fromRow + '</xdr:row><xdr:rowOff>' + offY + '</xdr:rowOff></xdr:from>' +
        '<xdr:ext cx="' + w + '" cy="' + h + '"/>' +
        '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="' + (100 + rid) + '" name="Фото несоответствия ' + s.item.num + '"/>' +
        '<xdr:cNvPicPr><a:picLocks noChangeAspect="0"/></xdr:cNvPicPr></xdr:nvPicPr>' +
        '<xdr:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="' + id + '"/>' +
        '<a:stretch><a:fillRect/></a:stretch></xdr:blipFill>' +
        '<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="' + w + '" cy="' + h + '"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
        '<a:ln w="9525"><a:solidFill><a:srgbClr val="D5DBE3"/></a:solidFill></a:ln></xdr:spPr></xdr:pic>' +
        '<xdr:clientData/></xdr:oneCellAnchor>'
      );
    }

    if (!anchors.length) return { drawingXml: null, media: [], drawingRelsXml: null };

    const drawingXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
      '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
      'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' + anchors.join('') + '</xdr:wsDr>';
    const drawingRelsXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + rels.join('') + '</Relationships>';
    return { drawingXml, media, drawingRelsXml };
  };

  /** data:image/jpeg;base64,... -> { bytes, ext, width, height } */
  function parseDataUrl(dataUrl) {
    const m = /^data:image\/([a-z0-9+]+);base64,(.+)$/i.exec(dataUrl || '');
    if (!m) return null;
    const mime = m[1].toLowerCase();
    const ext = mime === 'jpeg' ? 'jpeg' : mime === 'png' ? 'png' : null;
    if (!ext) return null;
    const bytes = XIO.base64ToBytes(m[2]);
    const dim = imageSize(bytes, ext);
    return { bytes, ext, width: dim.w, height: dim.h };
  }

  /**
   * Размеры картинки из заголовка файла (без декодирования).
   * Нужны, чтобы сохранить пропорции при вставке.
   */
  function imageSize(b, ext) {
    try {
      if (ext === 'png') {
        if (b[0] === 0x89 && b[1] === 0x50) {
          return { w: (b[16] << 24 | b[17] << 16 | b[18] << 8 | b[19]) >>> 0, h: (b[20] << 24 | b[21] << 16 | b[22] << 8 | b[23]) >>> 0 };
        }
      } else {
        // JPEG: идём по маркерам до SOFn
        let i = 2;
        while (i < b.length - 9) {
          if (b[i] !== 0xff) { i++; continue; }
          const marker = b[i + 1];
          const len = (b[i + 2] << 8) | b[i + 3];
          if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
          }
          i += 2 + len;
        }
      }
    } catch (e) { /* ignore */ }
    return { w: 0, h: 0 };
  }

  PH.parseDataUrl = parseDataUrl;

  const root = typeof window !== 'undefined' ? window : global;
  root.PH = PH;
  if (typeof module !== 'undefined' && module.exports) module.exports = PH;
})(this);
