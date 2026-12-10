/**
 * digest.js — сводки и дайджест.
 *
 * Виды сводок:
 *   • по одному аудиту      — все пункты, несоответствия, фото, мероприятия;
 *   • по месяцу / кварталу / году — сравнение участков и динамика.
 *
 * Выгрузка — PDF через окно печати браузера («Сохранить как PDF»):
 * это не требует серверов и работает в любом браузере.
 */
(function (global) {
  'use strict';
  const DG = {};

  const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
    'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
  const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

  DG.MONTHS = MONTHS;
  DG.MONTHS_SHORT = MONTHS_SHORT;

  /* -------------------------------------------------------------
   * Отбор по периоду
   * ----------------------------------------------------------- */
  DG.periodOf = function (audit) {
    const d = XIO.serialToDate(audit.auditDateSerial, audit.date1904);
    if (!d) return null;
    return { year: d.getFullYear(), month: d.getMonth(), quarter: Math.floor(d.getMonth() / 3) + 1, date: d };
  };

  DG.inPeriod = function (audit, p) {
    const per = DG.periodOf(audit);
    if (!per) return false;
    if (!p) return true;
    if (p.year && per.year !== p.year) return false;
    if (p.month !== null && p.month !== undefined && per.month !== p.month) return false;
    if (p.quarter && per.quarter !== p.quarter) return false;
    if (p.from || p.to) {
      const t = per.date.getTime();
      if (p.from && t < p.from.getTime()) return false;
      if (p.to && t > p.to.getTime()) return false;
    }
    return true;
  };

  DG.label = function (p) {
    if (!p) return 'Все периоды';
    if (p.from || p.to) {
      const f = (d) => (d ? XIO.fmtDate(d) : '…');
      return 'Период ' + f(p.from) + ' — ' + f(p.to);
    }
    const parts = [];
    if (p.quarter) parts.push(p.quarter + ' квартал');
    if (p.month !== null && p.month !== undefined) parts.push(MONTHS[p.month]);
    if (p.year) parts.push(String(p.year));
    return parts.length ? parts.join(' ') : 'Все периоды';
  };

  /** Процент и цветовая оценка */
  DG.score = function (audit) {
    const r = EX.computeScore(audit);
    return { ratio: r.ratio, percent: r.percent, sum: r.sum, count: r.count };
  };

  DG.level = function (pct) {
    if (pct === null || pct === undefined || isNaN(pct)) return 'na';
    if (pct < 85) return 'bad';
    if (pct < 92) return 'warn';
    return 'ok';
  };

  /* -------------------------------------------------------------
   * Сводка по одному аудиту
   * ----------------------------------------------------------- */
  DG.auditDigest = function (audit) {
    const sc = DG.score(audit);
    const items = audit.items || [];
    const bad = items.filter((i) => i.score === 0);
    const na = items.filter((i) => i.score === 'NA');
    const empty = items.filter((i) => i.score === null);
    const ok = items.filter((i) => i.score === 3);
    const sections = (audit.sections || []).map((s) => {
      const its = s.items || [];
      const sbad = its.filter((i) => i.score === 0).length;
      const sc2 = its.filter((i) => typeof i.score === 'number');
      const sum = sc2.reduce((a, i) => a + i.score, 0);
      return {
        title: s.title,
        count: its.length,
        bad: sbad,
        percent: sc2.length ? (sum / (sc2.length * 3)) * 100 : null,
      };
    });
    return {
      kind: 'audit',
      audit,
      score: sc,
      level: DG.level(sc.percent),
      counts: { ok: ok.length, bad: bad.length, na: na.length, empty: empty.length, total: items.length },
      nonconformities: bad.map((i) => ({
        num: i.num, text: i.text, doc: i.doc, comment: i.comment,
        photos: (i.photos || []).slice(0, 4),
      })),
      sections,
      actions: (audit.actions || []).filter((a) => {
        const t = String(a.task || '').replace(/[\s\u25ba\u25b6►]/g, '');
        return t.length > 0;   // шаблонные строки-заготовки «►» не печатаем
      }),
      period: DG.periodOf(audit),
    };
  };

  /* -------------------------------------------------------------
   * Сводка по периоду (месяц / квартал / год)
   * ----------------------------------------------------------- */
  DG.periodDigest = function (audits, period) {
    const list = audits.filter((a) => DG.inPeriod(a, period));
    // по участкам — берём последний аудит участка в периоде
    const byArea = {};
    for (const a of list) {
      const key = (a.name || a.code || '—').trim();
      const t = (DG.periodOf(a) || { date: new Date(0) }).date.getTime();
      if (!byArea[key] || t > byArea[key].t) byArea[key] = { t, audit: a };
    }
    const areas = Object.keys(byArea).map((k) => {
      const a = byArea[k].audit;
      const sc = DG.score(a);
      return {
        key: k,
        name: k,
        code: a.code,
        date: (DG.periodOf(a) || {}).date,
        percent: sc.percent,
        level: DG.level(sc.percent),
        bad: (a.items || []).filter((i) => i.score === 0).length,
        auditId: a.id,
      };
    }).sort((x, y) => (x.percent === null ? 101 : x.percent) - (y.percent === null ? 101 : y.percent));

    const vals = areas.map((a) => a.percent).filter((v) => typeof v === 'number');
    const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    const worst = areas.length ? areas[0] : null;
    const best = areas.length ? areas[areas.length - 1] : null;
    const belowThreshold = areas.filter((a) => typeof a.percent === 'number' && a.percent < 85);

    // динамика по месяцам (в пределах года периода)
    const year = (period && period.year) || new Date().getFullYear();
    const monthly = [];
    for (let m = 0; m < 12; m++) {
      const ma = audits.filter((a) => {
        const p = DG.periodOf(a);
        return p && p.year === year && p.month === m;
      });
      const v = ma.map((a) => DG.score(a).percent).filter((x) => !isNaN(x));
      monthly.push({ month: m, count: ma.length, avg: v.length ? v.reduce((x, y) => x + y, 0) / v.length : null });
    }

    const allBad = [];
    for (const a of list) {
      for (const i of a.items || []) {
        if (i.score === 0) allBad.push({ area: a.name, code: a.code, num: i.num, text: i.text, comment: i.comment, photos: (i.photos || []).length });
      }
    }

    return {
      kind: 'period',
      period,
      periodLabel: DG.label(period),
      year,
      total: list.length,
      areas,
      avg,
      avgLevel: DG.level(avg),
      worst,
      best,
      belowThreshold,
      monthly,
      nonconformities: allBad,
      audits: list,
    };
  };

  /* -------------------------------------------------------------
   * HTML для печати / PDF
   * ----------------------------------------------------------- */
  const CSS = `
    @page { size: A4; margin: 14mm 12mm; }
    * { box-sizing: border-box; }
    body { font-family: "Segoe UI", Arial, sans-serif; color: #17202a; margin: 0; font-size: 11pt; }
    .sheet { max-width: 190mm; margin: 0 auto; }
    h1 { font-size: 20pt; margin: 0 0 2mm; color: #0f3057; }
    h2 { font-size: 13pt; margin: 7mm 0 2mm; padding-bottom: 1.5mm; border-bottom: 2px solid #1f6feb; color: #0f3057; }
    h3 { font-size: 11pt; margin: 4mm 0 1.5mm; }
    .meta { color: #667085; font-size: 9.5pt; margin-bottom: 4mm; }
    .brandbar { display: flex; align-items: center; gap: 4mm; border-bottom: 3px solid #1f6feb; padding-bottom: 3mm; margin-bottom: 5mm; }
    .brandbar img { height: 13mm; }
    .brandbar .t { flex: 1; }
    .brandbar .t b { display: block; font-size: 13pt; color: #0f3057; }
    .brandbar .t span { color: #667085; font-size: 9pt; }
    .kpis { display: flex; gap: 4mm; margin: 4mm 0 6mm; }
    .kpi { flex: 1; border: 1px solid #d5dbe3; border-radius: 2.5mm; padding: 3mm; text-align: center; }
    .kpi .v { font-size: 19pt; font-weight: 700; line-height: 1.1; }
    .kpi .l { font-size: 8.5pt; color: #667085; }
    .ok { color: #1a7f37; } .warn { color: #b54708; } .bad { color: #c62828; } .na { color: #667085; }
    .bg-ok { background: #e9f7ec; } .bg-warn { background: #fff4e5; } .bg-bad { background: #fdecec; }
    table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
    th { background: #f1f4f8; text-align: left; padding: 2mm; border-bottom: 1px solid #d5dbe3; font-size: 9pt; }
    td { padding: 2mm; border-bottom: 1px solid #eef1f5; vertical-align: top; }
    td.num, th.num { text-align: center; white-space: nowrap; }
    .pill { display: inline-block; padding: .6mm 2.2mm; border-radius: 3mm; font-size: 8.5pt; font-weight: 700; }
    .nc { border-left: 3px solid #c62828; padding: 2mm 0 2mm 3mm; margin: 2.5mm 0; page-break-inside: avoid; }
    .nc .t { font-weight: 600; }
    .nc .c { color: #444; font-size: 9.5pt; margin-top: 1mm; }
    .nc .p { display: flex; gap: 2mm; margin-top: 2mm; flex-wrap: wrap; }
    .nc .p img { width: 30mm; height: 22mm; object-fit: cover; border-radius: 1.5mm; border: 1px solid #d5dbe3; }
    .photos-grid { display: flex; flex-wrap: wrap; gap: 2.5mm; }
    .photos-grid figure { margin: 0; width: 42mm; page-break-inside: avoid; }
    .photos-grid img { width: 100%; height: 32mm; object-fit: cover; border-radius: 1.5mm; border: 1px solid #d5dbe3; }
    .photos-grid figcaption { font-size: 8pt; color: #667085; margin-top: 1mm; }
    .bars { margin-top: 3mm; }
    .bar-row { display: flex; align-items: center; gap: 3mm; margin-bottom: 2mm; font-size: 9.5pt; }
    .bar-row .n { width: 48mm; flex: 0 0 auto; }
    .bar-row .b { flex: 1; height: 5mm; background: #eef1f5; border-radius: 3mm; overflow: hidden; }
    .bar-row .b i { display: block; height: 100%; border-radius: 3mm; }
    .bar-row .v { width: 15mm; text-align: right; font-weight: 700; }
    .foot { margin-top: 8mm; border-top: 1px solid #d5dbe3; padding-top: 2mm; font-size: 8.5pt; color: #98a2b3; }
    .noprint { text-align: center; margin: 6mm 0; }
    .noprint button { font: inherit; padding: 3mm 6mm; border-radius: 2mm; border: 0; background: #1f6feb; color: #fff; cursor: pointer; font-weight: 600; }
    @media print { .noprint { display: none !important; } body { -webkit-print-color-adjust: exact; print-color-adjust: exact; } }
  `;

  function escHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function pill(text, cls) {
    return '<span class="pill ' + (cls === 'ok' ? 'bg-ok ok' : cls === 'warn' ? 'bg-warn warn' : cls === 'bad' ? 'bg-bad bad' : '') + '">' + escHtml(text) + '</span>';
  }

  function brandBar(logoDataUrl) {
    return '<div class="brandbar">' +
      (logoDataUrl ? '<img src="' + logoDataUrl + '" alt="ML GROUP">' : '') +
      '<div class="t"><b>ООО «Презент упаковка»</b><span>Расширенный аудит площадки</span></div>' +
      '<div style="text-align:right;color:#667085;font-size:9pt">дайджест</div></div>';
  }

  DG.css = CSS;

  /** HTML дайджеста по одному аудиту */
  DG.auditHtml = function (digest, opts) {
    opts = opts || {};
    const a = digest.audit;
    const d = digest.period ? XIO.fmtDate(digest.period.date) : '';
    const pct = digest.score.count ? digest.score.percent.toFixed(1) : '—';

    let h = '<div class="sheet">' + brandBar(opts.logo);
    h += '<h1>' + escHtml(a.name || 'Аудит') + '</h1>';
    h += '<div class="meta">' + escHtml(a.code || '') +
      (d ? ' · дата аудита: ' + d : '') +
      (a.commission ? ' · комиссия: ' + escHtml(a.commission) : '') +
      (a.representative ? ' · представитель участка: ' + escHtml(a.representative) : '') +
      '</div>';

    h += '<div class="kpis">' +
      '<div class="kpi"><div class="v ' + digest.level + '">' + pct + '%</div><div class="l">Итоговая оценка</div></div>' +
      '<div class="kpi"><div class="v">' + digest.counts.ok + '</div><div class="l">соответствует</div></div>' +
      '<div class="kpi"><div class="v bad">' + digest.counts.bad + '</div><div class="l">не соответствует</div></div>' +
      '<div class="kpi"><div class="v">' + digest.counts.empty + '</div><div class="l">не заполнено</div></div>' +
      '</div>';

    h += '<h2>Оценка по разделам</h2><table><thead><tr><th>Раздел</th><th class="num">Пунктов</th>' +
      '<th class="num">Несоответствий</th><th class="num">Соответствие</th></tr></thead><tbody>';
    for (const s of digest.sections) {
      h += '<tr><td>' + escHtml(s.title || 'Пункты контроля') + '</td>' +
        '<td class="num">' + s.count + '</td>' +
        '<td class="num">' + (s.bad ? '<b class="bad">' + s.bad + '</b>' : '0') + '</td>' +
        '<td class="num">' + (s.percent === null ? '—' : s.percent.toFixed(0) + '%') + '</td></tr>';
    }
    h += '</tbody></table>';

    if (digest.nonconformities.length) {
      h += '<h2>Выявленные несоответствия (' + digest.nonconformities.length + ')</h2>';
      digest.nonconformities.forEach((nc, i) => {
        h += '<div class="nc"><div class="t">' + (i + 1) + '. Пункт ' + escHtml(nc.num) + '. ' + escHtml(nc.text) + '</div>';
        if (nc.comment) h += '<div class="c">' + escHtml(nc.comment) + '</div>';
        if (nc.doc) h += '<div class="c" style="color:#667085">Основание: ' + escHtml(nc.doc) + '</div>';
        if (nc.photos.length) {
          h += '<div class="p">' + nc.photos.map((p) => '<img src="' + p + '">').join('') + '</div>';
        }
        h += '</div>';
      });
    } else {
      h += '<h2>Несоответствия</h2><p class="ok"><b>Не выявлено.</b></p>';
    }

    if (digest.actions.length) {
      h += '<h2>Мероприятия по результатам</h2><table><thead><tr><th class="num">№</th><th>Задача / проблема</th>' +
        '<th>Ответственный</th><th>Контрольная дата</th><th>Статус</th></tr></thead><tbody>';
      digest.actions.forEach((act, i) => {
        const due = XIO.serialToDate(act.dueSerial, a.date1904);
        h += '<tr><td class="num">' + escHtml(act.num || i + 1) + '</td>' +
          '<td>' + escHtml(act.task) + '</td>' +
          '<td>' + escHtml(act.owner || '') + '</td>' +
          '<td>' + (due ? XIO.fmtDate(due) : '') + '</td>' +
          '<td>' + escHtml(act.status || '') + '</td></tr>';
      });
      h += '</tbody></table>';
    }

    if (a.generalComment) {
      h += '<h2>Комментарии к результатам проверки</h2><p>' + escHtml(a.generalComment).replace(/\n/g, '<br>') + '</p>';
    }

    h += '<div class="foot">Документ сформирован в приложении «Чек-листы расширенного аудита» · ' +
      new Date().toLocaleString('ru-RU') + '</div></div>';
    return h;
  };

  /** HTML дайджеста по периоду */
  DG.periodHtml = function (digest, opts) {
    opts = opts || {};
    const avgTxt = digest.avg === null ? '—' : digest.avg.toFixed(1) + '%';

    let h = '<div class="sheet">' + brandBar(opts.logo);
    h += '<h1>Результаты расширенного аудита</h1>';
    h += '<div class="meta">Период: <b>' + escHtml(digest.periodLabel) + '</b> · аудитов: ' + digest.total +
      ' · участков: ' + digest.areas.length + '</div>';

    h += '<div class="kpis">' +
      '<div class="kpi"><div class="v ' + digest.avgLevel + '">' + avgTxt + '</div><div class="l">Средняя оценка</div></div>' +
      '<div class="kpi"><div class="v">' + digest.total + '</div><div class="l">проведено аудитов</div></div>' +
      '<div class="kpi"><div class="v bad">' + digest.belowThreshold.length + '</div><div class="l">участков ниже 85 %</div></div>' +
      '<div class="kpi"><div class="v">' + digest.nonconformities.length + '</div><div class="l">несоответствий</div></div>' +
      '</div>';

    if (digest.areas.length) {
      h += '<h2>Результаты по участкам</h2><table><thead><tr><th>Участок</th><th class="num">Оценка</th>' +
        '<th class="num">Несоотв.</th><th class="num">Дата аудита</th></tr></thead><tbody>';
      for (const a of digest.areas) {
        h += '<tr><td>' + escHtml(a.name) + '<div style="color:#98a2b3;font-size:8.5pt">' + escHtml(a.code || '') + '</div></td>' +
          '<td class="num">' + pill(a.percent === null ? '—' : a.percent.toFixed(1) + '%', a.level) + '</td>' +
          '<td class="num">' + (a.bad ? '<b class="bad">' + a.bad + '</b>' : '0') + '</td>' +
          '<td class="num">' + (a.date ? XIO.fmtDate(a.date) : '') + '</td></tr>';
      }
      h += '</tbody></table>';

      h += '<h2>Диаграмма соответствия</h2><div class="bars">';
      for (const a of digest.areas.slice().reverse()) {
        const p = a.percent === null ? 0 : Math.max(0, Math.min(100, a.percent));
        const color = a.level === 'bad' ? '#c62828' : a.level === 'warn' ? '#e5a13a' : '#1a7f37';
        h += '<div class="bar-row"><span class="n">' + escHtml(a.name.slice(0, 42)) + '</span>' +
          '<span class="b"><i style="width:' + p + '%;background:' + color + '"></i></span>' +
          '<span class="v">' + (a.percent === null ? '—' : a.percent.toFixed(1) + '%') + '</span></div>';
      }
      h += '</div>';
    }

    // динамика по месяцам года
    const hasMonthly = digest.monthly.some((m) => m.avg !== null);
    if (hasMonthly) {
      h += '<h2>Динамика по месяцам, ' + digest.year + '</h2><table><thead><tr><th>Месяц</th>' +
        '<th class="num">Аудитов</th><th class="num">Средняя оценка</th></tr></thead><tbody>';
      for (const m of digest.monthly) {
        if (m.avg === null) continue;
        h += '<tr><td>' + MONTHS[m.month] + '</td><td class="num">' + m.count + '</td>' +
          '<td class="num">' + pill(m.avg.toFixed(1) + '%', DG.level(m.avg)) + '</td></tr>';
      }
      h += '</tbody></table>';
    }

    if (digest.nonconformities.length) {
      h += '<h2>Несоответствия за период (' + digest.nonconformities.length + ')</h2>' +
        '<table><thead><tr><th class="num">№</th><th>Участок</th><th>Пункт / несоответствие</th><th class="num">Фото</th></tr></thead><tbody>';
      let n = 0;
      for (const nc of digest.nonconformities) {
        n++;
        h += '<tr><td class="num">' + n + '</td><td>' + escHtml(nc.area) + '</td>' +
          '<td><b>Пункт ' + escHtml(nc.num) + '.</b> ' + escHtml(XIO.shortTitle(nc.text, 16)) +
          (nc.comment ? '<div style="color:#667085;font-size:9pt">' + escHtml(nc.comment) + '</div>' : '') + '</td>' +
          '<td class="num">' + (nc.photos || 0) + '</td></tr>';
      }
      h += '</tbody></table>';
    }

    // фотографии периода
    const photos = [];
    for (const a of digest.audits) {
      for (const it of a.items || []) {
        if (it.score === 0 && it.photos) {
          for (const p of it.photos) photos.push({ src: p, area: a.name, num: it.num });
        }
      }
    }
    if (photos.length && opts.includePhotos !== false) {
      h += '<h2>Фотоматериалы (' + photos.length + ')</h2><div class="photos-grid">';
      for (const p of photos.slice(0, 40)) {
        h += '<figure><img src="' + p.src + '"><figcaption>' + escHtml(p.area) + ' · п. ' + escHtml(p.num) + '</figcaption></figure>';
      }
      h += '</div>';
    }

    h += '<div class="foot">Документ сформирован в приложении «Чек-листы расширенного аудита» · ' +
      new Date().toLocaleString('ru-RU') + '</div></div>';
    return h;
  };

  /* -------------------------------------------------------------
   * Открыть дайджест для печати / сохранения в PDF
   * ----------------------------------------------------------- */
  DG.open = function (title, bodyHtml, opts) {
    opts = opts || {};
    const w = window.open('', '_blank');
    if (!w) {
      return { blocked: true };
    }
    const html = '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>' + escHtml(title) + '</title>' +
      '<style>' + CSS + '</style></head><body>' +
      '<div class="noprint"><button onclick="window.print()">🖨 Сохранить в PDF / Печать</button>' +
      '<span style="margin-left:10px;color:#667085;font-size:10pt">В диалоге печати выберите «Сохранить как PDF»</span></div>' +
      bodyHtml + '</body></html>';
    w.document.open();
    w.document.write(html);
    w.document.close();
    return { blocked: false, win: w };
  };

  const root = typeof window !== 'undefined' ? window : global;
  root.DG = DG;
  if (typeof module !== 'undefined' && module.exports) module.exports = DG;
})(this);
