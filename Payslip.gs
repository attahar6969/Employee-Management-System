/**
 * Payslip.gs  (NEW FILE)  -  Admin payslips built live from the attendance register.
 *
 * HOW THE PAY IS WORKED OUT (fixed monthly salary, "loss of pay" method)
 *  - Gross salary = "Gross Salary" in the EMPLOYEE DETAILS sheet (monthly, read live).
 *  - Day rate     = salary / 30   (setting PAYSLIP_DAY_BASIS: 30, or MONTH_DAYS = actual days in the month).
 *  - Loss-of-pay days = Absent + half-day absent halves + Pending-approval days + days before joining
 *                       + Other Leave (only when OTHER_LEAVE_TREATMENT = Unpaid).
 *  - Present, Half day (0.5), Weekly off, Paid holiday, CL and SL are paid, so they cost nothing.
 *  - Penalties: each Unauthorized Leave incident dated in the month deducts
 *               (Salary Deduction days x day rate) + Additional Penalty (setting PAYSLIP_INCLUDE_PENALTY).
 *  - Net pay = salary - loss of pay - penalties (never below 0), rounded to the nearest rupee.
 *  Nothing is stored. Every time a slip is opened it is recalculated from ATTENDANCE, so correcting a day in
 *  Attendance > Daily list changes the slip at once.
 *
 * WHO CAN SEE IT: Owner always. Normal Admins only if PAYSLIP_ADMIN_VIEW = Yes (Owner changes it in Settings).
 */

function payslipAllowed_(ctx) { return ctx.adminRole === 'OWNER' || SB_('PAYSLIP_ADMIN_VIEW'); }

function ordinal_(n) { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

/** Penalty items per employee for one month. Settings > Penalty is the only source of amounts. */
function payslipPenaltyCalc_(firstIso, lastIso, cutoffIso) {
  const una = readAll_('UNA').filter(u => u['From Date'] instanceof Date && u['To Date'] instanceof Date);
  const byEmp = {};
  una.forEach(u => { const e = String(u['Employee ID']); (byEmp[e] = byEmp[e] || []).push(u); });
  const inMonth = {}, dm = unaDateMap_();
  Object.keys(dm).forEach(k => {
    const d = k.split('|')[1];
    if (d < firstIso || d > cutoffIso) return;
    inMonth[dm[k].id] = (inMonth[dm[k].id] || 0) + 1;
  });
  const keyOf = u => iso_(u['Incident Date'] instanceof Date ? u['Incident Date'] : u['From Date']) + '|' + String(u['Incident ID']);
  const out = {};
  Object.keys(byEmp).forEach(emp => {
    const list = byEmp[emp].slice().sort((a, b) => keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0);
    list.forEach((u, i) => {
      const id = String(u['Incident ID']), fromIso = iso_(u['From Date']);
      const days = inMonth[id] || 0;
      const first = fromIso >= firstIso && fromIso <= cutoffIso;
      if (!days && !first) return;
      const occ = i + 1, n = Math.min(occ, 3);
      const dur = Math.round((u['To Date'] - u['From Date']) / 86400000) + 1;
      const penDays = SN_('PEN' + n + '_DAYS'), amt = SN_('PEN' + n + '_AMOUNT');
      const extra = first ? Math.max(0, penDays - dur) : 0;
      (out[emp] = out[emp] || []).push({ id: id, occ: occ, days: r2_(days + extra), amount: first ? amt : 0 });
    });
  });
  return out;
}
function penSnapLoad_(ym) {
  try { const s = PropertiesService.getScriptProperties().getProperty('PENSNAP_' + ym); return s ? JSON.parse(s) : null; } catch (e) { return null; }
}
function penSnapSave_(ym, y, m) {
  try {
    const f = iso_(new Date(y, m - 1, 1)), l = iso_(new Date(y, m, 0));
    PropertiesService.getScriptProperties().setProperty('PENSNAP_' + ym, JSON.stringify(payslipPenaltyCalc_(f, l, l)));
  } catch (e) { log_({ role: 'SYSTEM' }, 'PENALTY_SNAPSHOT_FAILED', 'PAYSLIP', ym, '', '', String(e), 'ERROR'); }
}
function penFlag_(p) { return p && p.pen === 'ON' ? true : (p && p.pen === 'OFF' ? false : undefined); }

/** 1234567.5 -> "12,34,567.50" */
function inr_(n) {
  n = Math.round((Number(n) || 0) * 100) / 100;
  const neg = n < 0; n = Math.abs(n);
  const parts = n.toFixed(2).split('.');
  const i = parts[0], last3 = i.slice(-3);
  let rest = i.slice(0, -3);
  if (rest) rest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',') + ',';
  return (neg ? '-' : '') + rest + last3 + '.' + parts[1];
}

/**
 * Pure calculation (no sheet access).
 * o = { salary, y, m, t (register totals), preJoin, ended, basis, olPaid, pen:[{id,days,amount}] }
 */
function payslipCompute_(o) {
  const dim = new Date(o.y, o.m, 0).getDate();
  const base = o.basis === 'MONTH_DAYS' ? dim : 30;
  const salary = Number(o.salary) > 0 ? Number(o.salary) : 0;
  const hasSal = salary > 0;
  const rate = hasSal ? salary / base : 0;
  const t = o.t, warnings = [];
  const unpaidOl = o.olPaid ? 0 : (t.ol || 0);
  const lop = r2_((t.absent || 0) + unpaidOl + (t.pending || 0) + (o.preJoin || 0) + (o.gapDays || 0));
  const lopAmt = hasSal ? Math.min(salary, r2_(lop * rate)) : 0;
  const penalties = [];
  (o.pen || []).forEach(p => {
    if ((p.days || 0) > 0) penalties.push({ label: 'Unauthorized Leave ' + p.id + ' (' + p.days + (Number(p.days) === 1 ? ' day' : ' days') + ' salary)', amount: hasSal ? r2_(p.days * rate) : 0 });
    if ((p.amount || 0) > 0) penalties.push({ label: 'Unauthorized Leave Penalty - ' + ordinal_(p.occ) + ' Occurrence', amount: r2_(p.amount) });
  });
  const penTotal = r2_(penalties.reduce((s, x) => s + x.amount, 0));
  const accrual = (!o.ended || o.cut) && o.paidDays != null;
  const earned = hasSal ? (accrual ? Math.min(salary, r2_(o.paidDays * rate)) : r2_(salary - lopAmt)) : 0;
  const net = hasSal ? Math.max(0, Math.round(earned - penTotal)) : null;
  if (!hasSal) warnings.push('Gross Salary not found in EMPLOYEE DETAILS');
  if (t.pending > 0) warnings.push(t.pending + ' day(s) waiting for approval are not paid yet');
  if (!o.ended) warnings.push('Month not finished, provisional');
  return {
    accrual: accrual, earned: earned, paidDays: o.paidDays || 0,
    daysInMonth: dim, base: base, rate: r2_(rate), salary: salary, lop: lop, lopAmt: lopAmt, preJoin: o.preJoin || 0, gapDays: o.gapDays || 0,
    penalties: penalties, penTotal: penTotal, deductions: accrual ? penTotal : r2_(lopAmt + penTotal), net: net, warnings: warnings, provisional: !o.ended,
    att: { present: t.present, half: t.half, absent: t.absent, cl: t.cl, sl: t.sl, ol: t.ol, holidays: t.holidays, weekOff: t.weekOff, pending: t.pending }
  };
}

/** Recounts the attendance summary only for days up to today (and from the joining date), for an unfinished month. */
function payslipCountsToDate_(r, days, todayIso, jd) {
  const t = { present: 0, half: 0, absent: 0, cl: 0, sl: 0, ol: 0, holidays: 0, weekOff: 0, pending: 0, ul: 0 };
  days.forEach((d, i) => {
    if (d.date > todayIso) return;          // future days are not counted anywhere
    if (jd && d.date < jd) return;          // days before joining are not counted
    switch (r.c[i]) {
      case 'P':  t.present += 1; break;
      case 'H':  t.present += 0.5; t.absent += 0.5; t.half += 1; break;
      case 'A':  t.absent += 1; break;
      case 'CL': t.cl += 1; break;
      case 'SL': t.sl += 1; break;
      case 'OL': t.ol += 1; break;
      case 'PH': t.holidays += 1; break;    // a Sunday that is also a holiday is coded PH, so it counts once, here
      case 'W':  t.weekOff += 1; break;
      case 'PA': t.pending += 1; break;
      case 'UL': t.ul += 1; break;
    }
  });
  return t;
}

/** Reads every sheet once and returns a slip object for each employee of the month. */
function payslipBaseRaw_(pm, ctx, forEmployee, opt) {
  opt = opt || {};
  const penOn = opt.penOn === undefined ? SB_('PAYSLIP_INCLUDE_PENALTY') : !!opt.penOn;
  const reg = attRegisterData_(pm.y, pm.m);
  let sal = {}, salErr = '';
  const props = PropertiesService.getScriptProperties();
  try {
    sal = bonusSalaryMap_();
    if (!Object.keys(sal).length) throw new Error('Salary list came back empty');
    const js = JSON.stringify(sal);
    if (props.getProperty('SAL_LASTGOOD') !== js) props.setProperty('SAL_LASTGOOD', js);
  } catch (e) {
    salErr = e && e.message ? e.message : String(e);
    try { sal = JSON.parse(props.getProperty('SAL_LASTGOOD') || '{}'); } catch (x) { sal = {}; }
  }
  const emps = {};
  readAll_('EMP').forEach(e => { emps[String(e['Employee ID'])] = e; });
  const firstIso = iso_(new Date(pm.y, pm.m - 1, 1)), lastIso = iso_(new Date(pm.y, pm.m, 0));
  const todayIso0 = iso_(today_());
  const cutoffIso = reg.ended ? lastIso : (todayIso0 < lastIso ? todayIso0 : lastIso);
  let pen = {};
  if (penOn) pen = (attFinal_(pm.ym) && penSnapLoad_(pm.ym)) || payslipPenaltyCalc_(firstIso, lastIso, cutoffIso);
  // Festival Bonus: added in the month of its Payment Date, only when Processed/Paid, with an amount, and the admin may see bonus details.
  const bon = {};
  if (SB_('PAYSLIP_INCLUDE_BONUS') && (forEmployee || (ctx && bonusAllowed_(ctx)))) {
    readAll_('BON').forEach(b => {
      const d = b['Payment Date'], amt = Number(b['Bonus Amount']);
      if (!(d instanceof Date) || !(amt > 0) || !(Number(b['Eligible CL Count']) > 0)) return;
      if (b['Status'] !== 'Processed' && b['Status'] !== 'Paid') return;
      const k = iso_(d);
      if (k < firstIso || k > lastIso) return;
      bon[String(b['Employee ID'])] = { amount: amt, label: 'Festival Bonus ' + b['Bonus Year'] + ' (' + b['Eligible CL Count'] + ' eligible CL)' };
    });
  }
  // Extra work: per-day amounts set by Admin, counted only while EXTRA_WORK_ENABLED = Yes
  const exw = {};
  if (SB_('EXTRA_WORK_ENABLED')) {
    readAll_('EXW').forEach(x => {
      if (String(x['Voided']) === 'Yes' || !(x['Date'] instanceof Date)) return;
      const k = iso_(x['Date']), amt = Number(x['Amount']) || 0;
      if (k < firstIso || k > lastIso || !(amt > 0)) return;
      const o = exw[String(x['Employee ID'])] || (exw[String(x['Employee ID'])] = { amount: 0, days: 0 });
      o.amount = r2_(o.amount + amt); o.days++;
    });
  }
  // payments are attached later by payslipAll_ (PayEngine.gs)
  const olPaid = S_('OTHER_LEAVE_TREATMENT') === 'Paid', basis = S_('PAYSLIP_DAY_BASIS') === 'MONTH_DAYS' ? 'MONTH_DAYS' : '30';
const slips = reg.rows.filter(r => {
  const ii = inactiveIso_(emps[r.id]);
  return !(ii && ii < firstIso);            // month starts after inactive date: no payslip
}).map(r => {
  const e = emps[r.id] || {};
  const jd = e['Joining Date'] instanceof Date ? iso_(e['Joining Date']) : '';
  const preJoin = jd ? reg.days.filter(d => d.date < jd).length : 0;
  const todayIso = iso_(today_());
  const inIso = inactiveIso_(e);
  const cut = !!inIso && inIso < lastIso;                       // stopped inside this month
  const endIso = inIso && inIso < todayIso ? inIso : todayIso;  // last counted day
  const cv = { P: 1, H: 0.5, CL: 1, SL: 1, PH: 1, W: 1, OL: olPaid ? 1 : 0, UL: penOn ? 1 : 0 };
  const gap = payslipGapRange_(e);
  const isGap = dt => !!gap && dt > gap.from && dt < gap.to;
  const gapDays = reg.days.filter(d => isGap(d.date) && d.date <= endIso && (!jd || d.date >= jd)).length;
  const codes = r.c.map((c, i) => isGap(reg.days[i].date) ? '' : c);
  let paidDays = 0;
  reg.days.forEach((d, i) => {
    if (d.date > endIso) return;
    if (jd && d.date < jd) return;
    paidDays += cv[codes[i]] || 0;
  });
  const tt0 = (reg.ended && !cut && !gapDays) ? r.t : payslipCountsToDate_({ c: codes }, reg.days, endIso, jd);
  const tt = Object.assign({}, tt0);
  if (!penOn) tt.absent = r2_((tt.absent || 0) + (tt.ul || 0));
  const s = payslipCompute_({ paidDays: paidDays, cut: cut, gapDays: gapDays, salary: sal[r.id], y: pm.y, m: pm.m, t: tt, preJoin: preJoin, ended: reg.ended, basis: basis, olPaid: olPaid, pen: pen[r.id] || [] });
  s.gapRange = gap && gapDays ? gap : null;
  s.bonus = bon[r.id] || null;
  s.paid = null;
  if (s.bonus && s.net !== null) s.net = r2_(s.net + s.bonus.amount);
  s.extra = exw[r.id] || null;
  if (s.extra && s.net !== null) s.net = r2_(s.net + s.extra.amount);
  s.empId = r.id; s.name = r.name; s.dept = r.dept; s.desig = String(e['Designation'] || ''); s.status = r.status;
  s.inactive = r.status !== 'Active'; s.inactiveFrom = inIso;
  s.joining = jd; s.codes = r.c;
  return s;
});
  return { slips: slips, ended: reg.ended, days: reg.days, salErr: salErr, finalized: attFinal_(pm.ym), penOn: penOn };
}

function payslipMonthNav_(pm) {
  const t = today_(), prev = new Date(pm.y, pm.m - 2, 1), next = new Date(pm.y, pm.m, 1);
  const key = x => x.getFullYear() + '-' + pad_(x.getMonth() + 1, 2);
  const isCur = pm.y === t.getFullYear() && pm.m === t.getMonth() + 1;
  return { month: pm.ym, label: MONTHS_LONG_[pm.m - 1] + ' ' + pm.y, prev: key(prev), next: isCur ? '' : key(next) };
}

/* ================= ADMIN API ================= */


function adminPayslip_(ctx, p) {
  if (!payslipAllowed_(ctx)) fail_('Payslips are restricted to the Owner admin.');
  const pm = attParseMonth_(p), all = payslipAll_(pm, ctx, false, { penOn: penFlag_(p) });
  const s = all.slips.filter(x => String(x.empId) === String(p.empId))[0];
  if (!s) fail_('This employee has no attendance record for the selected month.');
  s.monthLabel = MONTHS_LONG_[pm.m - 1] + ' ' + pm.y;
  s.html = payslipHtml_(s);
  log_(ctx, 'PAYSLIP_VIEWED', 'PAYSLIP', s.empId + '/' + pm.ym, '', '', s.net === null ? 'No salary' : 'Net ' + s.net, 'SUCCESS');
  return plain_({ slip: { empId: s.empId, name: s.name, monthLabel: s.monthLabel, month: pm.ym, net: s.net, warnings: s.warnings, html: s.html, penOn: all.penOn, inactive: s.inactive } });
}

/** Real PDF for download. Uses Google's HTML to PDF converter, so the slip uses plain tables and inline styles. */
function adminPayslipPdf_(ctx, p) {
  if (!payslipAllowed_(ctx)) fail_('Payslips are restricted to the Owner admin.');
  const pm = attParseMonth_(p), all = payslipAll_(pm, ctx, false, { penOn: penFlag_(p) });
  const s = all.slips.filter(x => String(x.empId) === String(p.empId))[0];
  if (!s) fail_('This employee has no attendance record for the selected month.');
  s.monthLabel = MONTHS_LONG_[pm.m - 1] + ' ' + pm.y;
  const name = 'Payslip-' + s.empId + '-' + pm.ym + '.pdf';
  const blob = HtmlService.createHtmlOutput('<html><body style="margin:0">' + payslipHtml_(s, true) + '</body></html>').getBlob().getAs('application/pdf').setName(name);
  log_(ctx, 'PAYSLIP_DOWNLOADED', 'PAYSLIP', s.empId + '/' + pm.ym, '', '', 'PDF', 'SUCCESS');
  return { name: name, mime: 'application/pdf', data: Utilities.base64Encode(blob.getBytes()) };
}

/* ================= THE SLIP (one template for screen, print and PDF) ================= */
function payslipHtml_(s, forPdf) {
  const R = n => 'Rs ' + inr_(n);
  const PRINT_CSS = forPdf ? '' : '<style>@media print{' +
    'html,body{background:#fff !important}' +
    '.ps,.ps *{background:#fff !important;background-color:#fff !important;color:#000 !important;-webkit-print-color-adjust:economy;print-color-adjust:economy}' +
    '.ps td,.ps div{border-color:#000 !important}' +
    '.ps .ps-head{border:2px solid #000 !important}' +
    '.ps .ps-bar{background:#000 !important;background-color:#000 !important;height:3px !important}' +
    '.ps .ps-th{border-bottom:2px solid #000 !important;text-transform:uppercase}' +
    '.ps .ps-net{border:3px double #000 !important}' +
    '.ps .ps-note{border:1px dashed #000 !important}' +
    '.ps table{page-break-inside:avoid}' +
    '}</style>';
  const SCREEN_CSS = forPdf ? '' : '<style>@media screen and (max-width:760px){' +
    '.ps{padding:0 !important;font-size:12px !important;max-width:100% !important}' +
    '.ps table{max-width:100%}' +
    '.ps td{white-space:normal !important}' +
    '.ps-head td:first-child{font-size:16px !important}' +
    '.ps-head td{padding:12px !important}' +
    '.ps-d,.ps-d tbody{display:block;width:100%}' +
    '.ps-d tr{display:grid;grid-template-columns:44% 56%}' +
    '.ps-d td{width:auto !important;min-width:0;box-sizing:border-box}' +
    '.ps-d td.ps-e{display:none}' +
    '.ps-at>div{flex:1 1 25% !important}' +
    '.ps-ed,.ps-ed tbody{display:block;width:100%}' +
    '.ps-ed tr{display:flex;flex-wrap:wrap}' +
    '.ps-ed td{box-sizing:border-box;flex:1 1 55%;width:auto !important;min-width:0}' +
    '.ps-ed td[align=right]{flex:0 0 45%}' +
    '.ps-ed td.ps-e{display:none}' +
    '}</style>';
  const NAVY = '#0f3d5e', GOLD = '#e0a100', LINE = '#cfd8e3', SOFT = '#f4f7fa', HEAD = '#eaf0f6';
  const hasSal = s.salary > 0, a = s.att;
  const paidLeave = r2_((a.cl || 0) + (a.sl || 0));
  const tdS = 'padding:6px 8px;border:1px solid ' + LINE + ';';
  const lab = t => '<td' + (t === '' ? ' class="ps-e"' : '') + ' bgcolor="' + SOFT + '" style="' + tdS + 'background-color:' + SOFT + ';color:#4a5b6c;width:20%">' + esc_(t) + '</td>';
  const val = (t, bold) => '<td' + (t === '' ? ' class="ps-e"' : '') + ' style="' + tdS + 'width:30%;' + (bold ? 'font-weight:bold;' : '') + '">' + esc_(t) + '</td>';
  const title = t => '<div style="font-weight:bold;color:' + NAVY + ';font-size:13px;margin:16px 0 6px;padding-bottom:3px;border-bottom:2px solid ' + GOLD + '">' + t + '</div>';
  const joined = s.joining ? dmy_(parseYmd_(s.joining)) : '-';

  /* ---- header ---- */
  let h = PRINT_CSS + SCREEN_CSS + '<div class="ps" style="font-family:Arial,sans-serif;font-size:13px;color:#1f2d3a;max-width:760px;margin:0 auto;padding:8px">' +
    '<table class="ps-head" width="100%" cellpadding="0" cellspacing="0" bgcolor="' + NAVY + '" style="border-collapse:collapse;background-color:' + NAVY + ';-webkit-print-color-adjust:exact;print-color-adjust:exact">' +
    '<tr><td bgcolor="' + NAVY + '" style="padding:16px 18px;background-color:' + NAVY + ';color:#ffffff;font-size:21px;font-weight:bold">' + esc_(S_('COMPANY_NAME')) + '</td>' +
    '<td bgcolor="' + NAVY + '" align="right" style="padding:16px 18px;background-color:' + NAVY + ';color:#ffffff">' +
    '<div style="font-size:17px;font-weight:bold;letter-spacing:3px">PAYSLIP</div><div style="font-size:12px">' + esc_(s.monthLabel) + '</div></td></tr>' +
    '<tr><td class="ps-bar" colspan="2" bgcolor="' + GOLD + '" style="background-color:' + GOLD + ';height:4px;font-size:1px;line-height:4px">&nbsp;</td></tr></table>';
  if (s.provisional) h += '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr><td class="ps-note" bgcolor="#fff3d6" style="background-color:#fff3d6;color:#a86a00;padding:6px 12px;font-size:12px">Provisional: this month is not finished yet, so the figures can still change.</td></tr></table>';
  if (s.inactiveFrom) h += '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr><td class="ps-note" bgcolor="#eceff3" style="background-color:#eceff3;color:#6b7785;padding:6px 12px;font-size:12px;font-weight:bold">Employee is Inactive from ' + esc_(dmy_(parseYmd_(s.inactiveFrom))) + '. Salary is counted only up to this date.</td></tr></table>';

  if (s.gapRange) h += '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr><td class="ps-note" bgcolor="#eceff3" style="background-color:#eceff3;color:#6b7785;padding:6px 12px;font-size:12px;font-weight:bold">Employee was Inactive from ' + esc_(dmy_(parseYmd_(s.gapRange.from))) + ' and active again from ' + esc_(dmy_(parseYmd_(s.gapRange.to))) + '. The ' + s.gapDays + ' day(s) in between are not paid.</td></tr></table>';

  /* ---- employee details (4 columns) ---- */
  h += title('Employee details') + '<table class="ps-d" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">' +
    '<tr>' + lab('Employee name') + val(s.name, true) + lab('Employee ID') + val(s.empId) + '</tr>' +
    '<tr>' + lab('Department') + val(s.dept || '-') + lab('Designation') + val(s.desig || '-') + '</tr>' +
    '<tr>' + lab('Date of joining') + val(joined) + lab('') + val('') + '</tr>' +
    '<tr>' + lab('Monthly gross salary') + val(hasSal ? R(s.salary) : 'Not available', true) + lab('Day rate (salary / ' + s.base + ')') + val(hasSal ? R(s.rate) : '-') + '</tr></table>';

  /* ---- attendance strip ---- */
  const att = [['Days in month', s.daysInMonth], ['Present', a.present], ['Weekly off', a.weekOff], ['Paid holidays', a.holidays],
    ['Paid leave', paidLeave], ['Other leave', a.ol], ['Absent', a.absent], ['Waiting approval', a.pending]];
  if (s.gapDays > 0) att.push(['Inactive (unpaid)', s.gapDays]);
  h += title('Attendance summary');
  if (forPdf) {
    h += '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>' +
      att.map(x => '<td bgcolor="' + HEAD + '" align="center" style="' + tdS + 'background-color:' + HEAD + ';font-size:10px;color:' + NAVY + ';font-weight:bold">' + x[0] + '</td>').join('') + '</tr><tr>' +
      att.map(x => '<td align="center" style="' + tdS + 'font-size:15px;font-weight:bold">' + x[1] + '</td>').join('') + '</tr></table>';
  } else {
    h += '<div class="ps-at" style="display:flex;flex-wrap:wrap">' + att.map(x =>
      '<div style="flex:1 1 0;min-width:0;box-sizing:border-box;border:1px solid ' + LINE + ';text-align:center">' +
      '<div style="background:' + HEAD + ';font-size:10px;color:' + NAVY + ';font-weight:bold;padding:5px 2px">' + x[0] + '</div>' +
      '<div style="font-size:15px;font-weight:bold;padding:6px 2px">' + x[1] + '</div></div>').join('') + '</div>';
  }
  h += '<div style="color:#667788;font-size:10px;margin-top:3px">Half days count 0.5 in Present and 0.5 in Absent.</div>';

  /* ---- earnings | deductions ---- */
  const earn = [], ded = [];
  if (hasSal) {
    if (s.accrual) earn.push(['Salary for ' + s.paidDays + ' paid day(s) x ' + R(s.rate), s.earned]);
    else {
      earn.push(['Gross salary (monthly)', s.salary]);
      if (s.lop > 0) ded.push(['Loss of pay: ' + s.lop + ' day(s) x ' + R(s.rate) + (s.gapDays > 0 ? ' (incl. ' + s.gapDays + ' inactive day(s))' : ''), s.lopAmt]);
    }
    if (s.bonus) earn.push([s.bonus.label, s.bonus.amount]);
    if (s.extra) earn.push(['Extra work (' + s.extra.days + (s.extra.days === 1 ? ' day)' : ' days)'), s.extra.amount]);
       s.penalties.forEach(x => ded.push([x.label, x.amount]));
    (s.advLines || []).forEach(x => ded.push(['Advance recovery (' + x.n + ' of ' + x.N + ')' + (s.provisional ? ' - planned' : ''), x.amount]));
  }
  h += title('Earnings and deductions');
  if (!hasSal) {
    h += '<table width="100%" cellpadding="0" cellspacing="0"><tr><td style="' + tdS + '">Gross salary not available. Please check the Gross Salary in the employee details.</td></tr></table>';
  } else {
    const hd = t => '<td class="ps-th" bgcolor="' + NAVY + '" style="' + tdS + 'background-color:' + NAVY + ';color:#ffffff;font-weight:bold">' + t + '</td>';
    const hdr = t => '<td class="ps-th" bgcolor="' + NAVY + '" align="right" style="' + tdS + 'background-color:' + NAVY + ';color:#ffffff;font-weight:bold">' + t + '</td>';
    const lc = t => '<td' + (t === null ? ' class="ps-e"' : '') + ' style="' + tdS + 'width:30%">' + (t === null ? '&nbsp;' : esc_(t)) + '</td>';
    const ac = t => '<td' + (t === null ? ' class="ps-e"' : '') + ' align="right" style="' + tdS + 'width:20%;white-space:nowrap">' + (t === null ? '&nbsp;' : t) + '</td>';
    const sum = l => r2_(l.reduce((t, x) => t + (Number(x[1]) || 0), 0));
    let rows = '';
    const n = Math.max(earn.length, ded.length, 1);
    for (let i = 0; i < n; i++) {
      const e = earn[i], d = ded[i];
      rows += '<tr>' + lc(e ? e[0] : null) + ac(e ? R(e[1]) : null) + lc(d ? d[0] : null) + ac(d ? '- ' + R(d[1]) : null) + '</tr>';
    }
    const tot = (t, aTxt) => '<td bgcolor="' + HEAD + '" style="' + tdS + 'background-color:' + HEAD + ';font-weight:bold">' + t + '</td><td bgcolor="' + HEAD + '" align="right" style="' + tdS + 'background-color:' + HEAD + ';font-weight:bold;white-space:nowrap">' + aTxt + '</td>';
   h += '<table class="ps-ed" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>' + hd('Earnings') + hdr('Amount') + hd('Deductions') + hdr('Amount') + '</tr>' + rows +
      '<tr>' + tot('Total earnings', R(sum(earn))) + tot('Total deductions', ded.length ? '- ' + R(sum(ded)) : R(0)) + '</tr></table>';

    /* ---- net pay ---- */
    h += '<table class="ps-net" width="100%" cellpadding="0" cellspacing="0" bgcolor="' + NAVY + '" style="margin-top:10px;border-collapse:collapse;background-color:' + NAVY + ';-webkit-print-color-adjust:exact;print-color-adjust:exact"><tr>' +
      '<td bgcolor="' + NAVY + '" style="padding:12px 16px;background-color:' + NAVY + ';color:#ffffff;font-size:15px;font-weight:bold;letter-spacing:1px">NET PAY</td>' +
      '<td bgcolor="' + NAVY + '" align="right" style="padding:12px 16px;background-color:' + NAVY + ';color:#ffffff;font-size:22px;font-weight:bold">' + R(s.net) + '</td></tr></table>' +
      '<div style="margin-top:6px;font-size:12px;color:#4a5b6c"><i>Rupees ' + esc_(inrWords_(s.net)) + ' only</i></div>';
    if (s.paid) h += '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr><td class="ps-note" bgcolor="#e4f5ea" style="background-color:#e4f5ea;color:#1b8a4b;padding:6px 12px;font-weight:bold">Payment status: Paid on ' + esc_(s.paid.d) + '</td></tr></table>';
      else if (s.status === 'Part paid') h += '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr><td class="ps-note" bgcolor="#fff3d6" style="background-color:#fff3d6;color:#a86a00;padding:6px 12px;font-weight:bold">Payment status: Part paid - ' + R(s.paidAmt) + ' paid, balance ' + R(s.balance) + '</td></tr></table>';
    else if (!s.provisional) h += '<table width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr><td class="ps-note" bgcolor="#fff3d6" style="background-color:#fff3d6;color:#a86a00;padding:6px 12px;font-weight:bold">Payment status: Unpaid</td></tr></table>';
  }

    h += payslipDueHtml_(s, R);

  /* ---- notes + footer ---- */
  if (hasSal && s.lop > 0) h += '<div style="color:#667788;font-size:11px;margin-top:8px">Loss of pay covers days marked Absent, days still waiting for approval' +
    (s.preJoin ? ', days before joining' : '') + (s.gapDays ? ', inactive days' : '') + ' and unpaid Other Leave. Net pay is rounded to the nearest rupee.</div>';
  h += '<div style="color:#667788;font-size:11px;margin-top:14px;border-top:1px solid ' + LINE + ';padding-top:6px">This is a computer-generated payslip based on attendance records and needs no signature. Generated on ' +
    esc_(dt_(new Date())) + '.</div></div>';
  return h;
}
/* ================= EMPLOYEE: current month wages tracker ================= */


function payslipDiagnose() {
  assertOwnerRun_();
  const out = [], t = today_();
  const pm = attParseMonth_({ month: t.getFullYear() + '-' + pad_(t.getMonth() + 1, 2) });
  const step = (n, fn) => {
    try { out.push('OK   ' + n + ': ' + fn()); }
    catch (e) { out.push('FAIL ' + n + ': ' + (e && e.message ? e.message : e) + '\n' + (e && e.stack ? e.stack : '')); }
  };
  step('Attendance register', () => attRegisterData_(pm.y, pm.m).rows.length + ' rows');
  step('Salary from EMPLOYEE DETAILS', () => Object.keys(bonusSalaryMap_()).length + ' salaries');
  step('Payslip build', () => payslipAll_(pm, { adminRole: 'OWNER' }, false).slips.length + ' slips');
  step('PDF conversion', () => HtmlService.createHtmlOutput('<p>test</p>').getBlob().getAs('application/pdf').getBytes().length + ' bytes');
  Logger.log(out.join('\n'));
  return out.join('\n');
}
/** 6600 -> "Six Thousand Six Hundred" (Indian system) */
function inrWords_(n) {
  n = Math.round(Number(n) || 0);
  if (n <= 0) return 'Zero';
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = x => x < 20 ? ones[x] : tens[Math.floor(x / 10)] + (x % 10 ? ' ' + ones[x % 10] : '');
  const three = x => (x >= 100 ? ones[Math.floor(x / 100)] + ' Hundred' + (x % 100 ? ' ' : '') : '') + (x % 100 ? two(x % 100) : '');
  const parts = [];
  const cr = Math.floor(n / 10000000); n %= 10000000;
  const lk = Math.floor(n / 100000); n %= 100000;
  const th = Math.floor(n / 1000); n %= 1000;
  if (cr) parts.push(three(cr) + ' Crore');
  if (lk) parts.push(two(lk) + ' Lakh');
  if (th) parts.push(two(th) + ' Thousand');
  if (n) parts.push(three(n));
  return parts.join(' ');
}
/* ================= PREVIOUS DUE + PAYSLIP LEDGER ================= */

function upgradePayslipLedger() {
  assertOwnerRun_();
  initializeSheets_(ss_()); seedSettings_(); protectSheets_();
  const last = empSlipLast_(), mm = /^(\d{4})-(\d{2})$/.exec(S_('PAYSLIP_DUE_FROM').trim());
  let y = mm ? +mm[1] : last.y, m = mm ? +mm[2] : last.m, n = 0;
  while (y * 12 + m <= last.y * 12 + last.m) {
    const ym = y + '-' + pad_(m, 2);
    withLock_(() => plsSyncMonth_(ym, 'SYSTEM')); n++;
    m++; if (m > 12) { m = 1; y++; }
  }
  return 'Ledger ready, ' + n + ' month(s) filled.';
}
/** 'yyyy-MM-dd' of the last working day for an Inactive employee, else ''. */
function inactiveIso_(e) {
  if (!e || String(e['Status']) !== 'Inactive') return '';
  if (e['Inactive From'] instanceof Date) return iso_(e['Inactive From']);
  return e['Updated At'] instanceof Date ? iso_(e['Updated At']) : '';   // old records without a date
}
/** Days strictly between 'Inactive From' and 'Active From' for an employee who was Inactive and came back. */
function payslipGapRange_(e) {
  if (!e || String(e['Status']) !== 'Active') return null;
  const a = e['Inactive From'], b = e['Active From'];
  if (!(a instanceof Date) || !(b instanceof Date) || !(b > a)) return null;
  return { from: iso_(a), to: iso_(b) };
}
