/**
 * FieldWork.gs  (NEW FILE)  -  Field Staff module, STEP 1: access only.
 * Admin marks an employee as Field Staff (EMPLOYEE MASTER > "Field Staff" = YES).
 * Hiding the button is not security, so every field function must call needFieldStaff_(ctx).
 */

function fieldStaff_(emp) { return String((emp && emp['Field Staff']) || '').toUpperCase() === 'YES'; }

function needFieldStaff_(ctx) {
  if (!fieldStaff_(ctx.emp)) fail_('Field Staff access is not enabled for your account. Please contact Admin.');
}

/** Who the trip belongs to: the logged-in person, or any Active Field Staff chosen at trip start (shared phone). */
function fldActor_(ctx, p) {
  needFieldStaff_(ctx);
  const id = String((p && p.actAs) || '').trim();
  if (!id || id === String(ctx.emp['Employee ID'])) return ctx.emp;
  const e = getEmpById_(id);
  if (!e || e['Status'] !== 'Active' || !fieldStaff_(e)) fail_('Only Active Field Staff can be selected.');
  return e;
}

const FLD_GOOD_M_ = 50;                 // metres: this accurate or better = "Accurate location"
const FLD_SELFIE_MAX_B64_ = 400000;     // selfie size limit, same as attendance (Step 3 adds its own constant for card/requirement photos)

function fldFolderId_() {
  const p = PropertiesService.getScriptProperties();
  const cur = p.getProperty('FIELD_FOLDER_ID');
  if (cur) { try { DriveApp.getFolderById(cur); return cur; } catch (e) { /* recreate */ } }
  const it = DriveApp.getFoldersByName('Kisan Field Photos');
  const f = it.hasNext() ? it.next() : DriveApp.createFolder('Kisan Field Photos');
  p.setProperty('FIELD_FOLDER_ID', f.getId());
  return f.getId();
}

/** Same checks as attSavePhoto_ (must be a real JPEG), but saves into the Field folder. */
function fldSavePhoto_(photo, emp, ymd, tag, maxB64) {
  const b64 = photo && typeof photo.data === 'string' ? photo.data : '';
  if (b64.length < 400) fail_('The photo is missing. Please take it again.');
  if (b64.length > maxB64) fail_('The photo is too large. Please take it again.');
  let bytes;
  try { bytes = Utilities.base64Decode(b64); } catch (e) { fail_('The photo could not be read. Please take it again.'); }
  const b = bytes.slice(0, 3).map(x => x & 255);
  if (bytes.length < 300 || !(b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF)) fail_('The photo must be a JPEG image. Please take it again.');
  const name = emp['Employee ID'] + '_' + ymd + '_' + tag + '_' + Utilities.getUuid().slice(0, 6) + '.jpg';
  const file = emsFolder_(['Field Visits', ymd.slice(0, 7), emsEmp_(emp)]).createFile(Utilities.newBlob(bytes, 'image/jpeg', name));
  return { id: file.getId(), url: file.getUrl() };
}

function fldOut_(r) {
  const t = r['Taken At'], num = v => (v === '' || v === null || v === undefined) ? null : Number(v);
  const acc = num(r['Accuracy']), good = true;
  return {
    id: String(r['Photo ID']), time: attTime_(t), date: iso_(t), dateText: Utilities.formatDate(t, tz_(), 'EEE, d MMM yyyy'),
    lat: num(r['Lat']), lng: num(r['Lng']), acc: acc, good: good,
    label: 'Location recorded' + (acc !== null ? ' (±' + acc + ' m)' : ''),
    hasPhoto: !!r['Photo File ID'], visitId: String(r['Visit ID'] || '')
  };
}
function fldFindKey_(empId, reqKey) {
  return readWhere_('FLP', 'Request Key', reqKey).filter(r => String(r['Employee ID']) === empId)[0] || null;
}

function fldToday_(ctx, p) {
  const emp = fldActor_(ctx, p);
  const now = new Date(), ymd = iso_(now), empId = String(emp['Employee ID']);
  const list = readWhere_('FLP', 'Employee ID', empId)
    .filter(r => String(r['Type']) === 'SELFIE' && r['Taken At'] instanceof Date && iso_(r['Taken At']) === ymd)
    .sort((a, b) => b['Taken At'] - a['Taken At']).map(fldOut_);
  return plain_({
    allowed: true, name: String(emp['Employee Name']), date: ymd,
    dateText: Utilities.formatDate(now, tz_(), 'EEE, d MMM yyyy'), serverNow: now.getTime(), list: list, visits: fldMyVisits_(empId), trip: fldTripOut_(fldTrip_(empId)),
    staff: fldStaffList_(), selfId: String(ctx.emp['Employee ID'])
  });
}

/** Saves one selfie. NO office radius check. Server time. No location = nothing is saved. */
function fldSelfie_(ctx, p) {
  const emp = fldActor_(ctx, p), empId = String(emp['Employee ID']);
  const reqKey = String(p.requestId || '').slice(0, 60);
  if (reqKey.length < 8) fail_('Invalid request. Please refresh the page and try again.');
  if (!throttle_('FLDS_' + empId, 30, 600)) fail_('Too many attempts. Please wait a few minutes.', 'LOCK');

  const lat = parseFloat(p.lat), lng = parseFloat(p.lng), acc = parseFloat(p.accuracy);
  const locOk = isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
  if (!locOk) fail_('Location not available, try again.', 'NOLOC');

  const dup0 = fldFindKey_(empId, reqKey);
  if (dup0) return plain_({ duplicate: true, message: 'This selfie was already saved.', selfie: fldOut_(dup0) });

  const ymd = iso_(new Date());
  const photo = fldSavePhoto_(p.photo, emp, ymd, 'SELFIE', FLD_SELFIE_MAX_B64_);   // before the lock, so slow Drive work does not block others
  let row = null, dupRow = null;
  try {
    withLock_(() => {
      const again = fldFindKey_(empId, reqKey);
      if (again) { dupRow = again; return; }
      const now = new Date(), rnd = x => Math.round(x * 1e6) / 1e6;
      row = {
        'Photo ID': uid_('FLP'), 'Employee ID': empId, 'Employee Name': emp['Employee Name'], 'Type': 'SELFIE', 'Visit ID': '',
        'Taken At': now, 'Lat': rnd(lat), 'Lng': rnd(lng), 'Accuracy': isFinite(acc) ? Math.round(acc) : '',
        'Location Quality': 'RECORDED', 'Photo File ID': photo.id, 'Photo URL': photo.url,
        'Request Key': reqKey, 'Created At': now
      };
      appendObj_('FLP', row);
      log_(ctx, 'FIELD_SELFIE', 'FIELD', row['Photo ID'], '', { accuracy: row['Accuracy'], quality: row['Location Quality'] }, '', 'SUCCESS');
    });
  } catch (e) {
    try { DriveApp.getFileById(photo.id).setTrashed(true); } catch (x) { /* ignore */ }
    throw e;
  }
  if (dupRow) {
    try { DriveApp.getFileById(photo.id).setTrashed(true); } catch (x) { /* ignore */ }
    return plain_({ duplicate: true, message: 'This selfie was already saved.', selfie: fldOut_(dupRow) });
  }
  const out = fldOut_(row);
  return plain_({ duplicate: false, message: 'Selfie saved at ' + out.time + '. ' + out.label + '.', selfie: out });
}

/** Own selfie as { mime, data } (Drive links are private). */
function fldPhoto_(ctx, p) {
  const empId = String(fldActor_(ctx, p)['Employee ID']);
  const r = readWhere_('FLP', 'Photo ID', String(p.id || '')).filter(x => String(x['Employee ID']) === empId)[0];
  if (!r || !r['Photo File ID']) fail_('No photo found.');
  return photoData_(r['Photo File ID'], 'The photo could not be opened.');
}
/** Owner runs ONCE from the editor: adds the "Field Staff" column to EMPLOYEE MASTER. Safe to run again. */
function fieldSetup() {
  assertOwnerRun_();
  initializeSheets_(ss_());
  log_({ email: Session.getEffectiveUser().getEmail(), role: 'OWNER' }, 'FIELD_SETUP', 'SYSTEM', '', '', '', 'Field Staff column ready', 'SUCCESS');
  seedSettings_();
  const fid = fldFolderId_();
  const msg = 'Field setup done. EMPLOYEE MASTER has the "Field Staff" column, the FIELD PHOTOS tab exists, and the photo folder is ready (' + fid + ').';
  Logger.log(msg);
  return msg;
}
/* ================= STEP 3: VISIT FORM ================= */
const FLD_DOC_MAX_B64_ = 270000;   // card / requirement photo limit (about 200 KB of image). Separate from the selfie limit.
const FLD_OPT_ = {
  ctype: ['NEW', 'EXISTING', 'PROJECT'],
  purpose: ['INTRODUCTION', 'DEMO', 'FOLLOW-UP', 'COMPLAINT', 'PAYMENT COLLECTION'],
  interest: ['HOT', 'WARM', 'COLD', 'NOT INTERESTED'],
  timeline: ['THIS WEEK', 'THIS MONTH', 'LATER'],
  nextAction: ['SEND QUOTATION', 'CALL BACK', 'REVISIT', 'NONE']
};
/** [key, label] of every field Admin can switch to Required (Step 4 builds the switch screen from this list). */
const FLD_FIELDS_ = [['customer', 'Customer / company name'], ['contact', 'Contact person name'], ['designation', 'Designation'],
  ['phone', 'Phone no.'], ['address', 'Address'], ['email', 'Email'], ['ctype', 'Type of customer'], ['purpose', 'Purpose of visit'],
  ['product', 'Product interested in'], ['discussion', 'Any discussion'], ['interest', 'Interest level'], ['timeline', 'Expected timeline'],
  ['orderSize', 'Expected order size (Rs)'], ['nextAction', 'Next action'], ['cardPhoto', 'Photo of visiting card'],
  ['reqPhoto', 'Photo for requirement'], ['amount', 'Amount collected (Rs)']];

function fldRequired_() {
  try { const o = JSON.parse(S_('FIELD_REQUIRED') || '{}'); return (o && typeof o === 'object') ? o : {}; } catch (e) { return {}; }
}
function fldStaffList_() {
  return readAll_('EMP').filter(e => e['Status'] === 'Active' && fieldStaff_(e))
    .map(e => ({ id: String(e['Employee ID']), name: String(e['Employee Name']) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
function fldFormInfo_(ctx, p) {
  return plain_({ selfId: String(fldActor_(ctx, p)['Employee ID']), staff: fldStaffList_(), required: fldRequired_(), fields: FLD_FIELDS_, options: FLD_OPT_ });
}

function fldVisitOut_(r) {
  const t = r['Visit At'], n = v => (v === '' || v === null || v === undefined) ? null : Number(v);
  return {
    id: String(r['Visit ID']), time: attTime_(t), date: iso_(t), dateShort: Utilities.formatDate(t, tz_(), 'dd/MM'),
    dateText: Utilities.formatDate(t, tz_(), 'EEE, d MMM yyyy'), by: String(r['Created By Name']), byId: String(r['Created By ID']),
    names: String(r['Employee Names'] || '').split(', ').filter(Boolean),
    customer: String(r['Customer']), contact: String(r['Contact Person']), designation: String(r['Designation']), phone: String(r['Phone']),
    address: String(r['Address']), email: String(r['Email']), ctype: String(r['Customer Type']), purpose: String(r['Purpose']),
    product: String(r['Product']), discussion: String(r['Discussion']), interest: String(r['Interest Level']),
    timeline: String(r['Expected Timeline']), orderSize: n(r['Expected Order Size']), nextAction: String(r['Next Action']),
    amount: n(r['Amount Collected']), hasCard: !!r['Card Photo ID'], hasReq: !!r['Requirement Photo ID']
  };
}
/** Visits of the last 14 days in which this employee was ticked (including his own). */
function fldMyVisits_(empId) {
  const since = iso_(addDays_(today_(), -(SN_('FIELD_HISTORY_DAYS') || 14))), ids = {};
  readWhere_('FVS', 'Employee ID', empId).forEach(r => { if (r['Visit At'] instanceof Date && iso_(r['Visit At']) >= since) ids[String(r['Visit ID'])] = 1; });
  return readAll_('FLV').filter(r => ids[String(r['Visit ID'])] && r['Visit At'] instanceof Date)
    .sort((a, b) => b['Visit At'] - a['Visit At']).slice(0, 60).map(fldVisitOut_);
}

function fldVisitSave_(ctx, p) {
  const emp = fldActor_(ctx, p), empId = String(emp['Employee ID']);
  const reqKey = String(p.requestId || '').slice(0, 60);
  if (reqKey.length < 8) fail_('Invalid request. Please refresh the page and try again.');
  if (!throttle_('FLDV_' + empId, 20, 600)) fail_('Too many attempts. Please wait a few minutes.', 'LOCK');

  const dup0 = readWhere_('FLV', 'Request Key', reqKey)[0];
  if (dup0) return plain_({ duplicate: true, message: 'This visit was already saved.', visit: fldVisitOut_(dup0) });

  // ---- clean the typed text (CAPITALS) ----
  const T = (v, max) => String(v === null || v === undefined ? '' : v).replace(/\s+/g, ' ').trim().toUpperCase().slice(0, max);
  const num = v => {
    const s = String(v === null || v === undefined ? '' : v).trim();
    if (s === '') return '';
    const x = Number(s);
    if (!isFinite(x) || x < 0 || x > 1000000000) fail_('Please enter a valid amount (zero or more).');
    return Math.round(x * 100) / 100;
  };
  const opt = (k, v) => {
    const s = T(v, 40);
    if (s && FLD_OPT_[k].indexOf(s) < 0) fail_('Invalid choice for ' + k + '.');
    return s;
  };
  const d = {
    customer: T(p.customer, 120), contact: T(p.contact, 80), designation: T(p.designation, 60),
    phone: String(p.phone || '').replace(/\D/g, ''), address: T(p.address, 300), email: String(p.email || '').trim().toLowerCase().slice(0, 100),
    ctype: opt('ctype', p.ctype), purpose: opt('purpose', p.purpose), product: T(p.product, 200),
    discussion: String(p.discussion || '').replace(/[ \t]+/g, ' ').trim().toUpperCase().slice(0, 2000),
    interest: opt('interest', p.interest), timeline: opt('timeline', p.timeline), orderSize: num(p.orderSize), nextAction: opt('nextAction', p.nextAction)
  };
  if (d.phone && d.phone.length !== 10) fail_('Phone number must be 10 digits.');
  if (d.email && !isEmail_(d.email)) fail_('Please enter a valid email address.');
  const isPay = d.purpose === 'PAYMENT COLLECTION';
  d.amount = isPay ? num(p.amount) : '';
  const hasCard = !!(p.cardPhoto && p.cardPhoto.data), hasReq = !!(p.reqPhoto && p.reqPhoto.data);

  // ---- Admin's required fields (the server decides, never the browser) ----
  const rq = fldRequired_(), missing = [];
  FLD_FIELDS_.forEach(f => {
    const k = f[0];
    if (!rq[k]) return;
    if (k === 'amount' && !isPay) return;
    const has = k === 'cardPhoto' ? hasCard : k === 'reqPhoto' ? hasReq : d[k] !== '';
    if (!has) missing.push(f[1]);
  });
  if (missing.length) fail_('Please fill: ' + missing.join(', ') + '.');

  // ---- employees on this visit: he himself + ticked Field Staff ----
  const staff = fldStaffList_(), byId = {};
  staff.forEach(s => { byId[s.id] = s; });
  const ids = [empId];
  (Array.isArray(p.staff) ? p.staff : []).forEach(x => { x = String(x); if (ids.indexOf(x) < 0) ids.push(x); });
  if (ids.length > 15) fail_('Too many employees ticked.');
  ids.forEach(x => { if (!byId[x]) fail_('Only Active Field Staff can be ticked on a visit.'); });
  const names = ids.map(x => byId[x].name);

  // ---- the selfie this visit belongs to ----
  const findSelfie = () => readWhere_('FLP', 'Photo ID', String(p.selfieId || '')).filter(r => String(r['Employee ID']) === empId && String(r['Type']) === 'SELFIE')[0];
  const s0 = findSelfie();
  if (!s0) fail_('Please take a selfie first.');
  if (s0['Visit ID']) fail_('A visit form was already saved for this selfie. Take a new selfie for a new visit.');

  // ---- photos first (slow Drive work stays outside the lock) ----
  const ymd = iso_(new Date()), saved = [];
  const trash = () => saved.forEach(f => { try { DriveApp.getFileById(f.id).setTrashed(true); } catch (x) { /* ignore */ } });
  let card = null, req = null, res = null, dupRow = null;
  try {
    if (hasCard) { card = fldSavePhoto_(p.cardPhoto, emp, ymd, 'CARD', FLD_DOC_MAX_B64_); saved.push(card); }
    if (hasReq) { req = fldSavePhoto_(p.reqPhoto, emp, ymd, 'REQ', FLD_DOC_MAX_B64_); saved.push(req); }
    withLock_(() => {
      const again = readWhere_('FLV', 'Request Key', reqKey)[0];
      if (again) { dupRow = again; return; }
      const s1 = findSelfie();
      if (!s1) fail_('Please take a selfie first.');
      if (s1['Visit ID']) fail_('A visit form was already saved for this selfie. Take a new selfie for a new visit.');
      const now = new Date(), vid = uid_('FV'), cardId = card ? uid_('FLP') : '', reqId = req ? uid_('FLP') : '';
      const row = {
        'Visit ID': vid, 'Visit At': now, 'Created By ID': empId, 'Created By Name': emp['Employee Name'], 'Employee IDs': ids.join(','),
        'Employee Names': names.join(', '), 'Customer': d.customer, 'Contact Person': d.contact, 'Designation': d.designation, 'Phone': d.phone,
        'Address': d.address, 'Email': d.email, 'Customer Type': d.ctype, 'Purpose': d.purpose, 'Product': d.product, 'Discussion': d.discussion,
        'Interest Level': d.interest, 'Expected Timeline': d.timeline, 'Expected Order Size': d.orderSize, 'Next Action': d.nextAction,
        'Amount Collected': d.amount, 'Selfie Photo ID': s1['Photo ID'], 'Card Photo ID': cardId, 'Requirement Photo ID': reqId,
        'Request Key': reqKey, 'Created At': now
      };
      appendObj_('FLV', row);
      appendMany_('FVS', ids.map((x, i) => ({ 'Visit ID': vid, 'Employee ID': x, 'Employee Name': names[i], 'Visit At': now, 'Created At': now })));
      const ph = [];
      const mk = (id, type, f, key) => ({ 'Photo ID': id, 'Employee ID': empId, 'Employee Name': emp['Employee Name'], 'Type': type, 'Visit ID': vid,
        'Taken At': now, 'Lat': '', 'Lng': '', 'Accuracy': '', 'Location Quality': '', 'Photo File ID': f.id, 'Photo URL': f.url, 'Request Key': key, 'Created At': now });
      if (card) ph.push(mk(cardId, 'CARD', card, reqKey + '-C'));
      if (req) ph.push(mk(reqId, 'REQUIREMENT', req, reqKey + '-R'));
      appendMany_('FLP', ph);
      updateObj_('FLP', s1._row, { 'Visit ID': vid });
      log_(ctx, 'FIELD_VISIT_SAVED', 'FIELD', vid, '', { customer: d.customer, purpose: d.purpose, employees: ids, amount: d.amount }, '', 'SUCCESS');
      res = row;
    });
  } catch (e) { trash(); throw e; }
  if (dupRow) { trash(); return plain_({ duplicate: true, message: 'This visit was already saved.', visit: fldVisitOut_(dupRow) }); }
  try { fldPushSales_(res, card ? card.url : '', req ? req.url : ''); }
  catch (e) { log_(ctx, 'FIELD_SALES_PUSH_FAILED', 'FIELD', res['Visit ID'], '', '', String(e), 'ERROR'); }   // never blocks saving the visit
  return plain_({ duplicate: false, message: 'Visit saved' + (d.customer ? ' for ' + d.customer : '') + '.', visit: fldVisitOut_(res),
    purpose: d.purpose, nextAction: d.nextAction });
}
/* ================= ODOMETER + TRIP ================= */
const FLD_ODO_MAX_KM_ = 10000000;

function fldOdoOut_(r) {
  return { id: String(r['Photo ID']), kind: String(r['Type']) === 'ODO_END' ? 'END' : 'START', time: attTime_(r['Taken At']),
    km: Number(r['Odometer']) || 0, hasPhoto: !!r['Photo File ID'] };
}
/** Today's trip: the latest odometer start, the end reading that closed it (if any), and the visit forms in between. */
function fldTrip_(empId) {
  const ymd = iso_(new Date());
  const rows = readWhere_('FLP', 'Employee ID', empId)
    .filter(r => r['Taken At'] instanceof Date && iso_(r['Taken At']) === ymd)
    .sort((a, b) => a['Taken At'] - b['Taken At']);
  let start = null, end = null;
  rows.forEach(r => {
    const t = String(r['Type']);
    if (t === 'ODO_START') { start = r; end = null; }
    else if (t === 'ODO_END' && start && !end) end = r;
  });
  const sel = rows.filter(r => String(r['Type']) === 'SELFIE');
  return { start: start, end: end, saved: sel.filter(r => r['Visit ID']).length, pending: sel.filter(r => !r['Visit ID']).length };
}
function fldTripOut_(t) {
  const s = t.start ? fldOdoOut_(t.start) : null, e = t.end ? fldOdoOut_(t.end) : null;
  return { state: !t.start ? 'none' : (t.end ? 'closed' : 'open'), start: s, end: e,
    formsSaved: t.saved, formsPending: t.pending, distance: (s && e) ? r2_(e.km - s.km) : null };
}

/** Odometer photo + reading. p = { type:'START'|'END', km, photo:{data}, requestId, lat, lng, accuracy (location optional) } */
function fldOdo_(ctx, p) {
  const emp = fldActor_(ctx, p), empId = String(emp['Employee ID']);
  const type = String(p.type || '').toUpperCase();
  if (type !== 'START' && type !== 'END') fail_('Invalid request.');
  const reqKey = String(p.requestId || '').slice(0, 60);
  if (reqKey.length < 8) fail_('Invalid request. Please refresh the page and try again.');
  if (!throttle_('FLDO_' + empId, 20, 600)) fail_('Too many attempts. Please wait a few minutes.', 'LOCK');
  const kmRaw = String(p.km === null || p.km === undefined ? '' : p.km).trim();
  const km = kmRaw === '' ? NaN : Math.round(Number(kmRaw) * 10) / 10;
  if (!isFinite(km) || km < 0 || km > FLD_ODO_MAX_KM_) fail_('Please enter a valid odometer reading (km).');

  const dup0 = fldFindKey_(empId, reqKey);
  if (dup0) return plain_({ duplicate: true, message: 'This reading was already saved.', trip: fldTripOut_(fldTrip_(empId)) });

  const check = () => {
    const t = fldTrip_(empId);
    if (type === 'START') {
      if (t.start && !t.end) fail_('Your trip has already started. Continue with the selfie and visit form.');
    } else {
      if (t.end) fail_('Your end reading is already saved for today.');
      if (t.start && km < Number(t.start['Odometer'])) fail_('The end reading cannot be less than the start reading (' + t.start['Odometer'] + ' km).');
    }
  };
  check();

  const ymd = iso_(new Date());
  const photo = fldSavePhoto_(p.photo, emp, ymd, type === 'START' ? 'ODOS' : 'ODOE', FLD_DOC_MAX_B64_);   // before the lock
  let row = null, dupRow = null;
  try {
    withLock_(() => {
      const again = fldFindKey_(empId, reqKey);
      if (again) { dupRow = again; return; }
      check();
      const now = new Date(), lat = parseFloat(p.lat), lng = parseFloat(p.lng), acc = parseFloat(p.accuracy), rnd = x => Math.round(x * 1e6) / 1e6;
      const locOk = isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
      row = {
        'Photo ID': uid_('FLP'), 'Employee ID': empId, 'Employee Name': emp['Employee Name'], 'Type': type === 'START' ? 'ODO_START' : 'ODO_END',
        'Visit ID': '', 'Taken At': now, 'Lat': locOk ? rnd(lat) : '', 'Lng': locOk ? rnd(lng) : '',
        'Accuracy': (locOk && isFinite(acc)) ? Math.round(acc) : '',
        'Location Quality': locOk ? 'RECORDED' : '',
        'Photo File ID': photo.id, 'Photo URL': photo.url, 'Request Key': reqKey, 'Created At': now, 'Odometer': km
      };
      appendObj_('FLP', row);
      log_(ctx, 'FIELD_ODOMETER_' + type, 'FIELD', row['Photo ID'], '', { km: km }, '', 'SUCCESS');
    });
  } catch (e) {
    try { DriveApp.getFileById(photo.id).setTrashed(true); } catch (x) { /* ignore */ }
    throw e;
  }
  if (dupRow) {
    try { DriveApp.getFileById(photo.id).setTrashed(true); } catch (x) { /* ignore */ }
    return plain_({ duplicate: true, message: 'This reading was already saved.', trip: fldTripOut_(fldTrip_(empId)) });
  }
  const tr = fldTripOut_(fldTrip_(empId)), t = attTime_(row['Taken At']);
  return plain_({ duplicate: false, trip: tr, message: type === 'START'
    ? 'Odometer start saved at ' + t + ' (' + km + ' km). Take the selfie when you reach the visit site.'
    : 'Odometer end saved (' + km + ' km). Trip distance: ' + tr.distance + ' km.' });
}
/* ================= PUSH VISITS TO SALES TRACKER ================= */
const FLD_SALES_HEAD_ = ['Date & Time', 'Customer', 'Contact Person', 'Designation', 'Phone', 'Email', 'Address', 'Customer Type',
  'Purpose', 'Product', 'Discussion', 'Interest', 'Timeline', 'Expected Order (Rs)', 'Next Action', 'Amount Collected (Rs)',
  'Visited By', 'Card Photo', 'Requirement Photo', 'Visit ID'];

function fldSalesSheet_() {
  const id = String(S_('SALES_TRACKER_ID') || '').trim();
  if (!id) return null;
  const ss = SpreadsheetApp.openById(id);
  let sh = ss.getSheetByName('Field Visit');
  if (!sh) sh = ss.insertSheet('Field Visit');
  if (!sh.getRange(1, 1).getValue()) {
    sh.getRange(1, 1, 1, FLD_SALES_HEAD_.length).setValues([FLD_SALES_HEAD_])
      .setBackground('#1a4e8a').setFontColor('#ffffff').setFontWeight('bold').setVerticalAlignment('middle').setWrap(true);
    sh.setRowHeight(1, 36); sh.setFrozenRows(1);
    sh.getRange(2, 1, 2000, 1).setNumberFormat('dd-mmm-yyyy hh:mm');
    sh.getRange(2, 5, 2000, 1).setNumberFormat('@');
    sh.setColumnWidths(1, FLD_SALES_HEAD_.length, 140);
    sh.setColumnWidth(11, 320);
  }
  return sh;
}

/** Adds one visit as a new row at the bottom. A visit already there (same Visit ID) is skipped. */
function fldPushSales_(r, cardUrl, reqUrl) {
  const sh = fldSalesSheet_();
  if (!sh) return false;
  const vid = String(r['Visit ID']), last = sh.getLastRow();
  if (last > 1 && sh.getRange(2, 20, last - 1, 1).getValues().some(x => String(x[0]) === vid)) return false;
  const row = last + 1;
  sh.getRange(row, 1, 1, 20).setValues([[
    r['Visit At'], r['Customer'], r['Contact Person'], r['Designation'], String(r['Phone'] || ''), r['Email'], r['Address'], r['Customer Type'],
    r['Purpose'], r['Product'], r['Discussion'], r['Interest Level'], r['Expected Timeline'], r['Expected Order Size'], r['Next Action'],
    r['Amount Collected'], r['Employee Names'], '', '', vid]]);
  const link = (c, u) => { if (u) sh.getRange(row, c).setRichTextValue(SpreadsheetApp.newRichTextValue().setText('View').setLinkUrl(u).build()); };
  link(18, cardUrl); link(19, reqUrl);
  return true;
}

/** Owner: run ONCE from the editor to copy the visits already saved. Safe to run again (no duplicates). */
function fldSalesBackfill() {
  assertOwnerRun_();
  let n = 0;
  readAll_('FLV').sort((a, b) => a['Visit At'] - b['Visit At']).forEach(r => {
    const url = id => { const p = id ? readWhere_('FLP', 'Photo ID', String(id))[0] : null; return p ? String(p['Photo URL'] || '') : ''; };
    if (fldPushSales_(r, url(r['Card Photo ID']), url(r['Requirement Photo ID']))) n++;
  });
  Logger.log(n + ' visit(s) copied to Sales Tracker.');
  return n;
}
const FLD_VISIT_TAB_ = 'FIELD VISITS';   // must match the tab name in EMS exactly

/** Fires instantly when someone edits a cell. Only reacts to the FIELD VISITS tab. */
function fldOnEditInstant_(e) {
  try {
    if (e && e.range && e.range.getSheet().getName() !== FLD_VISIT_TAB_) return;
    fldSalesSyncTimer();
  } catch (err) { Logger.log('Instant sync (edit) failed: ' + err); }
}

/** Fires instantly when a row is deleted or inserted, or when the sheet structure changes. */
function fldOnChangeInstant_(e) {
  try {
    const t = e && e.changeType;
    if (t && ['REMOVE_ROW', 'INSERT_ROW', 'EDIT', 'OTHER'].indexOf(t) < 0) return;
    fldSalesSyncTimer();
  } catch (err) { Logger.log('Instant sync (change) failed: ' + err); }
}

/** Owner: run ONCE from the editor. Installs the instant triggers. Safe to run again. */
function fldSalesInstallInstant() {
  assertOwnerRun_();
  const mine = ['fldOnEditInstant_', 'fldOnChangeInstant_'];
  ScriptApp.getProjectTriggers()
    .filter(t => mine.indexOf(t.getHandlerFunction()) >= 0)
    .forEach(t => ScriptApp.deleteTrigger(t));
  const ss = ss_();
  ScriptApp.newTrigger('fldOnEditInstant_').forSpreadsheet(ss).onEdit().create();
  ScriptApp.newTrigger('fldOnChangeInstant_').forSpreadsheet(ss).onChange().create();
  fldSalesSyncTimer();
  return 'Instant sync installed.';
}
/** Rewrites the Sales Tracker "Field Visit" sheet to match EMS FIELD VISITS exactly (add, edit, delete). */
function fldSalesRebuild_() {
  const sh = fldSalesSheet_();
  if (!sh) return 0;

  const photoUrl = {};
  readAll_('FLP').forEach(p => { photoUrl[String(p['Photo ID'])] = String(p['Photo URL'] || ''); });

  const visits = readAll_('FLV')
    .filter(r => r['Visit At'] instanceof Date)
    .sort((a, b) => a['Visit At'] - b['Visit At']);

  const cols = FLD_SALES_HEAD_.length;
  const last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, cols).clearContent();
  if (!visits.length) return 0;

  const n = visits.length;
  sh.getRange(2, 1, n, 1).setNumberFormat('dd-mmm-yyyy hh:mm');
  sh.getRange(2, 5, n, 1).setNumberFormat('@');

  const vals = visits.map(r => [
    r['Visit At'], r['Customer'], r['Contact Person'], r['Designation'], String(r['Phone'] || ''), r['Email'], r['Address'],
    r['Customer Type'], r['Purpose'], r['Product'], r['Discussion'], r['Interest Level'], r['Expected Timeline'],
    r['Expected Order Size'], r['Next Action'], r['Amount Collected'], r['Employee Names'], '', '', String(r['Visit ID'])
  ]);
  sh.getRange(2, 1, n, cols).setValues(vals);

  const linkCell = u => u
    ? SpreadsheetApp.newRichTextValue().setText('View').setLinkUrl(u).build()
    : SpreadsheetApp.newRichTextValue().setText('').build();
  sh.getRange(2, 18, n, 1).setRichTextValues(visits.map(r => [linkCell(photoUrl[String(r['Card Photo ID'])])]));
  sh.getRange(2, 19, n, 1).setRichTextValues(visits.map(r => [linkCell(photoUrl[String(r['Requirement Photo ID'])])]));
  return n;
}

/** Runs automatically (trigger). Safe if two runs overlap. */
function fldSalesSyncTimer() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const n = fldSalesRebuild_();
    Logger.log('Sales Tracker synced: ' + n + ' visit(s).');
  } finally {
    lock.releaseLock();
  }
}

/** Owner: run ONCE from the editor. Creates the 5-minute safety-net trigger. Safe to run again. */
function fldSalesInstallTrigger() {
  assertOwnerRun_();
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'fldSalesSyncTimer')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('fldSalesSyncTimer').timeBased().everyMinutes(5).create();
  fldSalesSyncTimer();
  return 'Automatic sync installed (every 5 minutes).';
}
