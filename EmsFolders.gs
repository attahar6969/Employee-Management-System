/** EmsFolders.gs (NEW FILE) - one root folder, sub-folders by type / month / employee. */
/** Root folder name comes from the company name in Settings (only used the first time the folder is created). */
function emsRootName_() { return companyShort_() + ' EMS Files'; }

function emsRootId_() {
  const p = PropertiesService.getScriptProperties();
  const cur = p.getProperty('EMS_ROOT_FOLDER_ID');
  if (cur) { try { DriveApp.getFolderById(cur); return cur; } catch (e) { /* recreate */ } }
  const it = DriveApp.getFoldersByName(emsRootName_());
  const f = it.hasNext() ? it.next() : DriveApp.createFolder(emsRootName_());
  p.setProperty('EMS_ROOT_FOLDER_ID', f.getId());
  return f.getId();
}

function emsEmp_(emp) {
  return (String(emp['Employee ID']) + ' ' + String(emp['Employee Name'] || '')).replace(/[\/\\'"]/g, '').trim().slice(0, 80);
}

function emsFolder_(parts) {
  const c = cache_(), key = 'EF_' + parts.join('|');
  try { const id = c.get(key); if (id) return DriveApp.getFolderById(id); } catch (e) { try { c.remove(key); } catch (x) { /* ignore */ } }
  let f = DriveApp.getFolderById(emsRootId_());
  parts.forEach(name => {
    const it = f.getFoldersByName(name);
    f = it.hasNext() ? it.next() : f.createFolder(name);
  });
  try { c.put(key, f.getId(), 21600); } catch (e) { /* ignore */ }
  return f;
}
