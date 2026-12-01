/** PhotoCleanup.gs (NEW FILE) - photos and medical certificates older than 3 months are moved to the Drive trash automatically. */
const PHOTO_KEEP_MONTHS_ = 3;

function photoCutoffIso_() {
  const t = today_();
  const m = SN_('PHOTO_KEEP_MONTHS') || PHOTO_KEEP_MONTHS_;
  return iso_(new Date(t.getFullYear(), t.getMonth() - m, t.getDate()));
}

function photoCleanupRun_(dry) {
  const cutoff = photoCutoffIso_(), t0 = Date.now(), ids = {};
  let nAtt = 0, nFld = 0, nMed = 0;
  const add = id => { id = String(id); if (!ids[id]) ids[id] = 1; };

  readAll_('ATT').forEach(r => {
    if (!(r['Date'] instanceof Date) || iso_(r['Date']) >= cutoff) return;
    if (r['In Photo File ID']) { add(r['In Photo File ID']); nAtt++; }
    if (r['Out Photo File ID']) { add(r['Out Photo File ID']); nAtt++; }
  });
  readAll_('FLP').forEach(r => {
    if (!(r['Taken At'] instanceof Date) || iso_(r['Taken At']) >= cutoff) return;
    if (r['Photo File ID']) { add(r['Photo File ID']); nFld++; }
  });
  // medical certificates: by leave start date, and never while the application is still PENDING
  readAll_('APP').forEach(r => {
    if (!r['Medical Document ID'] || String(r['Status']) === 'PENDING') return;
    if (!(r['From Date'] instanceof Date) || iso_(r['From Date']) >= cutoff) return;
    add(r['Medical Document ID']); nMed++;
  });

  const list = Object.keys(ids), done = {};
  let trashed = 0, gone = 0, left = 0;
  if (!dry) {
    for (let i = 0; i < list.length; i++) {
      if (Date.now() - t0 > 270000) { left = list.length - i; break; }   // stay inside the 6 minute limit
      try { DriveApp.getFileById(list[i]).setTrashed(true); trashed++; done[list[i]] = 1; }
      catch (e) { gone++; done[list[i]] = 1; }                           // file already deleted from Drive
    }
    withLock_(() => {
      const clear = (key, pairs, skip) => {
        const upd = [];
        readAll_(key).forEach(r => {
          if (skip && skip(r)) return;
          const ch = {};
          pairs.forEach(p => { if (r[p[0]] && done[String(r[p[0]])]) { ch[p[0]] = ''; ch[p[1]] = ''; } });
          if (Object.keys(ch).length) upd.push({ row: r._row, changes: ch });
        });
        updateMany_(key, upd);
      };
      clear('ATT', [['In Photo File ID', 'In Photo URL'], ['Out Photo File ID', 'Out Photo URL']]);
      clear('FLP', [['Photo File ID', 'Photo URL']]);
      clear('APP', [['Medical Document ID', 'Medical Document URL']], r => String(r['Status']) === 'PENDING');
    });
    log_({ role: 'SYSTEM' }, 'OLD_PHOTOS_CLEANED', 'SYSTEM', '', '', { trashed: trashed, alreadyGone: gone, left: left }, 'Photos and medical certificates older than ' + cutoff + ' moved to trash', 'SUCCESS');
  }
  const msg = (dry ? 'PREVIEW (nothing deleted). ' : 'CLEANUP. ') + 'Cutoff date: ' + cutoff +
    '. Older than this: attendance selfies ' + nAtt + ', field photos ' + nFld + ', medical certificates ' + nMed +
    (dry ? '' : '. Trashed: ' + trashed + ', already gone: ' + gone + (left ? ', NOT YET PROCESSED: ' + left + ' (runs again tomorrow)' : ''));
  Logger.log(msg);
  return msg;
}

function photoCleanupPreview() { assertOwnerRun_(); return photoCleanupRun_(true); }
function photoCleanupNow() { assertOwnerRun_(); return photoCleanupRun_(false); }
function photoCleanupAuto() { try { if (!SB_('PHOTO_CLEANUP_ENABLED')) return; photoCleanupRun_(false); } catch (e) { log_({ role: 'SYSTEM' }, 'OLD_PHOTOS_CLEAN_FAILED', 'SYSTEM', '', '', '', String(e), 'ERROR'); } }

/** Owner: run ONCE from the editor. Cleans every night at about 3 AM. Safe to run again. */
function photoCleanupInstallTrigger() {
  assertOwnerRun_();
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'photoCleanupAuto').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('photoCleanupAuto').timeBased().everyDays(1).atHour(3).create();
  return 'Automatic photo cleanup installed (daily, about 3 AM).';
}
/** Owner: run ONCE from the editor. Adds the two Photo Cleanup rows to the SETTINGS sheet. */
function photoCleanupSetup() {
  assertOwnerRun_();
  seedSettings_();
  return 'Photo Cleanup settings added. Open Settings > Photo Cleanup in the portal.';
}
