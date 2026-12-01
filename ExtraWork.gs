/** ExtraWork.gs (NEW FILE) - Admin records extra work per day with an amount. Added to the payslip when
 *  EXTRA_WORK_ENABLED = Yes. Rows are never deleted: void with a reason. */

function extraOn_() { return SB_('EXTRA_WORK_ENABLED'); }
function extraNeed_(ctx) {
  if (!payslipAllowed_(ctx)) fail_('Extra Work is restricted to the Owner admin.');
  if (!extraOn_()) fail_('Extra Work is switched off. Turn it on in Settings > Extra Work.');
}
function extraOut_(x) {
  return {
    id: String(x['Extra ID']), empId: String(x['Employee ID']), name: String(x['Employee Name']),
    date: iso_(x['Date']), dateD: dmy_(x['Date']), amount: Number(x['Amount']) || 0, note: String(x['Note'] || ''),
    by: String(x['Recorded By'] || ''), voided: String(x['Voided']) === 'Yes', voidReason: String(x['Void Reason'] || '')
  };
}

/** Owner runs ONCE from the editor: creates the EXTRA WORK sheet and the setting. */
function extraWorkSetup() {
  assertOwnerRun_();
  initializeSheets_(ss_());
  seedSettings_();
  return 'Extra Work ready. Open Settings > Extra Work and switch it on.';
}

function adminExtraList_(ctx, p) {
  if (!payslipAllowed_(ctx)) return { restricted: true };
  const pm = attParseMonth_(p), nav = payslipMonthNav_(pm);
  const first = iso_(new Date(pm.y, pm.m - 1, 1)), last = iso_(new Date(pm.y, pm.m, 0));
  const emp = String(p.empId || '');
  const rows = readAll_('EXW').filter(x => x['Date'] instanceof Date && iso_(x['Date']) >= first && iso_(x['Date']) <= last &&
    (!emp || String(x['Employee ID']) === emp))
    .sort((a, b) => (b['Date'] - a['Date']) || String(a['Employee Name']).localeCompare(String(b['Employee Name'])));
  let total = 0;
  rows.forEach(x => { if (String(x['Voided']) !== 'Yes') total = r2_(total + (Number(x['Amount']) || 0)); });
  return plain_(Object.assign(nav, { enabled: extraOn_(), list: rows.map(extraOut_), total: total }));
}

/** One day's pay: payslip salary of that month / Settings > Payslip Day Basis. */
function extraRate_(ctx, empId, d) {
  const list = adminPayslipList_(ctx, { month: iso_(d).slice(0, 7) });
  const row = ((list && list.rows) || []).filter(r => String(r.empId) === String(empId))[0];
  const salary = row ? Number(row.salary) || 0 : 0;
  if (!(salary > 0)) {
    fail_(list && list.salErr ? 'Salary could not be read: ' + list.salErr : 'No salary found for this employee. Choose Manual and type the amount.');
  }
  const base = S_('PAYSLIP_DAY_BASIS') === 'MONTH_DAYS' ? new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() : 30;
  const rate = r2_(salary / base);
  return { rate: rate, text: 'Salary Rs ' + salary + ' / ' + base + ' days = Rs ' + rate.toFixed(2) };
}

function adminExtraRate_(ctx, p) {
  extraNeed_(ctx);
  const id = String(p.empId || '').trim(), d = parseYmd_(p.date);
  if (!id || !getEmpById_(id)) fail_('Please choose the employee.');
  if (!d) fail_('Please choose the date.');
  return extraRate_(ctx, id, d);
}

/** Create: { empId, date, mode, amount, note }.  Edit: { eid, mode, amount, note } (employee and date stay fixed). */
function adminExtraSave_(ctx, p) {
  extraNeed_(ctx);
  let amount = r2_(Number(p.amount)), rateText = '';
  if (p.mode === 'FIXED') {   // the server calculates the amount itself
    let id = String(p.empId || '').trim(), d = parseYmd_(p.date);
    if (p.eid) {
      const old = readWhere_('EXW', 'Extra ID', String(p.eid))[0];
      if (!old) fail_('Entry not found.');
      id = String(old['Employee ID']);
      d = old['Date'];
    }
    if (!id) fail_('Please choose an Active employee.');
    if (!(d instanceof Date)) fail_('Please choose the date.');
    const r = extraRate_(ctx, id, d);
    amount = r.rate;
    rateText = 'Fixed rate: ' + r.text;
  }
  if (!(amount > 0) || amount > 1000000) fail_('Enter the extra work amount for the day (more than 0).');
  const note = String(p.note || '').trim().slice(0, 300);
  let msg = '';
  withLock_(() => {
    if (p.eid) {
      const cur = readWhere_('EXW', 'Extra ID', String(p.eid))[0];
      if (!cur) fail_('Entry not found.');
      if (String(cur['Voided']) === 'Yes') fail_('This entry is voided.');
      attAssertOpen_(iso_(cur['Date']));
      updateObj_('EXW', cur._row, { 'Amount': amount, 'Note': note });
      log_(ctx, 'EXTRA_WORK_EDITED', 'PAYSLIP', String(cur['Extra ID']), 'Rs ' + cur['Amount'], 'Rs ' + amount, [rateText, note].filter(Boolean).join(' | '), 'SUCCESS');
      msg = 'Entry updated.';
      return;
    }
    const id = String(p.empId || '').trim(), e = getEmpById_(id);
    if (!e || e['Status'] !== 'Active') fail_('Please choose an Active employee.');
    const d = parseYmd_(p.date);
    if (!d) fail_('Please choose the date.');
    if (d > today_()) fail_('The date cannot be in the future.');
    const ymd = iso_(d);
    attAssertOpen_(ymd);
    if (e['Joining Date'] instanceof Date && ymd < iso_(e['Joining Date'])) fail_('This date is before the employee joined.');
    const dup = readAll_('EXW').some(x => String(x['Employee ID']) === id && String(x['Voided']) !== 'Yes' && x['Date'] instanceof Date && iso_(x['Date']) === ymd);
    if (dup) fail_('Extra work is already recorded for this employee on this date. Edit or void that entry.');
    const xid = uid_('EW'), now = new Date();
    appendMany_('EXW', [{ 'Extra ID': xid, 'Date': d, 'Employee ID': id, 'Employee Name': e['Employee Name'], 'Amount': amount,
      'Note': note, 'Recorded By': String(ctx.email || ''), 'Created At': now }]);
    log_(ctx, 'EXTRA_WORK_RECORDED', 'PAYSLIP', xid, '', 'Rs ' + amount + ' on ' + ymd, [id, rateText, note].filter(Boolean).join(' | '), 'SUCCESS');
    msg = 'Extra work of Rs ' + inr_(amount) + ' saved for ' + e['Employee Name'] + ' (' + dmy_(d) + ').';
  });
  ledgerQueue_();
  return { message: msg };
}

function adminExtraVoid_(ctx, p) {
  extraNeed_(ctx);
  const reason = String(p.reason || '').trim();
  if (reason.length < 3) fail_('Please give a reason (at least 3 characters).');
  withLock_(() => {
    const r = readWhere_('EXW', 'Extra ID', String(p.id || ''))[0];
    if (!r) fail_('Entry not found.');
    if (String(r['Voided']) === 'Yes') fail_('Already voided.');
    attAssertOpen_(iso_(r['Date']));
    updateObj_('EXW', r._row, { 'Voided': 'Yes', 'Voided By': String(ctx.email || ''), 'Void Reason': reason.slice(0, 300), 'Voided At': new Date() });
    log_(ctx, 'EXTRA_WORK_VOIDED', 'PAYSLIP', String(r['Extra ID']), 'Rs ' + r['Amount'], 'Voided', reason, 'SUCCESS');
  });
  ledgerQueue_();
  return { message: 'Entry voided. It is removed from the payslip.' };
}
