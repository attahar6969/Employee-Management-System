/**
 * Register.gs  (NEW FILE)  -  KE Employment integration, 30-day Bin, ID migration.
 *
 * RULES
 *  - KE Employment (separate sheet) is the master for Employee ID. LMS never generates IDs for new people.
 *  - Only these register columns are ever read: Employee ID, Full Name, Email, Mobile, Department,
 *    Designation, Joining Date, Status. Salary, Aadhaar, PAN, bank etc. are never read.
 *  - The ONLY write to the register is the Status cell of ONE row, found by exact Employee ID.
 *    Rows are never deleted, moved or otherwise changed.
 *  - Exception employees (setting KE_EXCEPTION_IDS, default EMP-003 = Sanju) are never synced,
 *    never migrated and never written to the register.
 *  - Delete = move to Bin (Status "Deleted") for KE_BIN_DAYS days. Purge removes LMS data only.
 *  - Sync never reactivates anyone and never re-creates anyone who is in the Bin or was purged.
 */

const KE_COLS_ = { id: 'Employee ID', name: 'Full Name', email: 'Email', mobile: 'Mobile', dept: 'Department',
  desig: 'Designation', joining: 'Joining Date', status: 'Status' };

/* ---------------- helpers ---------------- */
function needOwner_(ctx) { if (ctx.adminRole !== 'OWNER') fail_('Only the Owner admin can do this.'); }
function keExceptionIds_() { return S_('KE_EXCEPTION_IDS').split(/[,;]/).map(x => x.trim().toUpperCase()).filter(x => x); }
function isException_(id) { return keExceptionIds_().indexOf(String(id).trim().toUpperCase()) > -1; }
function binDays_() { return Math.max(SN_('KE_BIN_DAYS') || 30, 1); }

function keSheet_() {
  const id = S_('KE_SHEET_ID').trim();
  if (!id) fail_('KE Employment is not connected. Enter its file ID in Settings > KE Employment.');
  let ss;
  try { ss = SpreadsheetApp.openById(id); }
  catch (e) { fail_('The KE Employment sheet cannot be opened. Share it with the LMS owner account (Editor access) and check the file ID.'); }
  const sh = ss.getSheetByName(S_('KE_SHEET_TAB') || 'Employee Register');
  if (!sh) fail_('Tab "' + (S_('KE_SHEET_TAB') || 'Employee Register') + '" was not found in the KE Employment sheet.');
  return sh;
}
function keHeaderIdx_(sh) {
  const hdr = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const idx = {};
  Object.keys(KE_COLS_).forEach(k => {
    const i = hdr.indexOf(KE_COLS_[k]);
    if (i < 0) fail_('Column "' + KE_COLS_[k] + '" was not found in the KE Employment sheet.');
    idx[k] = i + 1;
  });
  return idx;
}
function keDate_(v) {
  if (v instanceof Date) return v;
  const s = String(v || '').trim();
  return s ? (parseYmd_(s) || '') : '';
}
/** Reads ONLY the allowed columns, one column at a time. */
function keRead_() {
  const sh = keSheet_(), idx = keHeaderIdx_(sh), last = sh.getLastRow();
  if (last < 2) return [];
  const n = last - 1, col = {};
  Object.keys(idx).forEach(k => { col[k] = sh.getRange(2, idx[k], n, 1).getValues(); });
  const out = [], seen = {};
  for (let i = 0; i < n; i++) {
    const id = String(col.id[i][0]).trim();
    if (!id) continue;
    if (seen[id]) fail_('Employee ID ' + id + ' appears twice in the KE Employment sheet. Please fix it there first.');
    seen[id] = 1;
    out.push({
      row: i + 2, id: id, name: String(col.name[i][0]).trim(), email: normEmail_(col.email[i][0]), mobile: normPhone_(col.mobile[i][0]),
      dept: String(col.dept[i][0]).trim(), desig: String(col.desig[i][0]).trim(), joining: keDate_(col.joining[i][0]),
      status: String(col.status[i][0]).trim().toLowerCase() === 'inactive' ? 'Inactive' : 'Active'
    });
  }
  return out;
}
/** The only register write. Returns {ok, error, skipped}. Never throws. */
function keSetStatus_(id, status) {
  if (isException_(id)) return { ok: true, skipped: 'EXCEPTION' };
  try {
    const sh = keSheet_(), idx = keHeaderIdx_(sh), last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'Register is empty.' };
    const ids = sh.getRange(2, idx.id, last - 1, 1).getValues(), hits = [];
    ids.forEach((r, i) => { if (String(r[0]).trim() === String(id)) hits.push(i + 2); });
    if (hits.length !== 1) return { ok: false, error: hits.length ? 'ID appears more than once in the register.' : 'ID not found in the register.' };
    sh.getRange(hits[0], idx.status).setValue(status);
    return { ok: true };
  } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
}

/* ---------------- tombstones (permanently purged people) ---------------- */
function addTomb_(emp) {
  PropertiesService.getScriptProperties().setProperty('TOMB_' + emp['Employee ID'],
    JSON.stringify({ m: normPhone_(emp['Phone']), e: normEmail_(emp['Email']), at: Date.now() }));
}
function isTomb_(r, all) {
  if (all['TOMB_' + r.id]) return true;
  return Object.keys(all).some(k => {
    if (k.indexOf('TOMB_') !== 0) return false;
    let t; try { t = JSON.parse(all[k]); } catch (e) { return false; }
    return (r.mobile && t.m === r.mobile) || (r.email && t.e === r.email);
  });
}
function keMatch_(r, emps) {
  return emps.filter(e => String(e['Employee ID']) === r.id)[0] ||
    emps.filter(e => (r.mobile && normPhone_(e['Phone']) === r.mobile) || (r.email && normEmail_(e['Email']) === r.email))[0] || null;
}
function keState_(r, emps, tombs) {
  const m = keMatch_(r, emps);
  if (!m) return isTomb_(r, tombs) ? 'DELETED_BEFORE' : (r.status === 'Inactive' ? 'INACTIVE' : 'NEW');
  if (isException_(m['Employee ID'])) return 'EXCEPTION';
  if (m['Status'] === 'Deleted') return 'BIN';
  return String(m['Employee ID']) === r.id ? 'IN_LMS' : 'ID_DIFFERS';
}

/* ================= ADMIN API ================= */
function adminKeList_(ctx) {
  const rows = keRead_(), emps = readAll_('EMP'), tombs = PropertiesService.getScriptProperties().getProperties();
  const order = { NEW: 0, ID_DIFFERS: 1, BIN: 2, DELETED_BEFORE: 3, INACTIVE: 4, EXCEPTION: 5, IN_LMS: 6 };
  const list = rows.map(r => ({ id: r.id, name: r.name, email: r.email, mobile: r.mobile, dept: r.dept, desig: r.desig,
    joining: iso_(r.joining), status: r.status, state: keState_(r, emps, tombs) }))
    .sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name));
  return plain_({ list: list });
}

function adminKeImport_(ctx, p) {
  const ids = Array.isArray(p.ids) ? p.ids.map(String) : [];
  if (!ids.length) fail_('Please tick at least one employee.');
  let added = 0; const skipped = [];
  withLock_(() => {
    const rows = keRead_(), tombs = PropertiesService.getScriptProperties().getProperties(), now = new Date();
    ids.forEach(id => {
      const r = rows.filter(x => x.id === id)[0];
      const emps = readAll_('EMP');
      if (!r) { skipped.push(id + ' (not in register)'); return; }
      const st = keState_(r, emps, tombs);
      if (st !== 'NEW') { skipped.push(r.name + ' (' + st + ')'); return; }
      if (r.name.length < 2) { skipped.push(id + ' (name missing)'); return; }
      if (!r.email && !r.mobile) { skipped.push(r.name + ' (no email or mobile)'); return; }
      if (r.email && !isEmail_(r.email)) { skipped.push(r.name + ' (invalid email)'); return; }
      if (r.mobile && r.mobile.length !== 10) { skipped.push(r.name + ' (mobile is not 10 digits)'); return; }
      appendObj_('EMP', { 'Employee ID': r.id, 'Employee Name': r.name, 'Email': r.email, 'Phone': r.mobile, 'Department': r.dept,
        'Designation': r.desig, 'Joining Date': r.joining, 'Status': 'Active', 'CL Balance': 0, 'SL Balance': 0,
        'Created At': now, 'Updated At': now, 'Source Sync': 'KE' });
      log_(ctx, 'EMPLOYEE_IMPORTED_FROM_KE', 'EMPLOYEE', r.id, '', { name: r.name, mobile: r.mobile }, 'Imported with KE Employee ID', 'SUCCESS');
      added++;
    });
    if (added) ledgerMaintenance_(ctx.email);
  });
  try { keSnapshots_(); } catch (e) { /* ignore */ }
  return { message: added + ' employee(s) imported.' + (skipped.length ? ' Skipped: ' + skipped.join('; ') + '.' : ''), added: added };
}

/** Register Inactive -> LMS Inactive. Never reactivates, never touches Bin or exception employees. */



/* ================= BIN ================= */
function adminDeleteEmployee_(ctx, p) {
  needOwner_(ctx);
  let id = '';
  withLock_(() => {
    const emp = getEmpById_(p.id);
    if (!emp) fail_('Employee not found. It may already be deleted.');
    if (emp['Status'] === 'Deleted') fail_('This employee is already in the Bin.');
    id = String(emp['Employee ID']);
    const now = new Date();
    updateObj_('EMP', emp._row, { 'Prev Status': emp['Status'], 'Status': 'Deleted', 'Deleted At': now, 'Deleted By': ctx.email,
      'Source Sync': isException_(id) ? 'EXCEPTION' : 'PENDING_INACTIVE', 'Updated At': now });
    log_(ctx, 'EMPLOYEE_MOVED_TO_BIN', 'EMPLOYEE', id, empOut_(emp), { deletedAt: dt_(now), retentionDays: binDays_() }, 'Kept for restore', 'SUCCESS');
  });
  let note = '';
  if (!isException_(id)) {
    const r = keSetStatus_(id, 'Inactive');
    withLock_(() => {
      const e2 = getEmpById_(id);
      if (e2) updateObj_('EMP', e2._row, { 'Source Sync': r.ok ? 'OK' : 'PENDING_INACTIVE' });
    });
    log_(ctx, r.ok ? 'KE_STATUS_SET_INACTIVE' : 'KE_STATUS_UPDATE_FAILED', 'EMPLOYEE', id, '', '', r.ok ? 'Register row marked Inactive' : r.error, r.ok ? 'SUCCESS' : 'FAILURE');
    if (!r.ok) note = ' The KE Employment sheet could not be updated now (' + r.error + '). The system will retry daily.';
  }
  return { message: 'Employee ' + id + ' moved to the Bin. It can be restored for ' + binDays_() + ' days.' + note };
}

function adminBinList_(ctx) {
  needOwner_(ctx);
  const days = binDays_();
  return plain_({ days: days, list: readAll_('EMP').filter(e => e['Status'] === 'Deleted').map(e => {
    const at = e['Deleted At'];
    const left = at instanceof Date ? Math.max(0, Math.ceil((at.getTime() + days * 86400000 - Date.now()) / 86400000)) : null;
    return { id: e['Employee ID'], name: e['Employee Name'], mobile: String(e['Phone'] || ''), at: dt_(at), by: e['Deleted By'], left: left, sync: e['Source Sync'] };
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
    updateObj_('EMP', emp._row, { 'Status': 'Active', 'Inactive From': '', 'Deleted At': '', 'Deleted By': '', 'Prev Status': '',
      'Source Sync': isException_(id) ? 'EXCEPTION' : 'PENDING_ACTIVE', 'Updated At': new Date() });
    log_(ctx, 'EMPLOYEE_RESTORED_FROM_BIN', 'EMPLOYEE', id, 'Deleted', 'Active', 'Same ID and records', 'SUCCESS');
    ledgerMaintenance_(ctx.email);
  });
  let note = '';
  if (!isException_(id)) {
    const r = keSetStatus_(id, 'Active');
    withLock_(() => { const e2 = getEmpById_(id); if (e2) updateObj_('EMP', e2._row, { 'Source Sync': r.ok ? 'OK' : 'PENDING_ACTIVE' }); });
    log_(ctx, r.ok ? 'KE_STATUS_SET_ACTIVE' : 'KE_STATUS_UPDATE_FAILED', 'EMPLOYEE', id, '', '', r.ok ? 'Register row marked Active' : r.error, r.ok ? 'SUCCESS' : 'FAILURE');
    if (!r.ok) note = ' The KE Employment sheet could not be updated now (' + r.error + '). It will retry daily.';
  }
  return { message: 'Employee ' + id + ' restored with the same ID and all records.' + note };
}

function purgeEmployeeData_(emp) {
  const id = String(emp['Employee ID']); let docs = 0;
  readAll_('APP').forEach(a => {
    if (String(a['Employee ID']) !== id || !a['Medical Document ID']) return;
    try { DriveApp.getFileById(a['Medical Document ID']).setTrashed(true); docs++; } catch (e) { /* already gone */ }
  });
  return { applications: purgeRows_('APP', 'Employee ID', id), ledger: purgeRows_('LED', 'Employee ID', id),
    bonus: purgeRows_('BON', 'Employee ID', id), unauthorized: purgeRows_('UNA', 'Employee ID', id), documents: docs, idDocs: purgeEmpDocs_(id) };
}
/** LMS only. Never touches the register. Re-checks every record inside the lock so a just-restored employee is safe. */
function binPurge_(who) {
  return withLock_(() => {
    const cutoff = Date.now() - binDays_() * 86400000;
    const due = readAll_('EMP').filter(e => e['Status'] === 'Deleted' && e['Deleted At'] instanceof Date && e['Deleted At'].getTime() <= cutoff)
      .sort((a, b) => b._row - a._row);
    let n = 0;
    due.forEach(e => {
      const f = getEmpById_(e['Employee ID']);
      if (!f || f['Status'] !== 'Deleted' || !(f['Deleted At'] instanceof Date) || f['Deleted At'].getTime() > cutoff || f._row !== e._row) return;
      const counts = purgeEmployeeData_(f);
      addTomb_(f);
      sh_('EMP').deleteRow(f._row);
      log_({ email: who, role: 'SYSTEM' }, 'EMPLOYEE_PURGED_FROM_BIN', 'EMPLOYEE', String(f['Employee ID']), empOut_(f), counts, 'Retention period over (LMS only, register untouched)', 'SUCCESS');
      n++;
    });
    return n;
  });
}
function adminBinPurgeNow_(ctx) {
  needOwner_(ctx);
  const n = binPurge_(ctx.email);
  return { message: n ? n + ' expired employee(s) permanently removed from the LMS.' : 'Nothing has passed the retention period yet.' };
}

/** Retries register writes that failed earlier (Bin or restore). */
function keRetryWrites_(who) {
  return withLock_(() => {
    let n = 0;
    readAll_('EMP').forEach(e => {
      const s = e['Source Sync'];
      if (s !== 'PENDING_INACTIVE' && s !== 'PENDING_ACTIVE') return;
      if (isException_(e['Employee ID'])) return;
      if (s === 'PENDING_INACTIVE' && e['Status'] !== 'Deleted') return;
      if (s === 'PENDING_ACTIVE' && e['Status'] === 'Deleted') return;
      const r = keSetStatus_(String(e['Employee ID']), s === 'PENDING_INACTIVE' ? 'Inactive' : 'Active');
      if (r.ok) { updateObj_('EMP', e._row, { 'Source Sync': 'OK' }); n++; }
    });
    return n;
  });
}

/** Called by the daily maintenance trigger. */
function keDailyJobs_() {
  const run = (name, fn) => {
    try { const r = fn(); log_({ role: 'SYSTEM' }, 'KE_DAILY_' + name, 'SYSTEM', '', '', r, '', 'SUCCESS'); }
    catch (e) { log_({ role: 'SYSTEM' }, 'KE_DAILY_' + name + '_FAILED', 'SYSTEM', '', '', '', String(e && e.message ? e.message : e), 'ERROR'); }
  };
  if (S_('KE_SHEET_ID').trim()) {
    run('RETRY', () => keRetryWrites_('SYSTEM'));
    run('PUSH', () => withLock_(() => kePushInactive_('SYSTEM')));
    run('SYNC', () => withLock_(() => keSyncStatus_('SYSTEM')));
    run('SNAP', () => { keSnapshots_(); return 'ok'; });
  }
  run('PURGE', () => binPurge_('SYSTEM'));
}

/* ================= ID MIGRATION (Owner, preview then confirm) ================= */
function keMigrationPlan_() {
  const rows = keRead_(), emps = readAll_('EMP'), byId = {}, plan = [], notes = [];
  rows.forEach(r => { byId[r.id] = r; });
  emps.forEach(e => {
    const id = String(e['Employee ID']);
    if (isException_(id)) { notes.push(e['Employee Name'] + ' (' + id + ') is an exception and stays as it is.'); return; }
    if (e['Status'] === 'Deleted' || byId[id]) return;
    const ph = normPhone_(e['Phone']), em = normEmail_(e['Email']);
    const hits = rows.filter(r => (ph && r.mobile === ph) || (em && r.email === em));
    if (hits.length !== 1) { notes.push(e['Employee Name'] + ' (' + id + '): ' + (hits.length ? 'matches several register rows' : 'not found in the register') + '. Left unchanged.'); return; }
    if (emps.some(x => String(x['Employee ID']) === hits[0].id)) { notes.push(e['Employee Name'] + ': ID ' + hits[0].id + ' is already used by another LMS employee. Left unchanged.'); return; }
    plan.push({ oldId: id, newId: hits[0].id, name: e['Employee Name'], regName: hits[0].name });
  });
  const cnt = {}; plan.forEach(x => { cnt[x.newId] = (cnt[x.newId] || 0) + 1; });
  const ok = plan.filter(x => cnt[x.newId] === 1);
  plan.filter(x => cnt[x.newId] > 1).forEach(x => notes.push(x.name + ': two LMS employees match ' + x.newId + '. Left unchanged.'));
  return { plan: ok, notes: notes };
}
function adminKeMigrationPreview_(ctx) { needOwner_(ctx); return plain_(keMigrationPlan_()); }

function renameIdIn_(key, oldId, newId) {
  const sh = sh_(key), last = sh.getLastRow();
  if (last < 2) return 0;
  const rg = sh.getRange(2, COLS[key].indexOf('Employee ID') + 1, last - 1, 1), v = rg.getValues();
  let n = 0;
  v.forEach(r => { if (String(r[0]) === oldId) { r[0] = newId; n++; } });
  if (n) rg.setValues(v);
  return n;
}
function adminKeMigrationApply_(ctx, p) {
  needOwner_(ctx);
  if (!p.confirm) fail_('Please confirm the migration.');
  let done = 0;
  withLock_(() => {
    const pl = keMigrationPlan_().plan;
    if (!pl.length) fail_('Nothing to migrate.');
    try {
      DriveApp.getFileById(ss_().getId()).makeCopy('LMS backup before ID migration ' + Utilities.formatDate(new Date(), tz_(), 'yyyy-MM-dd HH-mm'));
    } catch (e) { fail_('The safety backup could not be created, so nothing was changed. ' + e); }
    pl.forEach(x => {
      const c = { applications: renameIdIn_('APP', x.oldId, x.newId), ledger: renameIdIn_('LED', x.oldId, x.newId),
        bonus: renameIdIn_('BON', x.oldId, x.newId), unauthorized: renameIdIn_('UNA', x.oldId, x.newId), employee: renameIdIn_('EMP', x.oldId, x.newId) };
      log_(ctx, 'EMPLOYEE_ID_MIGRATED', 'EMPLOYEE', x.newId, x.oldId, c, x.name + ': ' + x.oldId + ' -> ' + x.newId, 'SUCCESS');
      done++;
    });
    refreshEmpBalances_();
  });
  return { message: done + ' employee ID(s) changed to the KE Employment IDs. A backup copy of the LMS file was saved in your Drive.' };
}

/* ================= ONE-TIME UPGRADE (owner runs from the editor) ================= */
function upgradeForKeIntegration() {
  assertOwnerRun_();
  initializeSheets_(ss_());     // adds the new EMPLOYEE MASTER columns + Status list incl. Deleted
  seedSettings_();              // adds the KE Employment settings
  return 'Upgrade done. Now open Settings > KE Employment in the web app and enter the file ID.';
}
