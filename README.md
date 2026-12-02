# EMS - Employee Management System (Google Apps Script)
Check Out This Link For Demo:https://script.google.com/macros/s/AKfycbxnUfSAabdHe8OQOQqlT9EWS4FWDPjsIoemf_BEvn-7t5XVvUkWjjjU_ozxkbKC7lsWJw/exec

Leave, attendance (selfie + location), field visits, payslips, advances, festival bonus and a full employee file.
**Everything lives in ONE Google Sheet.** There is no link to any other spreadsheet.

> Use a **brand-new Google Sheet**. Do not paste these files over an older live sheet: a column was removed
> ("Source Sync") and the bonus tab was renamed, so old data would no longer line up.

---

## What is in this folder

| File | Purpose |
|---|---|
| `Code.gs` | Settings, sheet layout, setup, menu, triggers, API list |
| `Bin.gs` | Employee Bin: delete, restore, delete forever, automatic purge |
| `EmployeeDetails.gs` | Full employee file (EMPLOYEE DETAILS sheet) and the Edit employee save |
| `Admin.gs`, `Auth.gs`, `Leave.gs`, `Attendance*.gs`, `AttendanceReport.gs`, `AttendanceSetPunch.gs`, `LatePunch.gs` | Admin API, sign-in, leave, attendance |
| `FieldWork.gs`, `FieldAdmin.gs` | Field staff visits and trips |
| `Payslip.gs`, `PayEngine.gs`, `PayslipAccess.gs`, `SalaryPay.gs`, `Ledgers.gs`, `Advances.gs`, `ExtraWork.gs`, `BonusRules.gs` | Salary, payments, advances, festival bonus |
| `EmpDocs.gs`, `EmsFolders.gs`, `PhotoCleanup.gs`, `Logo.gs` | Documents, Drive folders, photo cleanup, logo |
| `Index.html` | The whole web page (employee + admin portal) |
| `appsscript.json` | Optional manifest (time zone and web app access) |

---

## Setup (about 15 minutes)

1. **Create a new Google Sheet** (sheets.new). Name it anything, for example "EMS".
2. Open **Extensions > Apps Script**.
3. **Add the files.** For every `.gs` file in this folder: click **+ > Script**, name it exactly like the file
   (without `.gs`, e.g. `Code`, `Bin`, `Admin`...) and paste the contents. Delete the empty default `Code.gs` first,
   or paste `Code.gs` into it.
   For `Index.html`: click **+ > HTML**, name it exactly `Index`, paste the contents.
4. **Set the project time zone.** Project Settings (gear icon) > *Time zone*. Choose the same zone you want in
   Settings (default `Asia/Kolkata`).
   *Shortcut:* tick "Show appsscript.json manifest file in editor", open it and paste `appsscript.json` from this folder
   (change `timeZone` if needed).
5. **Reload the Google Sheet.** A new menu **EMS** appears.
6. Run **EMS > 1. Initial setup (run once)**. Google asks for permission (Sheets, Drive, Mail): allow it.
   You will see "Setup complete". You, the person who ran it, are now the first **Owner** admin.
7. **Deploy:** in Apps Script click **Deploy > New deployment > Web app**.
   *Execute as:* **Me**. *Who has access:* **Anyone**. Copy the web app link (ends with `/exec`).
8. **Get your first login code:** in the sheet, **EMS > Owner recovery (get a login code)**, leave the box
   empty and press OK. A code like `ABCD-EFGH` is shown (valid a few hours, works once).
9. Open the web app link > **Admin** tab > **Forgot password? / First-time sign in**, enter your Google email, the code,
   and choose a password.
10. In the portal open **Settings** and fill in:
    - **General:** Company name (appears on the login page, tab title, emails, payslips and Drive folder names),
      Time zone.
    - **Employees:** ID prefix, designation list, form defaults, whether Aadhaar is compulsory, Bin days.
    - **Attendance:** office latitude / longitude / radius.
    - **Notifications:** alert email (setup already filled in your email).
11. **Test before giving it to staff:** add one employee (Employees > + New employee), set their password via
    *Login code*, sign in as that employee, punch in, apply for leave, then check the payslip. Delete the test
    employee (it goes to the Bin; Owner can "Delete forever").

### Who can do what
- **Owner:** everything, including Delete / Restore / Bin, time zone, access settings, payslip and bonus details.
- **Admin:** day-to-day work. Add more admins under **Administrators**.

---

## How data is organised (one spreadsheet)

| Sheet | Holds |
|---|---|
| EMPLOYEE MASTER | The fields leave / attendance / payslip use (name, phone, status, balances, flags) |
| EMPLOYEE DETAILS | Full file: personal, bank, job, pay, agreement. Matched to the master by Employee ID |
| LEAVE APPLICATIONS, LEAVE LEDGER, UNAUTHORIZED LEAVE, PUBLIC HOLIDAYS | Leave |
| ATTENDANCE, LATE REQUESTS | Attendance |
| FESTIVAL BONUS | Bonus (was "Diwali Bonus") |
| PAYSLIP LEDGER, PAYMENTS, ADVANCES, EXTRA WORK | Money |
| FIELD PHOTOS, FIELD VISITS, FIELD VISIT STAFF | Field staff |
| EMPLOYEE DOCUMENTS | ID document index (files are in Drive) |
| ADMINS, SETTINGS, SYSTEM LOG | Admin accounts, all settings, audit log |

Gross salary is read from EMPLOYEE DETAILS (column *Gross Salary*). Review dates appear in the *Review Tracker* tab,
rebuilt automatically.

Drive folders are created automatically as `<Company name> Leave Documents`, `... Attendance Photos`,
`... Field Photos` and `... EMS Files`. A folder keeps the name it was created with if you rename the company later.

---

## Employee Bin
Owner > Employees > Bin icon. Deleting an employee moves them to the Bin (cannot sign in, all records kept).
**Restore** within *Settings > Employees > BIN_DAYS* (30 by default) brings back everything. After that the daily
job permanently removes the person and their records. **Delete selected / Delete all** removes them at once.

## Employee "Edit" form
Besides name, contact and leave types it saves **Punch-in only**, **Field Staff**, **Inactive from** and **Active from**.
Inactive from (blank = today) stops pay after that date; when an Inactive employee is made Active again, Active from
(blank = today) marks the return, and the days between are unpaid.

---

## Android app (APK)
The old `EMS.apk` points at the old web app URL and must be rebuilt. In `Index.html` find
`var API_URL = 'PASTE_YOUR_WEB_APP_URL_HERE'` and put your own `/exec` link there before building the app.
When the page is opened from the Apps Script link (the normal way) this value is not used.

## Good to know
- This version is still India-oriented: rupee amounts, Indian number words on payslips, Aadhaar / PAN / IFSC fields
  (Aadhaar optional by default), a 10-digit mobile rule, and a Hindi / Hinglish help guide.
- If a time zone is changed in Settings, change the Apps Script project time zone too.
- Changed the code? Use **Deploy > Manage deployments > Edit > New version** so the live link updates.
- Editor-only helpers (Run from the Apps Script editor, as the Owner): `quickAdminCode` (login code for yourself),
  `testMail`, `resetEmployeeIdCounter` (only when there are no employees).
