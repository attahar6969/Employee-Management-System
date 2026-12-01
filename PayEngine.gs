/** PayEngine.gs (NEW FILE) - payments + advances engine, bulk dues, the new payslipAll_, dues block of the slip,
 *  admin Payslips list and the employee wage tracker. */

const PAY_MODES_ = ['Cash', 'Bank', 'UPI'];
let _BASEMEMO = {};
let _BASEMEMO_BAD = false;   // per request: payslipBaseRaw_ results keyed by month + penalty flag + bonus flag

function ymOf_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, tz_(), 'yyyy-MM');
  return String(v === null || v === undefined ? '' : v).trim().slice(0, 7);
}
function ymIdx_(ym) { const s = String(ym || ''); return Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7)) - 1; }
function idxYm_(i) { return Math.floor(i / 12) + '-' + pad_((i % 12) + 1, 2); }
function ymLabel_(ym) { return MONTHS_LONG_[Number(ym.slice(5, 7)) - 1] + ' ' + ym.slice(0, 4); }

/** Month index where dues start counting: PAYSLIP_DUE_FROM, else the last 6 finished months. */
function payDueIdx_() {
  const mm = /^(\d{4})-(\d{2})$/.exec(S_('PAYSLIP_DUE_FROM').trim());
  if (mm) return +mm[1] * 12 + +mm[2] - 1;
  const l = empSlipLast_();
  return l.y * 12 + l.m - 6;
}

function payRows_() { return readAll_('PAY').filter(r => String(r['Voided']) !== 'Yes'); }

/** Backward compatible: { empId: { d: last payment date, amt: total paid, n: count } } for one month (salary only). */
function payMap_(ym) {
  const out = {};
  payRows_().forEach(r => {
    if (String(r['Type']) === 'Advance repayment' || ymOf_(r['For Month']) !== ym) return;
    const id = String(r['Employee ID']), o = out[id] || (out[id] = { d: '', amt: 0, n: 0 });
    o.amt = r2_(o.amt + (Number(r['Amount']) || 0)); o.n++; o.d = dmy_(r['Date']);
  });
  return out;
}

/** Same slips as before, but each month is built only once per request. Do not modify the returned objects. */
function payslipBase_(pm, ctx, forEmployee, opt) {
  opt = opt || {};
  const penOn = opt.penOn === undefined ? SB_('PAYSLIP_INCLUDE_PENALTY') : !!opt.penOn;
  const bonOn = SB_('PAYSLIP_INCLUDE_BONUS') && (!!forEmployee || !!(ctx && bonusAllowed_(ctx)));
  const k = pm.ym + '|' + penOn + '|' + bonOn;
  if (_BASEMEMO[k]) return _BASEMEMO[k];
  const tag = 'PB_' + sha256Hex_(k + '|' + engVer_()).slice(0, 20);
  let r = bigGet_(tag);
  if (!r) {
    r = payslipBaseRaw_(pm, ctx, forEmployee, opt);
    if (!r.salErr && r.slips.some(s => s.salary > 0)) bigPut_(tag, r, 600);
    else _BASEMEMO_BAD = true;   // salary read failed: do not cache this result
  }
  return (_BASEMEMO[k] = r);
}

function payAdvApply_(list, idx, amt, ym) {
  list.forEach(a => {
    if (amt <= 0 || a.remaining <= 0 || idx < a.givenIdx || idx >= a.stopIdx) return;
    const t = r2_(Math.min(a.remaining, amt));
    a.remaining = r2_(a.remaining - t); a.repaid = r2_(a.repaid + t); amt = r2_(amt - t);
    const lg = a.log[ym] || (a.log[ym] = { rec: 0, repay: 0 });
    lg.repay = r2_((lg.repay || 0) + t);
  });
}

/**
 * Month by month, for ALL employees, from the earliest month needed up to `upto` ('yyyy-MM').
 * Returns { months:{ym:{empId:rec}}, ended:{ym:bool}, dueIdx, adv:{advId:state}, advByEmp:{empId:[state]} }.
 * rec = { net (after advance recovery), netBefore, rec, lines, paidAmt, pay, balance, ready, hasNet, advBal, joinYm, name }.
 */
function payEngineRaw_(upto) {
  const upIdx = ymIdx_(upto), dueIdx = payDueIdx_();
  let startIdx = Math.min(dueIdx, upIdx);
  const advs = readAll_('ADV').filter(a => String(a['Status']) !== 'Cancelled' && String(a['Employee ID']) !== '')
    .sort((a, b) => ((a['Date Given'] instanceof Date ? a['Date Given'].getTime() : 0) - (b['Date Given'] instanceof Date ? b['Date Given'].getTime() : 0)) ||
      String(a['Advance ID']).localeCompare(String(b['Advance ID'])));
  const A = {}, byEmp = {};
  advs.forEach(a => {
    const id = String(a['Advance ID']), emp = String(a['Employee ID']);
    const si = ymIdx_(ymOf_(a['Start Month'])), gi = ymIdx_(ymOf_(a['Date Given'])), amt = Number(a['Amount']) || 0;
    if (si < startIdx) startIdx = si;
    const wo = String(a['Status']) === 'Closed' && String(a['Cancel Reason'] || '') !== '';   // written off by the Owner
    A[id] = { id: id, emp: emp, name: String(a['Employee Name']), amount: amt, inst: Number(a['Instalment Amount']) || 0,
      givenIdx: gi, startIdx: si, stopIdx: (wo && a['Updated At'] instanceof Date) ? ymIdx_(ymOf_(a['Updated At'])) : 1e9,
      remaining: amt, recovered: 0, repaid: 0, count: 0, log: {} };
    (byEmp[emp] = byEmp[emp] || []).push(A[id]);
  });
  const sal = {}, rep = {};
  payRows_().forEach(r => {
    const e = String(r['Employee ID']), ym = ymOf_(r['For Month']), amt = Number(r['Amount']) || 0;
    if (String(r['Type']) === 'Advance repayment') {
      const i = Math.max(ymIdx_(ym), startIdx), o = rep[e] || (rep[e] = {});
      o[i] = r2_((o[i] || 0) + amt); return;
    }
    const o = sal[ym] || (sal[ym] = {}), p = o[e] || (o[e] = { amt: 0, n: 0, d: '', list: [] });
    p.amt = r2_(p.amt + amt); p.n++; p.d = dmy_(r['Date']);
    p.list.push({ id: String(r['Payment ID']), d: dmy_(r['Date']), amt: amt, mode: String(r['Mode'] || ''), note: String(r['Note'] || ''), by: String(r['Recorded By'] || '') });
  });
  const months = {}, ended = {};
  for (let i = startIdx; i <= upIdx; i++) {
    const ym = idxYm_(i), pm = { y: Math.floor(i / 12), m: (i % 12) + 1, ym: ym };
    const base = payslipBase_(pm, null, true);
    ended[ym] = !!base.ended;
    Object.keys(rep).forEach(e => { if (rep[e][i] && byEmp[e]) payAdvApply_(byEmp[e], i, rep[e][i], ym); });
    const rows = {};
    base.slips.forEach(s => {
      const id = String(s.empId), list = byEmp[id] || [], hasNet = s.net !== null;
      let avail = hasNet ? Math.max(0, s.net) : 0, tot = 0;
      const lines = [];
      list.forEach(a => {
        if (i < a.startIdx || i < a.givenIdx || i >= a.stopIdx || a.remaining <= 0 || a.inst <= 0 || avail <= 0) return;
        const t = r2_(Math.min(a.inst, a.remaining, avail));
        if (t <= 0) return;
        avail = r2_(avail - t); tot = r2_(tot + t);
        const lg = a.log[ym] || (a.log[ym] = { rec: 0, repay: 0 });
        lg.rec = r2_(lg.rec + t);
        const n = a.count + 1;
        lines.push({ id: a.id, n: n, N: Math.max(n, Math.ceil(a.amount / a.inst)), amount: t });
        if (base.ended) { a.remaining = r2_(a.remaining - t); a.recovered = r2_(a.recovered + t); a.count = n; }
        else lg.planned = true;                       // current month: planned only, not counted as recovered
      });
      let advBal = 0;
      list.forEach(a => { if (i >= a.givenIdx && i < a.stopIdx) advBal += a.remaining; });
      advBal = r2_(Math.max(0, advBal - (base.ended ? 0 : tot)));
      const pd = (sal[ym] && sal[ym][id]) || { amt: 0, n: 0, d: '', list: [] };
      const net = hasNet ? r2_(Math.max(0, s.net - tot)) : null;
      const ready = hasNet && !(s.att.pending > 0);
      rows[id] = { ym: ym, name: s.name, hasNet: hasNet, netBefore: s.net, rec: tot, lines: lines, net: net, ready: ready,
        paidAmt: pd.amt, pay: pd, balance: ready ? r2_(Math.max(0, net - pd.amt)) : 0, advBal: advBal,
        joinYm: s.joining ? String(s.joining).slice(0, 7) : '' };
    });
    months[ym] = rows;
  }
  return { months: months, ended: ended, dueIdx: dueIdx, adv: A, advByEmp: byEmp };
}

/** Unpaid balances of FINISHED months before `ym`, from the due start (or the joining month if later). */
function payDuesBefore_(eng, id, ym, joinYm) {
  const to = ymIdx_(ym), items = [];
  let total = 0, notReady = 0, from = eng.dueIdx;
  if (joinYm) from = Math.max(from, ymIdx_(joinYm));
  for (let i = from; i < to; i++) {
    const k = idxYm_(i), r = eng.months[k] && eng.months[k][id];
    if (!r || !r.hasNet || !eng.ended[k]) continue;
    if (!r.ready) { notReady++; continue; }
    if (r.balance > 0) { items.push({ ym: k, label: ymLabel_(k), net: r.net, paidAmt: r.paidAmt, amount: r.balance }); total = r2_(total + r.balance); }
  }
  return { total: total, items: items, notReady: notReady };
}

/** Same contract as before, plus: advRecovery, advLines, advBalance, paidAmt, balance, status, payments, paid (only when fully paid),
 *  prevDue, dueItems, dueNotReady, payable. s.net is now AFTER advance recovery. Returns copies, safe to modify. */
function payslipAll_(pm, ctx, forEmployee, opt) {
  const base = payslipBase_(pm, ctx, forEmployee, opt), eng = payEngine_(pm.ym), rows = eng.months[pm.ym] || {};
  const slips = base.slips.map(b => {
    const s = Object.assign({}, b), r = rows[String(b.empId)];
    const rec = r ? r.rec : 0, pd = r ? r.pay : { amt: 0, n: 0, d: '', list: [] };
    s.advRecovery = rec; s.advLines = r ? r.lines : []; s.advBalance = r ? r.advBal : 0;
    s.netBeforeAdv = b.net;
    s.net = b.net === null ? null : r2_(Math.max(0, b.net - rec));
    s.deductions = r2_((b.deductions || 0) + rec);
    s.payments = pd.list; s.paidAmt = pd.amt;
    const ready = s.net !== null && !(b.att.pending > 0);
    s.balance = ready ? r2_(Math.max(0, s.net - pd.amt)) : 0;
    s.status = pd.amt > 0 ? (s.balance > 0 ? 'Part paid' : 'Paid') : ((s.net !== null && s.net > 0) ? 'Unpaid' : 'Nil');
    s.paid = s.status === 'Paid' ? { d: pd.d, amt: pd.amt } : null;
    const du = payDuesBefore_(eng, String(b.empId), pm.ym, b.joining ? String(b.joining).slice(0, 7) : '');
    s.prevDue = du.total; s.dueItems = du.items; s.dueNotReady = du.notReady;
    const cur = base.ended ? s.balance : (s.net === null ? 0 : s.net);
    s.payable = r2_(cur + du.total);
    return s;
  });
  return Object.assign({}, base, { slips: slips });
}

/** "Previous dues" table, TOTAL PAYABLE bar and advance balance line. Plain tables and inline styles (PDF converter). */
function payslipDueHtml_(s, R) {
  const dues = s.dueItems || [], adv = (s.advBalance || 0) > 0 || (s.advRecovery || 0) > 0;
  if (!dues.length && !s.dueNotReady && !adv) return '';
  const NAVY = '#0f3d5e', LINE = '#cfd8e3', HEAD = '#eaf0f6';
  const tdS = 'padding:6px 8px;border:1px solid ' + LINE + ';';
  const th = (t, r) => '<td class="ps-th" bgcolor="' + HEAD + '"' + (r ? ' align="right"' : '') + ' style="' + tdS + 'background-color:' + HEAD + ';font-weight:bold;color:' + NAVY + '">' + t + '</td>';
  const td = (t, r) => '<td' + (r ? ' align="right"' : '') + ' style="' + tdS + (r ? 'white-space:nowrap' : '') + '">' + t + '</td>';
  let h = '';
  if (dues.length) {
    h += '<div style="font-weight:bold;color:' + NAVY + ';font-size:13px;margin:16px 0 6px;padding-bottom:3px;border-bottom:2px solid #e0a100">Previous dues (unpaid)</div>' +
      '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>' + th('Month') + th('Net pay', 1) + th('Paid so far', 1) + th('Due', 1) + '</tr>' +
      dues.map(i => '<tr>' + td(esc_(i.label)) + td(R(i.net), 1) + td(R(i.paidAmt), 1) + td('<b>' + R(i.amount) + '</b>', 1) + '</tr>').join('') +
      '<tr>' + th('Total previous due') + th('', 1) + th('', 1) + th(R(s.prevDue), 1) + '</tr></table>' +
      '<table class="ps-net" width="100%" cellpadding="0" cellspacing="0" bgcolor="' + NAVY + '" style="margin-top:10px;border-collapse:collapse;background-color:' + NAVY + ';-webkit-print-color-adjust:exact;print-color-adjust:exact"><tr>' +
      '<td bgcolor="' + NAVY + '" style="padding:12px 16px;background-color:' + NAVY + ';color:#ffffff;font-size:15px;font-weight:bold;letter-spacing:1px">' + (s.provisional ? 'TOTAL PAYABLE TILL NOW' : 'TOTAL PAYABLE') + '</td>' +
      '<td bgcolor="' + NAVY + '" align="right" style="padding:12px 16px;background-color:' + NAVY + ';color:#ffffff;font-size:22px;font-weight:bold">' + R(s.payable) + '</td></tr></table>' +
      '<div style="color:#667788;font-size:11px;margin-top:4px">Total payable = ' + (s.provisional ? 'net pay till now' : 'balance of this month') + ' + previous unpaid dues.</div>';
  }
  if (s.dueNotReady) h += '<div style="color:#a86a00;font-size:11px;margin-top:6px">' + s.dueNotReady + ' earlier month(s) are not final yet (days waiting for approval), so they are not included.</div>';
  if (adv) h += '<div style="color:#4a5b6c;font-size:12px;margin-top:8px"><b>Advance balance: ' + R(s.advBalance) + '</b>' +
    (s.advRecovery > 0 ? (s.provisional ? ' after this month\'s planned recovery of ' : ' after this month\'s recovery of ') + R(s.advRecovery) : '') + '.</div>';
  return h;
}

/* ================= ADMIN PAYSLIPS LIST ================= */
function adminPayslipList_(ctx, p) {
  if (!payslipAllowed_(ctx)) return { restricted: true };
  const pm = attParseMonth_(p), all = payslipAll_(pm, ctx), nav = payslipMonthNav_(pm);
  return plain_(Object.assign(nav, {
    ended: all.ended, finalized: all.finalized, salErr: all.salErr, owner: ctx.adminRole === 'OWNER',
    rows: all.slips.map(s => ({
      empId: s.empId, name: s.name, dept: s.dept, status: s.status, salary: s.salary, lop: s.lop, lopAmt: s.lopAmt,
      bonus: s.bonus ? s.bonus.amount : 0, extra: s.extra ? s.extra.amount : 0, paid: s.paid ? s.paid.d : '', paidAmt: s.paidAmt, balance: s.balance,
      penTotal: s.penTotal, advRecovery: s.advRecovery, prevDue: s.prevDue, payable: s.payable, deductions: s.deductions, net: s.net, warnings: s.warnings,
      inactive: !!s.inactive, inactiveFrom: s.inactiveFrom || ''

    }))
  }));
}

/* ================= EMPLOYEE: current month wages tracker ================= */
function empWageTracker_(ctx) {
  const emp = ctx.emp;
  if (!payslipEmpAllowed_(emp['Employee ID'])) fail_('Payslip is not enabled for you. Please contact Admin.');
  const t = today_();
  const pm = attParseMonth_({ month: t.getFullYear() + '-' + pad_(t.getMonth() + 1, 2) });
  const s = payslipAll_(pm, null, true).slips.filter(x => String(x.empId) === String(emp['Employee ID']))[0];
  if (!s) return plain_({ empty: true, message: 'No attendance record for this month yet.' });
  const hasSal = s.salary > 0, pend = s.att.pending || 0;
  const confirmedLop = r2_(Math.max(0, s.lop - pend));
  const confirmedAmt = hasSal ? Math.min(s.salary, r2_(confirmedLop * s.rate)) : 0;
  const holdAmt = hasSal ? r2_(pend * s.rate) : 0;
  const bonus = s.bonus ? s.bonus.amount : 0;
  const projected = hasSal ? s.net : null;                       // net till now, after planned advance recovery
  const ifHoldPaid = hasSal ? Math.max(0, Math.round(projected + holdAmt)) : null;
  return plain_({
    empty: false, monthLabel: MONTHS_LONG_[pm.m - 1] + ' ' + pm.y,
    hasSalary: hasSal, salary: s.salary, rate: s.rate, base: s.base,
    daysInMonth: s.daysInMonth, dayNo: t.getDate(),
    present: s.att.present, half: s.att.half, absent: s.att.absent, pending: pend,
    paidLeave: r2_((s.att.cl || 0) + (s.att.sl || 0)), otherLeave: s.att.ol || 0,
    confirmedLop: confirmedLop, confirmedAmt: confirmedAmt, holdAmt: holdAmt,
    penTotal: s.penTotal, bonus: bonus, extra: s.extra ? s.extra.amount : 0, extraDays: s.extra ? s.extra.days : 0, projected: projected, ifHoldPaid: ifHoldPaid,
    paidDays: s.paidDays, earned: s.earned,
    advRecovery: s.advRecovery, advBalance: s.advBalance, advLines: s.advLines,
    prevDue: s.prevDue, dueItems: s.dueItems, dueNotReady: s.dueNotReady,
    netTill: hasSal ? r2_(projected + s.prevDue) : s.prevDue
  });
}

/* ================= SALARY STATEMENT + DUES ================= */
 
function ssStatus_(fin, r, charge) {
  if (!fin) return 'In progress';
  if (!r.ready) return 'Not final';
  if (r.paidAmt <= 0) return charge > 0 ? 'Unpaid' : 'Nil';
  if (r.balance > 0) return 'Part paid';
  return r.paidAmt > charge ? 'Overpaid' : 'Paid';
}
 
/** One row per employee per month, with a running balance: opening + net pay - paid = closing. */
function ssBuild_(upto) {
  const eng = payEngine_(upto), upIdx = ymIdx_(upto), rows = [], close = {}, names = {};
  for (let i = eng.dueIdx; i <= upIdx; i++) {
    const k = idxYm_(i), M = eng.months[k] || {}, fin = !!eng.ended[k];
    Object.keys(M).forEach(id => {
      const r = M[id];
      if (!r.hasNet || (r.joinYm && i < ymIdx_(r.joinYm))) return;
      const opening = close[id] || 0, charge = (fin && !r.ready) ? 0 : r.net;
      const closing = r2_(opening + charge - r.paidAmt);
      close[id] = closing; names[id] = r.name;
      rows.push({ empId: id, name: r.name, ym: k, label: ymLabel_(k), opening: r2_(opening), net: charge, paid: r.paidAmt,
        closing: closing, status: ssStatus_(fin, r, charge), advRec: r.rec });
    });
  }
  return { eng: eng, rows: rows, close: close, names: names };
}
 
/** Applies the filters. p = { empId, from:'yyyy-MM', to:'yyyy-MM', status, q } */
function ssData_(p) {
  const t = today_(), cur = t.getFullYear() + '-' + pad_(t.getMonth() + 1, 2), curIdx = ymIdx_(cur);
  const b = ssBuild_(cur), minIdx = Math.min(b.eng.dueIdx, curIdx);
  const months = [];
  for (let i = minIdx; i <= curIdx; i++) months.push({ v: idxYm_(i), l: ymLabel_(idxYm_(i)) });
  const pick = (x, dflt) => {
    const s = String(x || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) return dflt;
    const i = ymIdx_(s);
    return (i < minIdx || i > curIdx) ? dflt : i;
  };
  let fi = pick(p.from, minIdx), ti = pick(p.to, curIdx);
  if (fi > ti) { const x = fi; fi = ti; ti = x; }
  const emp = String(p.empId || '').trim(), st = String(p.status || '').trim(), q = String(p.q || '').trim().toLowerCase();
  const seen = {}, emps = [];
  b.rows.forEach(r => { if (!seen[r.empId]) { seen[r.empId] = 1; emps.push({ id: r.empId, name: r.name }); } });
  emps.sort((a, c) => a.name.localeCompare(c.name));
  const rows = b.rows.filter(r => {
    const i = ymIdx_(r.ym);
    return i >= fi && i <= ti && (!emp || r.empId === emp) && (!st || r.status === st) &&
      (!q || (r.name + ' ' + r.empId).toLowerCase().indexOf(q) > -1);
  });
  rows.sort((a, c) => a.name.localeCompare(c.name) || (a.ym < c.ym ? -1 : a.ym > c.ym ? 1 : 0));
  let net = 0, paid = 0; const last = {};
  rows.forEach(r => { net = r2_(net + r.net); paid = r2_(paid + r.paid); last[r.empId] = r.closing; });
  let due = 0; Object.keys(last).forEach(k => { due = r2_(due + last[k]); });
  return { months: months, from: idxYm_(fi), to: idxYm_(ti), emps: emps, rows: rows.slice(0, 1000), more: rows.length > 1000,
    totals: { net: net, paid: paid, due: due, count: rows.length } };
}
 
function adminSalaryStatement_(ctx, p) {
  if (!payslipAllowed_(ctx)) return { restricted: true };
  return plain_(ssData_(p));
}
 
function adminSalaryStatementPdf_(ctx, p) {
  if (!payslipAllowed_(ctx)) fail_('Payslips are restricted to the Owner admin.');
  const d = ssData_(p), R = n => inr_(n);
  const td = 'padding:5px 7px;border:1px solid #cfd8e3;font-size:11px;';
  const th = (t, r) => '<td bgcolor="#0f3d5e"' + (r ? ' align="right"' : '') + ' style="' + td + 'background-color:#0f3d5e;color:#ffffff;font-weight:bold">' + t + '</td>';
  const c = (t, r, x) => '<td' + (r ? ' align="right"' : '') + ' style="' + td + (x || '') + '">' + t + '</td>';
  let h = '<div style="font-family:Arial,sans-serif;color:#1f2d3a">' +
    '<div style="font-size:18px;font-weight:bold;color:#0f3d5e">' + esc_(S_('COMPANY_NAME')) + ' - Salary statement</div>' +
    '<div style="font-size:12px;color:#667788;margin:4px 0 10px">' + esc_(ymLabel_(d.from)) + ' to ' + esc_(ymLabel_(d.to)) + '. Generated on ' + esc_(dt_(new Date())) + '.</div>' +
    '<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>' +
    th('Employee') + th('Month') + th('Opening due', 1) + th('Net pay', 1) + th('Paid', 1) + th('Closing due', 1) + th('Status') + '</tr>';
  d.rows.forEach(r => {
    h += '<tr>' + c(esc_(r.name) + ' <small>' + esc_(r.empId) + '</small>') + c(esc_(r.label)) + c(R(r.opening), 1) + c(R(r.net), 1) + c(R(r.paid), 1) +
      c(R(r.closing), 1, r.closing > 0 ? 'color:#c0392b;font-weight:bold;' : '') + c(esc_(r.status)) + '</tr>';
  });
  h += '<tr>' + c('<b>Total</b>') + c('') + c('', 1) + c('<b>' + R(d.totals.net) + '</b>', 1) + c('<b>' + R(d.totals.paid) + '</b>', 1) +
    c('<b>' + R(d.totals.due) + '</b>', 1) + c('') + '</tr></table>' +
    '<div style="color:#667788;font-size:10px;margin-top:8px">Closing due = opening due + net pay - paid. The current month is provisional.</div></div>';
  const name = 'Salary-statement-' + d.from + '-to-' + d.to + '.pdf';
  const blob = HtmlService.createHtmlOutput('<html><body style="margin:0">' + h + '</body></html>').getBlob().getAs('application/pdf').setName(name);
  log_(ctx, 'SALARY_STATEMENT_DOWNLOADED', 'PAYSLIP', '', '', '', 'PDF ' + d.from + ' to ' + d.to, 'SUCCESS');
  return { name: name, mime: 'application/pdf', data: Utilities.base64Encode(blob.getBytes()) };
}
 
/** Pending salary and advances, finished months only. Same figures as the "Dues Summary" sheet. */
function adminSalaryDues_(ctx) {
  if (!payslipAllowed_(ctx)) return { restricted: true };
  const l = empSlipLast_(), lastIdx = l.y * 12 + l.m - 1, t = today_(), curIdx = t.getFullYear() * 12 + t.getMonth();
  const b = ssBuild_(idxYm_(lastIdx)), adv = {}, names = {};
  Object.keys(b.close).forEach(id => { names[id] = b.names[id]; });
  Object.keys(b.eng.advByEmp).forEach(id => {
    adv[id] = r2_(b.eng.advByEmp[id].reduce((x, a) => x + (a.stopIdx <= curIdx ? 0 : a.remaining), 0));
    if (!names[id]) names[id] = b.eng.advByEmp[id][0] ? b.eng.advByEmp[id][0].name : id;
  });
  let tS = 0, tA = 0, n = 0;
  const rows = Object.keys(names).map(id => {
    const sal = r2_(b.close[id] || 0), ab = adv[id] || 0, total = r2_(sal + ab);
    tS = r2_(tS + sal); tA = r2_(tA + ab); if (total > 0) n++;
    return { empId: id, name: names[id], salaryDue: sal, advBalance: ab, total: total };
  }).sort((a, c) => (c.total - a.total) || a.name.localeCompare(c.name));
  return plain_({ rows: rows, totals: { salary: tS, advance: tA, total: r2_(tS + tA), count: n }, upto: ymLabel_(idxYm_(lastIdx)) });
}
function engVer_() {
  const names = ['ATT', 'APP', 'HOL', 'EMP', 'UNA', 'BON', 'PAY', 'ADV', 'SET', 'ENG', 'EXW'].map(k => 'RV_' + k);
  let got = {};
  try { got = cache_().getAll(names); } catch (e) { /* ignore */ }
  return names.map(n => got[n] || '0').join('.') + '|' + iso_(new Date());
}
function engBump_() { try { cache_().put('RV_ENG', Utilities.getUuid().slice(0, 8), 21600); } catch (e) { /* ignore */ } }
function bigGet_(tag) {
  try {
    const c = cache_(), cnt = parseInt(c.get(tag + '_n') || '0', 10) || 0;
    if (!cnt) return null;
    const names = []; for (let i = 0; i < cnt; i++) names.push(tag + '_' + i);
    const got = c.getAll(names); let txt = '';
    for (let i = 0; i < cnt; i++) { const p = got[names[i]]; if (p === undefined || p === null) return null; txt += p; }
    return JSON.parse(txt);
  } catch (e) { return null; }
}
function bigPut_(tag, obj, ttl) {
  try {
    const txt = JSON.stringify(obj), cnt = Math.ceil(txt.length / 50000);
    if (cnt < 1 || cnt > 30) return;
    const o = {}; for (let i = 0; i < cnt; i++) o[tag + '_' + i] = txt.substr(i * 50000, 50000);
    o[tag + '_n'] = String(cnt);
    cache_().putAll(o, ttl || 600);
  } catch (e) { /* ignore */ }
}
function payEngine_(upto) {
  const tag = 'EG_' + upto + '_' + sha256Hex_(engVer_()).slice(0, 16);
  const hit = bigGet_(tag);
  if (hit) {
    const byEmp = {};
    Object.keys(hit.adv).forEach(id => { const a = hit.adv[id]; (byEmp[a.emp] = byEmp[a.emp] || []).push(a); });
    return { months: hit.months, ended: hit.ended, dueIdx: hit.dueIdx, adv: hit.adv, advByEmp: byEmp };
  }
  const eng = payEngineRaw_(upto);
  const lastRows = eng.months[upto] || {};
  if (!_BASEMEMO_BAD && Object.keys(lastRows).some(id => lastRows[id].hasNet)) {
    bigPut_(tag, { months: eng.months, ended: eng.ended, dueIdx: eng.dueIdx, adv: eng.adv }, 600);
  }
  return eng;
}
