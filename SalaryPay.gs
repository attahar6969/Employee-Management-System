/** SalaryPay.gs - the accountant (an employee) records salary payments.
 *  Payments are rows in PAYMENTS. A row is never deleted: "undo" = void with a reason. */

function payAccIds_() { return S_('PAYSLIP_ACCOUNTANT').split(',').map(x => x.trim()).filter(x => x); }
function isAccountant_(id) { return payAccIds_().indexOf(String(id)) > -1; }
function needAccountant_(ctx) { if (!isAccountant_(ctx.id)) fail_('You are not allowed to use Salary Payments.'); }
function payBy_(ctx) { return String(ctx.email || ctx.id || ''); }

function payDate_(s) {
  const d = s ? parseYmd_(s) : today_();
  if (!d) fail_('Please choose a valid payment date.');
  if (d > today_()) fail_('The payment date cannot be in the future.');
  return d;
}

/** Builds (and logs) one PAYMENTS row object. The caller appends it with appendMany_ inside withLock_. */
function payNewObj_(ctx, o) {
  const id = uid_('PAY');
  log_(ctx, o.type === 'Salary' ? 'SALARY_PAYMENT_RECORDED' : 'ADVANCE_REPAYMENT_RECORDED', 'PAYSLIP', o.empId + '/' + o.ym,
    '', 'Rs ' + o.amount, o.mode + (o.note ? ' - ' + o.note : ''), 'SUCCESS');
  return {
    'Payment ID': id, 'Date': o.date, 'Employee ID': o.empId, 'Employee Name': o.name, 'Type': o.type, 'For Month': o.ym,
    'Amount': o.amount, 'Mode': o.mode, 'Note': String(o.note || '').slice(0, 300), 'Recorded By': payBy_(ctx),
    'Created At': new Date(), 'Request Key': o.key || ''
  };
}
function payKeyUsed_(key) { return !!key && readWhere_('PAY', 'Request Key', key).length > 0; }

/** Void (never delete). wantType = 'Salary' or 'Advance repayment'. */
function payVoid_(ctx, paymentId, reason, wantType) {
  reason = String(reason || '').trim();
  if (reason.length < 3) fail_('Please give a reason (at least 3 characters).');
  withLock_(() => {
    const r = readWhere_('PAY', 'Payment ID', String(paymentId || ''))[0];
    if (!r) fail_('Payment not found.');
    if (String(r['Voided']) === 'Yes') fail_('This payment is already voided.');
    if (String(r['Type']) !== wantType) fail_(wantType === 'Salary' ? 'Only the Owner can void an advance repayment.' : 'This is a salary payment. The accountant voids it from Salary Payments.');
    updateObj_('PAY', r._row, { 'Voided': 'Yes', 'Voided By': payBy_(ctx), 'Void Reason': reason.slice(0, 300), 'Voided At': new Date() });
    log_(ctx, 'PAYMENT_VOIDED', 'PAYSLIP', String(r['Employee ID']) + '/' + ymOf_(r['For Month']), 'Rs ' + r['Amount'], 'Voided', reason, 'SUCCESS');
  });
  ledgerQueue_();
}

/* ---------- Owner: choose the accountant (unchanged) ---------- */
function adminPayAccGet_(ctx) {
  needOwner_(ctx);
  return plain_({
    current: payAccIds_()[0] || '',
    list: readAll_('EMP').filter(e => e['Status'] === 'Active')
      .map(e => ({ id: String(e['Employee ID']), name: String(e['Employee Name']) })).sort((a, b) => a.name.localeCompare(b.name))
  });
}
function adminPayAccSave_(ctx, p) {
  needOwner_(ctx);
  const id = String(p.id || '').trim();
  withLock_(() => {
    if (id) {
      const e = getEmpById_(id);
      if (!e || e['Status'] !== 'Active') fail_('Please choose an Active employee.');
    }
    setSettingRaw_(ctx, 'PAYSLIP_ACCOUNTANT', id);
  });
  return { message: id ? 'Accountant saved. He sees "Salary Payments" after he signs in again.' : 'Accountant removed.' };
}

/* ---------- Accountant (employee side) ---------- */
function empPayAccList_(ctx, p) {
  needAccountant_(ctx);
  const pm = empSlipMonth_(p), last = empSlipLast_();
  const key = x => x.getFullYear() + '-' + pad_(x.getMonth() + 1, 2);
  const nav = {
    month: pm.ym, label: MONTHS_LONG_[pm.m - 1] + ' ' + pm.y,
    prev: (pm.y <= 2020 && pm.m === 1) ? '' : key(new Date(pm.y, pm.m - 2, 1)),
    next: (pm.y === last.y && pm.m === last.m) ? '' : key(new Date(pm.y, pm.m, 1))
  };
  const all = payslipAll_(pm, null, true);
  const rows = all.slips.map(s => {
    let ready = true, why = '';
    if (s.net === null) { ready = false; why = 'Salary not set'; }
    else if (s.att.pending > 0) { ready = false; why = s.att.pending + ' day(s) waiting for approval'; }
    return {
      empId: s.empId, name: s.name, dept: s.dept, net: s.net, ready: ready, why: why,
      status: s.status, paidAmt: s.paidAmt, balance: s.balance, paid: s.paid ? s.paid.d : '',
      changed: !!(s.paidAmt > 0 && s.paidAmt > s.net),          // overpaid after a later attendance correction
      prevDue: s.prevDue, dueNotReady: s.dueNotReady, payable: s.payable, extra: s.extra ? s.extra.amount : 0,
      advRecovery: s.advRecovery, advBalance: s.advBalance, advLines: s.advLines,
      payments: s.payments
    };
  });
  return plain_(Object.assign(nav, { rows: rows }));
}

/** Record ONE payment. p = { month, empId, amount, date:'yyyy-MM-dd', mode, note, requestId } */
function empPayAccPay_(ctx, p) {
  needAccountant_(ctx);
  const pm = empSlipMonth_(p);
  if (String(p.month) !== pm.ym) fail_('Please choose a finished month.');
  const id = String(p.empId || '').trim();
  if (!id) fail_('Please select an employee.');
  const mode = String(p.mode || 'Cash');
  if (PAY_MODES_.indexOf(mode) < 0) fail_('Please choose Cash, Bank or UPI.');
  const date = payDate_(p.date);
  const key = String(p.requestId || '').trim().slice(0, 60);
  let msg = '';
  withLock_(() => {
    if (key && payKeyUsed_(key)) { msg = 'This payment was already recorded.'; return; }
    const s = payslipAll_(pm, null, true).slips.filter(x => String(x.empId) === id)[0];
    if (!s) fail_('No payslip found for this employee and month.');
    if (s.net === null) fail_('Salary is not set for this employee.');
    if (s.att.pending > 0) fail_('Some days are still waiting for approval. Payment is blocked until Admin approves them.');
    const amt = r2_(Number(p.amount));
    if (!(amt > 0)) fail_('Enter an amount greater than 0.');
    if (amt > s.balance + 0.005) fail_('The amount is more than the balance (Rs ' + inr_(s.balance) + ').');
    appendMany_('PAY', [payNewObj_(ctx, { empId: id, name: s.name, type: 'Salary', ym: pm.ym, amount: amt, date: date, mode: mode, note: p.note, key: key })]);
    msg = 'Rs ' + inr_(amt) + ' recorded for ' + s.name + '. Balance Rs ' + inr_(r2_(s.balance - amt)) + '.';
  });
  ledgerQueue_();
  return { message: msg };
}

/** "Mark all ready as Paid": pays each selected employee's FULL remaining balance. p = { month, ids:[], mode, requestId } */
function empPayAccMark_(ctx, p) {
  needAccountant_(ctx);
  if (p.undo) {
  const pmU = empSlipMonth_(p);
  const idsU = Array.isArray(p.ids) ? p.ids.map(String) : [];
  if (!idsU.length) fail_('Please select an employee.');
  const allU = payslipAll_(pmU, null, true);
  let nU = 0;
  idsU.forEach(id => {
    const s = allU.slips.filter(x => String(x.empId) === id)[0];
    if (!s) return;
    (s.payments || []).forEach(pay => {
      payVoid_(ctx, pay.id, 'Undone by accountant from Salary Payments', 'Salary');
      nU++;
    });
  });
  if (!nU) fail_('No payment found to undo.');
  return { message: nU + ' payment(s) voided. The amount is due again.' };
}
  const pm = empSlipMonth_(p);
  if (String(p.month) !== pm.ym) fail_('Please choose a finished month.');
  const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
  if (!ids.length) fail_('Please select an employee.');
  const mode = String(p.mode || 'Cash');
  if (PAY_MODES_.indexOf(mode) < 0) fail_('Please choose Cash, Bank or UPI.');
  const rk = String(p.requestId || '').trim().slice(0, 50);
  let done = 0, skipped = 0, total = 0;
  withLock_(() => {
    const all = payslipAll_(pm, null, true), used = {}, objs = [], date = today_();
    readAll_('PAY').forEach(r => { const k = String(r['Request Key']); if (k) used[k] = 1; });
    ids.forEach(id => {
      const s = all.slips.filter(x => String(x.empId) === id)[0];
      const key = rk ? rk + '|' + id : '';
      if (!s || s.net === null || s.att.pending > 0 || !(s.balance > 0) || (key && used[key])) { skipped++; return; }
      objs.push(payNewObj_(ctx, { empId: id, name: s.name, type: 'Salary', ym: pm.ym, amount: s.balance, date: date, mode: mode, note: 'Paid in full', key: key }));
      done++; total = r2_(total + s.balance);
    });
    appendMany_('PAY', objs);
  });
  if (done) ledgerQueue_();
  if (!done) fail_('Nothing was changed. These slips may already be fully paid, or still have days waiting for approval.');
  return { message: done + ' payment(s) recorded, Rs ' + inr_(total) + ' in total.' + (skipped ? ' ' + skipped + ' skipped.' : '') };
}

/** Void a salary payment. p = { paymentId, reason } */
function empPayAccVoid_(ctx, p) {
  needAccountant_(ctx);
  payVoid_(ctx, p.paymentId, p.reason, 'Salary');
  return { message: 'Payment voided. The amount is due again.' };
}
