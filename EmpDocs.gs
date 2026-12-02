/**
 * EmpDocs.gs  (NEW FILE)  -  Aadhaar / PAN / Bank passbook files for each employee.
 * Files go to Drive (private), details go to a new sheet "EMPLOYEE DOCUMENTS".
 * Allowed: PDF, JPG, PNG, up to 5 MB. Owner AND Admin can upload and view. Only the Owner can delete.
 * Every upload / view / delete is written to the System Log.
 */
const EDOC_TYPES_ = { PHOTO: 'Passport size photo', AADHAAR: 'Aadhaar card', PAN: 'PAN card', PASSBOOK: 'Bank passbook' };
const EDOC_MAX_B64_ = 7000000;   // about 5 MB of file

/** Owner runs ONCE from the editor, after adding the small changes to Code.gs. */
function empDocsSetup() {
  assertOwnerRun_();
  initializeSheets_(ss_());
  Logger.log('Employee documents sheet is ready.');
  return 'OK';
}

function edocOut_(r) {
  return { id: String(r['Doc ID']), type: String(r['Doc Type']), label: EDOC_TYPES_[String(r['Doc Type'])] || String(r['Doc Type']),
    name: String(r['File Name']), mime: String(r['Mime']), kb: Number(r['Size KB']) || 0, at: dt_(r['Uploaded At']), by: String(r['Uploaded By']) };
}

function adminEmpDocList_(ctx, p) {
  const emp = getEmpById_(p.empId);
  if (!emp) fail_('Employee not found.');
  const list = readWhere_('EDC', 'Employee ID', String(emp['Employee ID']))
    .sort((a, b) => b['Uploaded At'] - a['Uploaded At']).map(edocOut_);
  return plain_({ name: String(emp['Employee Name']), owner: ctx.adminRole === 'OWNER', types: EDOC_TYPES_, list: list });
}

/** p = { empId, type, file:{ name, data(base64) }, requestId } */
function adminEmpDocUpload_(ctx, p) {
  const emp = getEmpById_(p.empId);
  if (!emp) fail_('Employee not found.');
  const type = String(p.type || '').toUpperCase();
  if (!EDOC_TYPES_[type]) fail_('Please choose a valid document type.');
  if (!throttle_('EDOC_' + ctx.id, 20, 600)) fail_('Too many uploads. Please wait a few minutes.', 'LOCK');
  const reqKey = String(p.requestId || '').slice(0, 60);
  if (reqKey.length < 8) fail_('Invalid request. Please try again.');
  const dup = readWhere_('EDC', 'Request Key', reqKey)[0];
  if (dup) return plain_({ message: 'This file was already uploaded.' });

  const b64 = (p.file && typeof p.file.data === 'string') ? p.file.data : '';
  if (b64.length < 200) fail_('The file is missing. Please choose it again.');
  if (b64.length > EDOC_MAX_B64_) fail_('The file is larger than 5 MB.');
  let bytes;
  try { bytes = Utilities.base64Decode(b64); } catch (e) { fail_('The file could not be read. Please try again.'); }
  const b = bytes.slice(0, 4).map(x => x & 255);
  const isPdf = b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;
  const isPng = b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47;
  const isJpg = b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF;
  if (!(isPdf || isPng || isJpg)) fail_('Only PDF, JPG or PNG files are allowed.');
  const mime = isPdf ? 'application/pdf' : isPng ? 'image/png' : 'image/jpeg';
  const ext = isPdf ? 'pdf' : isPng ? 'png' : 'jpg';
  if (type === 'PHOTO' && isPdf) fail_('Passport photo must be a JPG or PNG image.');

  const stamp = Utilities.formatDate(new Date(), tz_(), 'yyyyMMdd-HHmmss');
  const name = emp['Employee ID'] + '_' + type + '_' + stamp + '.' + ext;
  const file = emsFolder_(['Employee Documents', emsEmp_(emp)]).createFile(Utilities.newBlob(bytes, mime, name));
  try { file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE); } catch (e) { /* stays private by default */ }
  const id = uid_('EDC');
  try {
    withLock_(() => {
      appendObj_('EDC', { 'Doc ID': id, 'Employee ID': emp['Employee ID'], 'Employee Name': emp['Employee Name'], 'Doc Type': type,
        'File Name': name, 'File ID': file.getId(), 'File URL': file.getUrl(), 'Mime': mime, 'Size KB': Math.round(bytes.length / 1024),
        'Uploaded By': ctx.email, 'Uploaded At': new Date(), 'Request Key': reqKey });
      log_(ctx, 'EMP_DOC_UPLOADED', 'EMPLOYEE', String(emp['Employee ID']), '', { type: type, file: name }, '', 'SUCCESS');
    });
  } catch (e) {
    try { file.setTrashed(true); } catch (x) { /* ignore */ }
    throw e;
  }
  return plain_({ message: EDOC_TYPES_[type] + ' uploaded for ' + emp['Employee Name'] + '.' });
}

/** Returns the file as base64 (Drive links are private). Logged. */
function adminEmpDocGet_(ctx, p) {
  const r = readWhere_('EDC', 'Doc ID', String(p.id || ''))[0];
  if (!r) fail_('Document not found.');
  let f;
  try { f = DriveApp.getFileById(String(r['File ID'])); } catch (e) { fail_('The file could not be opened from Drive.'); }
  const blob = f.getBlob();
  log_(ctx, 'EMP_DOC_VIEWED', 'EMPLOYEE', String(r['Employee ID']), '', { type: r['Doc Type'], file: r['File Name'] }, '', 'SUCCESS');
  return { name: String(r['File Name']), mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

/** Owner only. Trashes the Drive file and removes the row. */
function adminEmpDocDelete_(ctx, p) {
  needOwner_(ctx);
  let msg = '';
  withLock_(() => {
    const r = readWhere_('EDC', 'Doc ID', String(p.id || ''))[0];
    if (!r) fail_('Document not found. It may already be deleted.');
    try { DriveApp.getFileById(String(r['File ID'])).setTrashed(true); } catch (e) { /* already gone */ }
    sh_('EDC').deleteRow(r._row);
    log_(ctx, 'EMP_DOC_DELETED', 'EMPLOYEE', String(r['Employee ID']), { type: r['Doc Type'], file: r['File Name'] }, '', '', 'SUCCESS');
    msg = 'Document deleted.';
  });
  return { message: msg };
}

/** Used when an employee is permanently removed. Caller holds the lock. Never throws. */
function purgeEmpDocs_(empId) {
  try {
    let n = 0;
    readWhere_('EDC', 'Employee ID', String(empId)).forEach(r => {
      try { DriveApp.getFileById(String(r['File ID'])).setTrashed(true); n++; } catch (e) { /* already gone */ }
    });
    purgeRows_('EDC', 'Employee ID', String(empId));
    return n;
  } catch (e) { return 0; }
}
/* ===== AVATARS: passport photo thumbnails for the whole app ===== */
function avatarFetch_(fileId, c) {
  let blob = null;
  try {
    const f = DriveApp.getFileById(fileId);
    try { blob = f.getThumbnail(); } catch (e) { blob = null; }
    if (!blob) blob = f.getBlob();
  } catch (e) { return ''; }
  const uri = 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
  if (uri.length > 200000) return '';
  if (uri.length < 95000) { try { c.put('AVT_' + fileId, uri, 21600); } catch (e) { /* ignore */ } }
  return uri;
}

/** Latest PHOTO of each employee (or of one employee) as { list: [{ id, name, uri }] }. */
function avatarBuild_(onlyId) {
  const t0 = Date.now(), latest = {};
  readAll_('EDC').forEach(r => {
    if (String(r['Doc Type']) !== 'PHOTO') return;
    const id = String(r['Employee ID']);
    if (onlyId && id !== onlyId) return;
    const t = r['Uploaded At'] instanceof Date ? r['Uploaded At'].getTime() : 0;
    if (!latest[id] || t >= latest[id].t) latest[id] = { t: t, r: r };
  });
  const emps = {};
  readAll_('EMP').forEach(e => { emps[String(e['Employee ID'])] = e; });
  const ids = Object.keys(latest).filter(id => emps[id] && String(emps[id]['Status']) !== 'Deleted');
  const c = CacheService.getScriptCache();
  const keys = ids.map(id => 'AVT_' + String(latest[id].r['File ID']));
  let got = {};
  try { got = c.getAll(keys); } catch (e) { got = {}; }
  const list = [];
  ids.forEach((id, i) => {
    let uri = got[keys[i]] || '';
    if (!uri && Date.now() - t0 < 25000) uri = avatarFetch_(String(latest[id].r['File ID']), c);
    if (uri) list.push({ id: id, name: String(emps[id]['Employee Name']), uri: uri });
  });
  return { list: list };
}
function adminAvatars_(ctx, p) { return avatarBuild_(''); }
function empMyAvatar_(ctx, p) { return avatarBuild_(String(ctx.emp['Employee ID'])); }
