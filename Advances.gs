/** Advances.gs (NEW FILE) - Owner records / cancels employee advances. Every action is logged under module PAYSLIP. */

function advNowYm_() { const t = today_(); return t.getFullYear() + '-' + pad_(t.getMonth() + 1, 2); }

function adminAdvList_(ctx, p) {
  needOwner_(ctx);
  const cur = advNowYm_(), curIdx = ymIdx_(cur), eng = payEngine_(cur);
  const st = String(p.status || ''), emp = String(p.empId || '');
  const rows = readAll_('ADV').filter(a => (!st || String(a['Status']) === st) && (!emp || String(a['Employee ID']) === emp)).map(a => {
    const id = String(a['Advance ID']), e = eng.adv[id], gone = e && e.stopIdx <= curIdx;
    const lg = e && e.log[cur];
    return {
      id: id, empId: String(a['Employee ID']), name: String(a['Employee Name']), date: dmy_(a['Date Given']),
      amount: Number(a['Amount']) || 0, inst: Number(a['Instalment Amount']) || 0, start: ymOf_(a['Start Month']),
      startLabel: ymLabel_(ymOf_(a['Start Month'])), status: String(a['Status']), note: String(a['Note'] || ''),
      reason: String(a['Cancel Reason'] || ''), by: String(a['Recorded By'] || ''),
      recovered: e ? e.recovered : 0, repaid: e ? e.repaid : 0,
      balance: e && !gone ? e.remaining : 0, writtenOff: gone ? e.remaining : 0,
      plannedThisMonth: lg && lg.planned ? lg.rec : 0
    };
  }).reverse();
  return plain_({ rows: rows, totalBalance: r2_(rows.reduce((t, r) => t + r.balance, 0)) });
}

/** p = { empId, date:'yyyy-MM-dd', amount, instalment, startMonth:'yyyy-MM' (blank = month after the date), note } */
function adminAdvSave_(ctx, p) {
  needOwner_(ctx);
  const id = String(p.empId || '').trim(), e = getEmpById_(id);
  if (!e || e['Status'] !== 'Active') fail_('Please choose an Active employee.');
  const amount = r2_(Number(p.amount)), inst = r2_(Number(p.instalment));
  if (!(amount > 0)) fail_('Enter the advance amount.');
  if (!(inst > 0)) fail_('Enter the monthly instalment.');
  if (inst > amount) fail_('The instalment cannot be more than the advance amount.');
  const d = p.date ? parseYmd_(p.date) : today_();
  if (!d) fail_('Please choose a valid date.');
  if (d > today_()) fail_('The advance date cannot be in the future.');
  const gIdx = d.getFullYear() * 12 + d.getMonth();
  let sm = String(p.startMonth || '').trim();
  if (!sm) sm = idxYm_(gIdx + 1);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(sm)) fail_('Start month must look like 2026-12.');
  if (ymIdx_(sm) < gIdx) fail_('The start month cannot be before the month the advance was given.');
  let newId = '';
  withLock_(() => {
    const last = empSlipLast_(), lastIdx = last.y * 12 + last.m - 1;
    if (ymIdx_(sm) <= lastIdx) {
      const paid = payRows_().filter(r => String(r['Employee ID']) === id && String(r['Type']) !== 'Advance repayment' && ymIdx_(ymOf_(r['For Month'])) >= ymIdx_(sm));
      if (paid.length) fail_('Salary for ' + ymLabel_(ymOf_(paid[0]['For Month'])) + ' is already paid. Choose a later start month.');
    }
    const dup = readAll_('ADV').some(a => String(a['Employee ID']) === id && String(a['Status']) !== 'Cancelled' && Number(a['Amount']) === amount &&
      a['Date Given'] instanceof Date && iso_(a['Date Given']) === iso_(d) && a['Created At'] instanceof Date && (Date.now() - a['Created At'].getTime()) < 300000);
    if (dup) fail_('This advance was just saved. Please refresh the list.');
    newId = 'ADV-' + pad_(nextSeq_('ADV'), 4);
    const now = new Date();
    appendMany_('ADV', [{ 'Advance ID': newId, 'Employee ID': id, 'Employee Name': e['Employee Name'], 'Date Given': d, 'Amount': amount,
      'Instalment Amount': inst, 'Start Month': sm, 'Status': 'Active', 'Note': String(p.note || '').slice(0, 300),
      'Recorded By': ctx.email, 'Created At': now, 'Updated At': now }]);
    log_(ctx, 'ADVANCE_SAVED', 'PAYSLIP', newId, '', 'Rs ' + amount + ' / ' + inst + ' per month from ' + sm, id, 'SUCCESS');
  });
  ledgerQueue_();
  return { message: 'Advance ' + newId + ' saved. Recovery starts with the ' + ymLabel_(sm) + ' payslip.', id: newId };
}

/** p = { id, reason }. Nothing recovered yet = Cancelled. Something already recovered or repaid = the rest is written off (Closed). */
function adminAdvCancel_(ctx, p) {
  needOwner_(ctx);
  const reason = String(p.reason || '').trim();
  if (reason.length < 3) fail_('Please give a reason (at least 3 characters).');
  let msg = '';
  withLock_(() => {
    const a = readWhere_('ADV', 'Advance ID', String(p.id || ''))[0];
    if (!a) fail_('Advance not found.');
    if (String(a['Status']) === 'Cancelled') fail_('This advance is already cancelled.');
    if (String(a['Status']) === 'Closed' && String(a['Cancel Reason'] || '') !== '') fail_('This advance is already written off.');
    const e = payEngine_(advNowYm_()).adv[String(a['Advance ID'])];
    const done = e ? r2_(e.recovered + e.repaid) : 0, left = e ? e.remaining : Number(a['Amount']);
    const now = new Date();
    if (done <= 0) {
      updateObj_('ADV', a._row, { 'Status': 'Cancelled', 'Cancel Reason': reason, 'Updated At': now });
      msg = 'Advance cancelled.';
    } else if (left > 0) {
      updateObj_('ADV', a._row, { 'Status': 'Closed', 'Cancel Reason': 'Written off: ' + reason, 'Updated At': now });
      msg = 'Rs ' + inr_(left) + ' written off. Recovery stops from this month.';
    } else fail_('This advance is already fully recovered.');
    log_(ctx, done <= 0 ? 'ADVANCE_CANCELLED' : 'ADVANCE_WRITTEN_OFF', 'PAYSLIP', String(a['Advance ID']), String(a['Status']), done <= 0 ? 'Cancelled' : 'Closed', reason, 'SUCCESS');
  });
  ledgerQueue_();
  return { message: msg };
}

/** p = { id } -> month-by-month ledger of one advance + the employee's cash repayments. */
function adminAdvLedger_(ctx, p) {
  needOwner_(ctx);
  const id = String(p.id || ''), a = readWhere_('ADV', 'Advance ID', id)[0];
  if (!a) fail_('Advance not found.');
  const cur = advNowYm_(), curIdx = ymIdx_(cur), eng = payEngine_(cur), e = eng.adv[id];
  const gi = ymIdx_(ymOf_(a['Date Given'])), amount = Number(a['Amount']) || 0, rows = [];
  let bal = 0;
  if (e) {
    for (let i = gi; i <= curIdx; i++) {
      const k = idxYm_(i), lg = e.log[k] || {};
      const given = i === gi ? amount : 0, rec = lg.planned ? 0 : (lg.rec || 0), repay = lg.repay || 0;
      const wo = e.stopIdx === i ? e.remaining : 0, opening = bal;
      bal = r2_(opening + given - rec - repay - wo);
      rows.push({ ym: k, label: ymLabel_(k), opening: opening, given: given, recovered: rec, repaid: repay,
        planned: lg.planned ? (lg.rec || 0) : 0, writtenOff: wo, closing: bal });
    }
  }
  const reps = payRows_().filter(r => String(r['Type']) === 'Advance repayment' && String(r['Employee ID']) === String(a['Employee ID']))
    .map(r => ({ id: String(r['Payment ID']), d: dmy_(r['Date']), amt: Number(r['Amount']) || 0, mode: String(r['Mode']), note: String(r['Note'] || '') }));
  return plain_({ id: id, name: String(a['Employee Name']), status: String(a['Status']), amount: amount, rows: rows, repayments: reps, cancelled: !e });
}

/** Optional: employee repays part of an advance in cash. p = { empId, amount, date, mode, note, requestId } */
function adminAdvRepay_(ctx, p) {
  needOwner_(ctx);
  const id = String(p.empId || '').trim(), e = getEmpById_(id);
  if (!e) fail_('Employee not found.');
  const amt = r2_(Number(p.amount)), mode = String(p.mode || 'Cash'), d = payDate_(p.date), key = String(p.requestId || '').trim().slice(0, 60);
  if (!(amt > 0)) fail_('Enter an amount greater than 0.');
  if (PAY_MODES_.indexOf(mode) < 0) fail_('Please choose Cash, Bank or UPI.');
  let msg = '';
  withLock_(() => {
    if (key && payKeyUsed_(key)) { msg = 'This repayment was already recorded.'; return; }
    const cur = advNowYm_(), curIdx = ymIdx_(cur), eng = payEngine_(cur);
    const out = r2_((eng.advByEmp[id] || []).reduce((t, a) => t + (a.stopIdx <= curIdx ? 0 : a.remaining), 0));
    if (amt > out + 0.005) fail_('The repayment is more than the advance balance (Rs ' + inr_(out) + ').');
    appendMany_('PAY', [payNewObj_(ctx, { empId: id, name: e['Employee Name'], type: 'Advance repayment', ym: ymOf_(d), amount: amt, date: d, mode: mode, note: p.note, key: key })]);
    msg = 'Repayment of Rs ' + inr_(amt) + ' recorded.';
  });
  ledgerQueue_();
  return { message: msg };
}
function adminAdvRepayVoid_(ctx, p) {
  needOwner_(ctx);
  payVoid_(ctx, p.paymentId, p.reason, 'Advance repayment');
  return { message: 'Repayment voided.' };
}
/** Accountant: advance save (Owner wale function ko hi use karta hai) */
function empPayAccAdvance_(ctx, p) {
  needAccountant_(ctx);
  if (String(p.empId || '').trim() === String(ctx.id)) fail_('You cannot record an advance for yourself.');
  const c2 = { role: 'EMPLOYEE', adminRole: 'OWNER', id: ctx.id, email: ctx.email };
  return adminAdvSave_(c2, p);
}

/** Accountant: advances ki list + employee dropdown */
function empPayAccAdvList_(ctx, p) {
  needAccountant_(ctx);
  const cur = advNowYm_(), curIdx = ymIdx_(cur), eng = payEngine_(cur);
  const rows = readAll_('ADV').filter(a => String(a['Status']) === 'Active').map(a => {
    const id = String(a['Advance ID']), e = eng.adv[id], gone = e && e.stopIdx <= curIdx;
    return { id: id, empId: String(a['Employee ID']), name: String(a['Employee Name']), date: dmy_(a['Date Given']),
      amount: Number(a['Amount']) || 0, inst: Number(a['Instalment Amount']) || 0,
      startLabel: ymLabel_(ymOf_(a['Start Month'])), balance: e && !gone ? e.remaining : 0 };
  }).reverse();
  return plain_({
    rows: rows,
    emps: readAll_('EMP').filter(e => e['Status'] === 'Active' && String(e['Employee ID']) !== String(ctx.id))
      .map(e => ({ id: String(e['Employee ID']), name: String(e['Employee Name']) })).sort((a, b) => a.name.localeCompare(b.name))
  });
}
