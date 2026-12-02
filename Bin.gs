/**
 * Bin.gs  -  Employee Bin (replaces the old Register.gs).
 *
 * Everything lives in this one EMS spreadsheet. There is no link to any other file.
 *
 *  - Delete = move the employee to the Bin (EMPLOYEE MASTER Status "Deleted") for BIN_DAYS days.
 *    The employee cannot sign in, and every record (leave, ledger, documents) is kept, so Restore brings it all back.
 *  - After BIN_DAYS the daily maintenance permanently removes the employee and all their records.
 *  - The Owner can also remove people from the Bin at once ("Delete forever").
 *  - Only the Owner admin can delete, restore or purge.
 */

/* ---------------- helpers ---------------- */
function needOwner_(ctx) { if (ctx.adminRole !== 'OWNER') fail_('Only the Owner admin can do this.'); }
function binDays_() { return Math.max(SN_('BIN_DAYS') || 30, 1); }

/* ================= MOVE TO BIN ================= */
function adminDeleteEmployee_(ctx, p) {
  needOwner_(ctx);
  let id = '';
  withLock_(() => {
    const emp = getEmpById_(p.id);
    if (!emp) fail_('Employee not found. It may already be deleted.');
    if (emp['Status'] === 'Deleted') fail_('This employee is already in the Bin.');
    id = String(emp['Employee ID']);
    const now = new Date();
    updateObj_('EMP', emp._row, { 'Prev Status': emp['Status'], 'Status': 'Deleted', 'Deleted At': now, 'Deleted By': ctx.email, 'Updated At': now });
    detSetStatus_(id, 'Inactive');
    log_(ctx, 'EMPLOYEE_MOVED_TO_BIN', 'EMPLOYEE', id, empOut_(emp), { deletedAt: dt_(now), retentionDays: binDays_() }, 'Kept for restore', 'SUCCESS');
  });
  return { message: 'Employee ' + id + ' moved to the Bin. It can be restored for ' + binDays_() + ' days.' };
}

/* ================= BIN LIST / RESTORE ================= */
function adminBinList_(ctx) {
  needOwner_(ctx);
  const days = binDays_();
  return plain_({ days: days, list: readAll_('EMP').filter(e => e['Status'] === 'Deleted').map(e => {
    const at = e['Deleted At'];
    const left = at instanceof Date ? Math.max(0, Math.ceil((at.getTime() + days * 86400000 - Date.now()) / 86400000)) : null;
    return { id: e['Employee ID'], name: e['Employee Name'], mobile: String(e['Phone'] || ''), at: dt_(at), by: e['Deleted By'], left: left };
  }) });
}

function adminBinRestore_(ctx, p) {
  needOwner_(ctx);
  let id = '';
  withLock_(() => {
    const emp = getEmpById_(p.id);
    if (!emp || emp['Status'] !== 'Deleted') fail_('This employee is not in the Bin.');
    const at = emp['Deleted At'];
    if (!(at instanceof Date)) fail_('The deletion time is missing, so this record cannot be restored safely.');
    if (Date.now() > at.getTime() + binDays_() * 86400000) fail_('The ' + binDays_() + '-day retention period is over. This record will be purged.');
    id = String(emp['Employee ID']);
    updateObj_('EMP', emp._row, { 'Status': 'Active', 'Inactive From': '', 'Active From': '', 'Deleted At': '', 'Deleted By': '', 'Prev Status': '', 'Updated At': new Date() });
    detSetStatus_(id, 'Active');
    log_(ctx, 'EMPLOYEE_RESTORED_FROM_BIN', 'EMPLOYEE', id, 'Deleted', 'Active', 'Same ID and records', 'SUCCESS');
    ledgerMaintenance_(ctx.email);
  });
  return { message: 'Employee ' + id + ' restored with the same ID and all records.' };
}

/* ================= PERMANENT REMOVAL ================= */
/** Removes the records of one employee from the other sheets and Drive. The EMPLOYEE MASTER row is removed by the caller. */
function purgeEmployeeData_(emp) {
  const id = String(emp['Employee ID']); let docs = 0;
  readAll_('APP').forEach(a => {
    if (String(a['Employee ID']) !== id || !a['Medical Document ID']) return;
    try { DriveApp.getFileById(a['Medical Document ID']).setTrashed(true); docs++; } catch (e) { /* already gone */ }
  });
  return { applications: purgeRows_('APP', 'Employee ID', id), ledger: purgeRows_('LED', 'Employee ID', id),
    bonus: purgeRows_('BON', 'Employee ID', id), unauthorized: purgeRows_('UNA', 'Employee ID', id), documents: docs,
    idDocs: purgeEmpDocs_(id), detailsRows: detDeleteRow_(id) };
}
/** Permanently removes one Bin employee. Re-checks inside the lock. Returns true if removed. Caller holds the lock. */
function binRemoveOne_(emp, ctxLog, why) {
  const f = getEmpById_(emp['Employee ID']);
  if (!f || f['Status'] !== 'Deleted') return false;
  const counts = purgeEmployeeData_(f);
  sh_('EMP').deleteRow(f._row);
  log_(ctxLog, 'EMPLOYEE_PURGED_FROM_BIN', 'EMPLOYEE', String(f['Employee ID']), empOut_(f), counts, why, 'SUCCESS');
  return true;
}
/** Removes every Bin employee whose retention period is over. Re-checks every record inside the lock, so a just-restored employee is safe. */
function binPurge_(who) {
  return withLock_(() => {
    const cutoff = Date.now() - binDays_() * 86400000;
    const due = readAll_('EMP').filter(e => e['Status'] === 'Deleted' && e['Deleted At'] instanceof Date && e['Deleted At'].getTime() <= cutoff)
      .sort((a, b) => b._row - a._row);
    let n = 0;
    due.forEach(e => {
      const f = getEmpById_(e['Employee ID']);
      if (!f || !(f['Deleted At'] instanceof Date) || f['Deleted At'].getTime() > cutoff) return;
      if (binRemoveOne_(f, { email: who, role: 'SYSTEM' }, 'Retention period over')) n++;
    });
    return n;
  });
}
function adminBinPurgeNow_(ctx) {
  needOwner_(ctx);
  const n = binPurge_(ctx.email);
  return { message: n ? n + ' expired employee(s) permanently removed.' : 'Nothing has passed the retention period yet.' };
}
/** Owner: "Delete forever" for ticked Bin employees (p.ids) or the whole Bin (p.all). Cannot be undone. */
function adminBinDelete_(ctx, p) {
  needOwner_(ctx);
  const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
  if (!p.all && !ids.length) fail_('Please tick at least one employee in the Bin.');
  const n = withLock_(() => {
    const list = readAll_('EMP').filter(e => e['Status'] === 'Deleted' && (p.all || ids.indexOf(String(e['Employee ID'])) > -1))
      .sort((a, b) => b._row - a._row);
    let c = 0;
    list.forEach(e => { if (binRemoveOne_(e, ctx, 'Deleted forever by the Owner')) c++; });
    return c;
  });
  return { message: n ? n + ' employee(s) permanently deleted.' : 'Nothing was deleted.' };
}

/** Called by the daily maintenance trigger. */
function binDailyJobs_() {
  try { const n = binPurge_('SYSTEM'); log_({ role: 'SYSTEM' }, 'BIN_DAILY_PURGE', 'SYSTEM', '', '', n, '', 'SUCCESS'); }
  catch (e) { log_({ role: 'SYSTEM' }, 'BIN_DAILY_PURGE_FAILED', 'SYSTEM', '', '', '', String(e && e.message ? e.message : e), 'ERROR'); }
}
