/** LatePunch.gs (NEW FILE) - late punch rules, ask-Admin flow, Gen-Z messages. Everything is behind LATE_PUNCH_ENABLED. */

const LATE_MSGS_ = {
  late: [
    'Bestie, you rolled in at {t}. The clock was not waiting for you 😭 Try to be earlier tomorrow!',
    'Late punch at {t} 💀 Office starts at {c}. Main character energy is cool, but be on time tomorrow.',
    'Fashionably late is not a thing here 😅 Punched in at {t}. Do better tomorrow, we believe in you!'
  ],
  short: [
    'Only {h} today, bro 😬 The goal is {m} hours. You have to do better tomorrow.',
    '{h} done, {m} h needed. Kinda mid, not gonna lie 🫠 Lock in tomorrow 🔒',
    'Ngl, {h} is giving "left early" 😶 Aim for {m} hours tomorrow, you got this.'
  ],
  great: [
    '{h} worked, that is a W 🔥 Great job, keep it up!',
    'You crossed {m} hours. Absolute legend 👑 Keep it up!',
    'Slay! {h} of pure grind 💪 Keep this energy going!'
  ]
};

function lateOn_() { return SB_('LATE_PUNCH_ENABLED'); }
function lateCutoffMin_() {
  const m = /^(\d{1,2}):(\d{2})$/.exec(S_('LATE_PUNCH_TIME') || '10:45');
  return m ? (+m[1]) * 60 + (+m[2]) : 645;
}
function minOfDay_(d) { const p = Utilities.formatDate(d, tz_(), 'HH:mm').split(':'); return (+p[0]) * 60 + (+p[1]); }
function isLateIn_(d) { return d instanceof Date && minOfDay_(d) > lateCutoffMin_(); }

/** Late punch-ins of this employee in the month of ymd (the day ymd itself is not counted). */
function lateUsed_(empId, ymd) {
  const ym = ymd.slice(0, 7); let n = 0;
  readWhere_('ATT', 'Employee ID', empId).forEach(r => {
    const t = r['Punch In Time'];
    if (!(r['Date'] instanceof Date) || !(t instanceof Date)) return;
    const k = iso_(r['Date']);
    if (k.slice(0, 7) !== ym || k === ymd) return;
    if (String(r['In Request Key']) === 'ADMIN') return;      // times set by Admin never count
    if (isLateIn_(t)) n++;
  });
  return n;
}
function lateReqToday_(empId, ymd) {
  const l = readWhere_('LTR', 'Employee ID', empId).filter(r => r['Date'] instanceof Date && iso_(r['Date']) === ymd);
  return l.length ? l[l.length - 1] : null;
}
function lateInfo_(emp, now) {
  if (!lateOn_()) return { on: false };
  const ymd = iso_(now), id = String(emp['Employee ID']), free = Math.max(0, SN_('LATE_FREE_DAYS'));
  const used = lateUsed_(id, ymd), rq = lateReqToday_(id, ymd);
  return { on: true, cutoff: S_('LATE_PUNCH_TIME') || '10:45', cutoffMin: lateCutoffMin_(), free: free, used: used,
    freeLeft: Math.max(0, free - used), perm: rq ? String(rq['Status']) : '', remarks: rq ? String(rq['Admin Remarks'] || '') : '' };
}
/** True when this punch-in must be refused until Admin allows it. */
function lateBlocked_(emp, now) {
  if (!lateOn_() || !isLateIn_(now)) return false;
  const i = lateInfo_(emp, now);
  return i.freeLeft <= 0 && i.perm !== 'ALLOWED';
}
function lateMarkUsed_(empId, ymd) {
  const r = lateReqToday_(empId, ymd);
  if (r && String(r['Status']) === 'ALLOWED') updateObj_('LTR', r._row, { 'Status': 'USED' });
}

function lateFill_(s, o) { return s.replace(/\{(\w)\}/g, (m, k) => o[k] === undefined ? m : o[k]); }
function latePick_(arr, ymd, salt) { let h = salt || 0; for (let i = 0; i < ymd.length; i++) h = (h * 31 + ymd.charCodeAt(i)) % 9973; return arr[h % arr.length]; }

/** Gen-Z messages for one attendance row: [{ tone: 'late'|'short'|'great', text }]. Same text all day (picked from the date). */
function lateVibe_(emp, row, ymd) {
  const out = [];
  if (!lateOn_() || !row) return out;
  const inT = row['Punch In Time'], outT = row['Punch Out Time'];
  if (!(inT instanceof Date) || String(row['In Request Key']) === 'ADMIN') return out;
  if (isLateIn_(inT)) out.push({ tone: 'late', text: lateFill_(latePick_(LATE_MSGS_.late, ymd, 1), { t: attTime_(inT), c: S_('LATE_PUNCH_TIME') || '10:45' }) });
  if (outT instanceof Date && !punchInOnly_(emp) && String(row['Out Request Key']) !== 'ADMIN') {
    const min = SN_('ATTENDANCE_MIN_HOURS') || 9, worked = (outT.getTime() - inT.getTime()) / 3600000;
    const tone = worked >= min ? 'great' : 'short';
    out.push({ tone: tone, text: lateFill_(latePick_(LATE_MSGS_[tone], ymd, 2), { h: attHours_(inT, outT), m: min }) });
  }
  return out;
}

/* ---------- employee: ask Admin ---------- */
function empLateAsk_(ctx, p) {
  if (!lateOn_()) fail_('Late punch rules are switched off.');
  const reason = String(p.reason || '').trim();
  if (reason.length < 3) fail_('Please write why you are late (at least 3 characters).');
  if (reason.length > 300) fail_('The reason is too long (maximum 300 characters).');
  const emp = ctx.emp, id = String(emp['Employee ID']), now = new Date(), ymd = iso_(now);
  if (!throttle_('LATEASK_' + id, 5, 3600)) fail_('Too many requests. Please wait a while.', 'LOCK');
  let row = null;
  withLock_(() => {
    const pre = attFindRow_(id, ymd);
    if (pre && pre['Punch In Time'] instanceof Date) fail_('You have already punched in today.');
    const rq = lateReqToday_(id, ymd);
    if (rq && String(rq['Status']) === 'PENDING') fail_('Your request is already with Admin. Please wait.');
    if (rq && String(rq['Status']) === 'ALLOWED') fail_('Admin has already allowed you. Go ahead and punch in.');
    if (lateInfo_(emp, now).freeLeft > 0) fail_('You still have free late punches left. Just punch in.');
    row = { 'Request ID': uid_('LTR'), 'Employee ID': id, 'Employee Name': emp['Employee Name'], 'Date': parseYmd_(ymd), 'Reason': reason,
      'Status': 'PENDING', 'Requested At': now };
    appendObj_('LTR', row);
    log_(ctx, 'LATE_PUNCH_REQUESTED', 'ATTENDANCE', row['Request ID'], '', { date: ymd }, reason, 'SUCCESS');
  });
  try {
    sendMail_(adminEmails_(), 'Late punch request - ' + emp['Employee Name'], mailHtml_('Late punch request',
      [['Employee', emp['Employee Name'] + ' (' + id + ')'], ['Date', dmy_(row['Date'])], ['Time now', attTime_(now)], ['Reason', reason]],
      'Open Attendance > Late requests to allow or reject.', true));
  } catch (e) { /* mail is optional */ }
  return { message: 'Request sent to Admin. You can punch in once they allow it.' };
}

/* ---------- admin ---------- */
function adminLateList_(ctx, p) {
  const since = iso_(addDays_(today_(), -14));
  const all = readAll_('LTR');
  const list = all.slice().reverse().filter(r => String(r['Status']) === 'PENDING' || (r['Date'] instanceof Date && iso_(r['Date']) >= since)).slice(0, 200).map(r => ({
    id: String(r['Request ID']), empId: String(r['Employee ID']), name: String(r['Employee Name']), date: iso_(r['Date']), dateD: dmy_(r['Date']),
    reason: String(r['Reason']), status: String(r['Status']), at: dt_(r['Requested At']), by: String(r['Decided By'] || ''), remarks: String(r['Admin Remarks'] || '')
  }));
  return plain_({ on: lateOn_(), list: list, pending: all.filter(r => String(r['Status']) === 'PENDING').length });
}
function adminLateDecide_(ctx, p) {
  const allow = !!p.allow, remarks = String(p.remarks || '').trim().slice(0, 300);
  if (!allow && remarks.length < 3) fail_('Please enter the reason for rejecting.');
  let msg = '';
  withLock_(() => {
    const r = readWhere_('LTR', 'Request ID', String(p.id || ''))[0];
    if (!r) fail_('Request not found.');
    if (String(r['Status']) !== 'PENDING') fail_('This request is already ' + String(r['Status']).toLowerCase() + '.');
    if (allow && iso_(r['Date']) !== iso_(today_())) fail_('This request is for ' + dmy_(r['Date']) + '. Permission can only be given for today. Use Set punch time in the day details instead.');
    updateObj_('LTR', r._row, { 'Status': allow ? 'ALLOWED' : 'REJECTED', 'Decided By': ctx.email, 'Decided At': new Date(), 'Admin Remarks': remarks });
    log_(ctx, allow ? 'LATE_PUNCH_ALLOWED' : 'LATE_PUNCH_REJECTED', 'ATTENDANCE', String(r['Request ID']), 'PENDING', allow ? 'ALLOWED' : 'REJECTED', remarks, 'SUCCESS');
    msg = allow ? r['Employee Name'] + ' can now punch in today.' : 'Request rejected.';
  });
  return { message: msg };
}

/** Owner runs ONCE from the editor: creates the LATE REQUESTS sheet and the three settings. */
function lateSetup() {
  assertOwnerRun_();
  initializeSheets_(ss_());
  seedSettings_();
  return 'Late punch ready. Open Settings > Late Punch and switch it on.';
}
