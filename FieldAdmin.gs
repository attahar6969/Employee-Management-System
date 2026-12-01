/** FieldAdmin.gs - Admin side of Field Staff: visits, trips, required fields. */

function fldGoodM_() { return SN_('FIELD_GOOD_ACCURACY_M') || 50; }

function fldAdminRange_(p) {
  const todayIso = iso_(today_());
  let to = parseYmd_(p.to) ? String(p.to) : todayIso;
  let from = parseYmd_(p.from) ? String(p.from) : iso_(addDays_(today_(), -7));
  if (to > todayIso) to = todayIso;
  if (from > to) from = to;
  if ((parseYmd_(to) - parseYmd_(from)) / 86400000 > 366) fail_('Please choose a period of at most one year.');
  return { from: from, to: to };
}

/* ---------- Visits list ---------- */
function adminFldVisits_(ctx, p) {
  const r = fldAdminRange_(p), q = String(p.q || '').toLowerCase(), emp = String(p.empId || '');
  const rows = readAll_('FLV').filter(v => {
    if (!(v['Visit At'] instanceof Date)) return false;
    const d = iso_(v['Visit At']);
    if (d < r.from || d > r.to) return false;
    if (emp && String(v['Employee IDs']).split(',').indexOf(emp) < 0) return false;
    if (p.purpose && String(v['Purpose']) !== String(p.purpose)) return false;
    if (p.interest && String(v['Interest Level']) !== String(p.interest)) return false;
    if (q && (v['Customer'] + ' ' + v['Contact Person'] + ' ' + v['Phone'] + ' ' + v['Product'] + ' ' + v['Employee Names']).toLowerCase().indexOf(q) < 0) return false;
    return true;
  }).sort((a, b) => b['Visit At'] - a['Visit At']);
  const list = rows.slice(0, 500).map(fldVisitOut_);
  let amount = 0, hot = 0, order = 0;
  rows.forEach(v => { amount += Number(v['Amount Collected']) || 0; order += Number(v['Expected Order Size']) || 0; if (v['Interest Level'] === 'HOT') hot++; });
  return plain_({ from: r.from, to: r.to, list: list, more: rows.length > 500, options: FLD_OPT_, staff: fldStaffList_(),
    totals: { count: rows.length, amount: r2_(amount), hot: hot, order: r2_(order) } });
}

/* ---------- One visit ---------- */
function adminFldVisit_(ctx, p) {
  const v = readWhere_('FLV', 'Visit ID', String(p.id || ''))[0];
  if (!v) fail_('Visit not found.');
  const photo = id => { const r = id ? readWhere_('FLP', 'Photo ID', String(id))[0] : null; return r && r['Photo File ID'] ? String(r['Photo ID']) : ''; };
  const s = readWhere_('FLP', 'Photo ID', String(v['Selfie Photo ID']))[0];
  log_(ctx, 'FIELD_VISIT_VIEWED', 'FIELD', String(v['Visit ID']), '', '', '', 'SUCCESS');
  return plain_({ visit: fldVisitOut_(v), selfie: s ? fldOut_(s) : null, cardId: photo(v['Card Photo ID']), reqId: photo(v['Requirement Photo ID']) });
}

/* ---------- Photo (selfie / card / requirement / odometer) ---------- */
function adminFldPhoto_(ctx, p) {
  const r = readWhere_('FLP', 'Photo ID', String(p.id || ''))[0];
  if (!r || !r['Photo File ID']) fail_('No photo found.');
  const ph = photoData_(r['Photo File ID'], 'The photo could not be opened from Drive.');
  log_(ctx, 'FIELD_PHOTO_VIEWED', 'FIELD', String(r['Photo ID']), '', { type: r['Type'] }, '', 'SUCCESS');
  return ph;
}

/* ---------- Trips (odometer) per employee per day ---------- */
function adminFldTrips_(ctx, p) {
  const r = fldAdminRange_(p), emp = String(p.empId || '');
  const byKey = {};
  readAll_('FLP').forEach(x => {
    if (!(x['Taken At'] instanceof Date)) return;
    const d = iso_(x['Taken At']), id = String(x['Employee ID']);
    if (d < r.from || d > r.to || (emp && id !== emp)) return;
    const k = id + '|' + d, o = byKey[k] || (byKey[k] = { empId: id, name: String(x['Employee Name']), date: d, rows: [], saved: 0, pending: 0 });
    const t = String(x['Type']);
    if (t === 'ODO_START' || t === 'ODO_END') o.rows.push(x);
    else if (t === 'SELFIE') { if (x['Visit ID']) o.saved++; else o.pending++; }
  });
  const out = [];
  Object.keys(byKey).forEach(k => {
    const o = byKey[k], rows = o.rows.sort((a, b) => a['Taken At'] - b['Taken At']);
    let start = null;
    const trips = [];
    rows.forEach(x => {
      if (String(x['Type']) === 'ODO_START') { if (start) trips.push([start, null]); start = x; }
      else if (start) { trips.push([start, x]); start = null; }
    });
    if (start) trips.push([start, null]);
    if (!trips.length) trips.push([null, null]);
    trips.forEach(t => {
      const s = t[0] ? fldOdoOut_(t[0]) : null, e = t[1] ? fldOdoOut_(t[1]) : null;
      out.push({ empId: o.empId, name: o.name, date: o.date, start: s, end: e, distance: (s && e) ? r2_(e.km - s.km) : null,
        saved: o.saved, pending: o.pending, state: !s ? 'No odometer' : (e ? 'Closed' : 'Open') });
    });
  });
  out.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name));
  let km = 0; out.forEach(x => { km += x.distance || 0; });
  const sum = {};
  out.forEach(x => {
    const s = sum[x.empId] || (sum[x.empId] = { empId: x.empId, name: x.name, trips: 0, km: 0 });
    if (x.distance != null) { s.trips++; s.km += x.distance; }
  });
  const summary = Object.keys(sum).map(k => ({ empId: sum[k].empId, name: sum[k].name, trips: sum[k].trips, km: r2_(sum[k].km) }))
    .sort((a, b) => b.km - a.km);
  return plain_({ from: r.from, to: r.to, list: out.slice(0, 500), staff: fldStaffList_(), totalKm: r2_(km), summary: summary });
}

/* ---------- Required fields ---------- */
function adminFldReqGet_(ctx) {
  return plain_({ fields: FLD_FIELDS_, required: fldRequired_() });
}
function adminFldReqSave_(ctx, p) {
  const keys = Array.isArray(p.required) ? p.required.map(String) : [];
  const valid = FLD_FIELDS_.map(f => f[0]), obj = {};
  keys.forEach(k => { if (valid.indexOf(k) > -1) obj[k] = true; });
  withLock_(() => {
    const old = S_('FIELD_REQUIRED');
    setSettingRaw_(ctx, 'FIELD_REQUIRED', JSON.stringify(obj));
    log_(ctx, 'FIELD_REQUIRED_CHANGED', 'FIELD', '', old, JSON.stringify(obj), '', 'SUCCESS');
  });
  return { message: Object.keys(obj).length + ' field(s) are now required in the visit form.' };
}
