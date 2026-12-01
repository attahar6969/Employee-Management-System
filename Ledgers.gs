/** Ledgers.gs (NEW FILE) - PSL sync, report sheets, queued rebuild, one-time migration. */

/** Queue a rebuild about a minute from now (keeps the user's request fast). The daily maintenance also rebuilds. */
function ledgerQueue_() {
  try {
    const has = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'triggerLedgerRebuild');
    if (!has) ScriptApp.newTrigger('triggerLedgerRebuild').timeBased().after(60 * 1000).create();
  } catch (e) { /* ignore: the daily maintenance will catch up */ }
}
function triggerLedgerRebuild() {
  ScriptApp.getProjectTriggers().forEach(t => { if (t.getHandlerFunction() === 'triggerLedgerRebuild') ScriptApp.deleteTrigger(t); });
  try { withLock_(() => ledgerRebuildAll_('SYSTEM')); }
  catch (e) { log_({ role: 'SYSTEM' }, 'LEDGER_REBUILD_FAILED', 'PAYSLIP', '', '', '', String(e), 'ERROR'); }
  try { rcFlush_(); } catch (e) { /* ignore */ }
}
function rebuildSalaryLedger() { assertOwnerRun_(); withLock_(() => ledgerRebuildAll_('OWNER')); return 'Ledgers rebuilt.'; }

function ledgerRebuildAll_(who) {
  const l = empSlipLast_(), lastIdx = l.y * 12 + l.m - 1;
  for (let i = payDueIdx_(); i <= lastIdx; i++) plsSyncMonth_(idxYm_(i), who);
  ledgerReports_();
}

/** PAYSLIP LEDGER rows: now supports Part paid and refreshes rows that were already Paid. */
function plsSyncMonth_(ym, who) {
  const pm = { y: Number(ym.slice(0, 4)), m: Number(ym.slice(5, 7)), ym: ym };
  const all = payslipAll_(pm, null, true), byId = {}, now = new Date(), adds = [], upds = [];
  readAll_('PSL').forEach(r => { byId[String(r['Ledger ID'])] = r; });
  all.slips.forEach(s => {
    if (s.net === null || s.att.pending > 0) return;
    const id = ym + '|' + s.empId, cur = byId[id], lp = s.payments.length ? s.payments[s.payments.length - 1] : null;
    const d = {
      'Ledger ID': id, 'Month': ym, 'Employee ID': s.empId, 'Employee Name': s.name, 'Gross Salary': s.salary,
      'Deductions': s.deductions, 'Bonus': s.bonus ? s.bonus.amount : 0, 'Net Pay': s.net,
      'Previous Due Carried': s.prevDue, 'Total Payable': r2_(s.net + s.prevDue),
      'Paid Amount': s.paidAmt, 'Balance Due': s.balance,
      'Status': s.status === 'Paid' ? 'Paid' : (s.status === 'Part paid' ? 'Part paid' : 'Pending'),
      'Paid On': lp ? lp.d : '', 'Marked By': lp ? lp.by : '', 'Updated At': now
    };
    if (cur) upds.push({ row: cur._row, changes: d });
    else adds.push(Object.assign({ 'Generated At': now }, d));
  });
  updateMany_('PSL', upds);
  appendMany_('PSL', adds);
}

function reportWrite_(name, head, rows, numCols, textCols) {
  const book = ss_();
  let sh = book.getSheetByName(name);
  if (!sh) sh = book.insertSheet(name);
  sh.clear();
  const out = [head].concat(rows), n = Math.max(1, out.length - 1);
  textCols.forEach(c => sh.getRange(2, c, n, 1).setNumberFormat('@'));
  numCols.forEach(c => sh.getRange(2, c, n, 1).setNumberFormat('#,##0.00'));
  sh.getRange(1, 1, out.length, head.length).setValues(out);
  sh.getRange(1, 1, 1, head.length).setFontWeight('bold').setBackground('#0f3d5e').setFontColor('#ffffff');
  sh.setFrozenRows(1); sh.autoResizeColumns(1, head.length);
}

function ledgerReports_() {
  const l = empSlipLast_(), lastIdx = l.y * 12 + l.m - 1, t = today_(), curIdx = t.getFullYear() * 12 + t.getMonth();
  const eng = payEngine_(idxYm_(lastIdx));

  /* Salary Ledger: opening due + net pay - paid = closing due */
  const per = {}, close = {}, nm = {};
  for (let i = eng.dueIdx; i <= lastIdx; i++) {
    const k = idxYm_(i), M = eng.months[k] || {};
    Object.keys(M).forEach(id => {
      const r = M[id];
      if (!r.hasNet || (r.joinYm && i < ymIdx_(r.joinYm))) return;
      const opening = close[id] || 0, charge = r.ready ? r.net : 0, closing = r2_(opening + charge - r.paidAmt);
      close[id] = closing; nm[id] = r.name;
      const status = !r.ready ? 'Not final (approval pending)' : r.paidAmt <= 0 ? (charge > 0 ? 'Unpaid' : 'Nil') : (r.balance > 0 ? 'Part paid' : (r.paidAmt > charge ? 'Overpaid' : 'Paid'));
      (per[id] = per[id] || []).push([id, r.name, ymLabel_(k), r2_(opening), charge, r.paidAmt, closing, status, r.pay.d || '', r.rec]);
    });
  }
  const sRows = []; Object.keys(per).sort().forEach(id => per[id].forEach(r => sRows.push(r)));
  reportWrite_('Salary Ledger', ['Employee ID', 'Employee', 'Month', 'Opening due', 'Net pay (after advance recovery)', 'Paid', 'Closing due', 'Status', 'Last paid on', 'Advance recovered'],
    sRows, [4, 5, 6, 7, 10], [1, 2, 3, 8, 9]);

  /* Advance Ledger: finished months only */
  const adv = {};
  Object.keys(eng.adv).forEach(id => {
    const a = eng.adv[id], e = adv[a.emp] || (adv[a.emp] = { name: a.name, first: a.givenIdx, m: {} });
    const slot = i => e.m[i] || (e.m[i] = { given: 0, rec: 0, repay: 0, wo: 0 });
    e.first = Math.min(e.first, a.givenIdx);
    slot(a.givenIdx).given = r2_(slot(a.givenIdx).given + a.amount);
    Object.keys(a.log).forEach(ym => {
      const lg = a.log[ym], i = ymIdx_(ym);
      if (i > lastIdx) return;
      const sl = slot(i); sl.rec = r2_(sl.rec + (lg.rec || 0)); sl.repay = r2_(sl.repay + (lg.repay || 0));
    });
    if (a.stopIdx <= lastIdx) slot(a.stopIdx).wo = r2_(slot(a.stopIdx).wo + a.remaining);
  });
  const aRows = [];
  Object.keys(adv).sort().forEach(id => {
    const e = adv[id]; let bal = 0;
    for (let i = e.first; i <= lastIdx; i++) {
      const s = e.m[i] || { given: 0, rec: 0, repay: 0, wo: 0 }, opening = bal;
      bal = r2_(opening + s.given - s.rec - s.repay - s.wo);
      aRows.push([id, e.name, ymLabel_(idxYm_(i)), r2_(opening), s.given, s.rec, s.repay, s.wo, bal]);
    }
  });
  reportWrite_('Advance Ledger', ['Employee ID', 'Employee', 'Month', 'Opening balance', 'Given', 'Recovered (salary)', 'Repaid (cash)', 'Written off', 'Closing balance'],
    aRows, [4, 5, 6, 7, 8, 9], [1, 2, 3]);

  /* Dues Summary */
  const emps = {};
  Object.keys(close).forEach(id => { emps[id] = nm[id]; });
  Object.keys(adv).forEach(id => { emps[id] = emps[id] || adv[id].name; });
  const dRows = []; let tS = 0, tA = 0;
  Object.keys(emps).sort().forEach(id => {
    const sal = r2_(close[id] || 0);
    const ab = r2_((eng.advByEmp[id] || []).reduce((x, a) => x + (a.stopIdx <= curIdx ? 0 : a.remaining), 0));
    tS = r2_(tS + sal); tA = r2_(tA + ab);
    dRows.push([id, emps[id], sal, ab]);
  });
  dRows.push(['', 'TOTAL', tS, tA]);
  reportWrite_('Dues Summary', ['Employee ID', 'Employee', 'Outstanding salary due', 'Advance balance'], dRows, [3, 4], [1, 2]);

  /* Advance status follows the balance (a write-off keeps its own Closed status) */
  const list = [], now = new Date();
  readAll_('ADV').forEach(a => {
    if (String(a['Cancel Reason'] || '') !== '' || String(a['Status']) === 'Cancelled') return;
    const e = eng.adv[String(a['Advance ID'])]; if (!e) return;
    const want = e.remaining <= 0 ? 'Closed' : 'Active';
    if (String(a['Status']) !== want) list.push({ row: a._row, changes: { 'Status': want, 'Updated At': now } });
  });
  updateMany_('ADV', list);
}

/* ---------- one-time migration of the old PAY_ script properties ---------- */
function payMigrateFromProperties() {
  assertOwnerRun_();
  const all = PropertiesService.getScriptProperties().getProperties();
  let n = 0, skipped = 0;
  withLock_(() => {
    const have = {}, objs = [];
    readAll_('PAY').forEach(r => { const k = String(r['Request Key']); if (k) have[k] = 1; });
    Object.keys(all).forEach(k => {
      const m = /^PAY_(\d{4}-\d{2})_(.+)$/.exec(k);
      if (!m) return;
      const key = 'MIG-' + k;
      if (have[key]) { skipped++; return; }
      let v; try { v = JSON.parse(all[k]); } catch (e) { return; }
      const dm = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(v.d || ''));
      const emp = getEmpById_(m[2]);
      objs.push({ 'Payment ID': uid_('PAY'), 'Date': dm ? new Date(+dm[3], +dm[2] - 1, +dm[1]) : today_(), 'Employee ID': m[2],
        'Employee Name': emp ? emp['Employee Name'] : '', 'Type': 'Salary', 'For Month': m[1], 'Amount': Number(v.amt) || 0,
        'Mode': 'Cash', 'Note': 'Migrated from the earlier Paid mark', 'Recorded By': 'MIGRATION', 'Created At': new Date(), 'Request Key': key });
      n++;
    });
    appendMany_('PAY', objs);
    log_({ email: Session.getEffectiveUser().getEmail(), role: 'OWNER' }, 'PAYMENTS_MIGRATED', 'PAYSLIP', '', '', n + ' rows', skipped + ' already migrated', 'SUCCESS');
  });
  const msg = 'Migrated ' + n + ' payment(s); ' + skipped + ' were already migrated.';
  Logger.log(msg); return msg;
}
/** Run ONLY after you have confirmed the migrated payments look right. Removes the old PAY_ properties that were migrated. */
function payMigrationCleanup() {
  assertOwnerRun_();
  const pr = PropertiesService.getScriptProperties(), all = pr.getProperties(), have = {};
  readAll_('PAY').forEach(r => { have[String(r['Request Key'])] = 1; });
  let n = 0;
  Object.keys(all).forEach(k => { if (/^PAY_\d{4}-\d{2}_/.test(k) && have['MIG-' + k]) { pr.deleteProperty(k); n++; } });
  Logger.log('Removed ' + n + ' old property(ies).'); return n;
}
