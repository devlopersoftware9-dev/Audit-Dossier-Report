// Nightly day close for the Audit Dossier Portal — runs on GitHub Actions at 11:05 PM (Pakistan time),
// so the day is saved even when no computer has the portal open. It does exactly what the portal does:
//   1) today's shared ticks ("marks") of finished days  -> "records", then the marks are removed
//   2) every task that was due and has no record         -> FALSE ("Auto-Closed"), per officer, up to yesterday
//   3) last month's month-end snapshot, if missing
// Safe to run many times and together with the portal: every record has a fixed id, nothing is counted twice.
// Needs the secret FIREBASE_SERVICE_ACCOUNT (the JSON key from Firebase → Project settings → Service accounts).
import crypto from 'node:crypto';
import * as L from '../docs/js/logic.js';

const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');
const recordId = (r) => sha1(L.recordKey(r.date, r.user, r.branch, r.department, r.checklist, r.task_type));
const all = async (q) => (await q.get()).docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
const strip = ({ id, ref, ...rest }) => rest;   // eslint-disable-line no-unused-vars

async function commitInParts(db, ops) {
  for (let i = 0; i < ops.length; i += 400) {
    const b = db.batch();
    ops.slice(i, i + 400).forEach((fn) => fn(b));
    await b.commit();
  }
}

/** The whole job; `db` is a firebase-admin Firestore (or a test double with the same calls). */
export async function closeDays(db, { now = Date.now(), dryRun = false } = {}) {
  const sDoc = await db.collection('settings').doc('app').get();
  const S = L.settingsWithDefaults(sDoc.exists ? sDoc.data().values : {});
  const tz = L.tzOffset(S);
  const h = Number(S.DAY_CLOSE_HOUR);
  const shift = h > 0 && h < 24 ? 24 - h : 0;
  const today = L.todayKey(tz + shift, now);
  const yest = L.addDays(today, -1);
  const ts = L.nowText(tz, now);
  const opts = L.schedOpts(S);
  const report = { today, closed_through: yest, ticks_saved: 0, falses: 0, users: [], monthly: '' };

  // 1) marks of finished days -> records
  const marks = await all(db.collection('marks').where('date', '<', today));
  const ops = [];
  for (const m of marks) {
    ops.push((b) => b.set(db.collection('records').doc(m.id), strip(m)));
    ops.push((b) => b.delete(m.ref));
  }
  report.ticks_saved = marks.length;
  if (!dryRun) await commitInParts(db, ops);

  // 2) unmarked due tasks -> FALSE, for every active officer, up to yesterday
  const tasks = await all(db.collection('tasks'));
  const groups = L.buildGroups(tasks);
  const users = (await all(db.collection('users'))).filter((u) => u.active && u.role === 'Officer' && !u.replaced_by);
  const due = users.filter((u) => (u.closed_until || '') < yest);
  const outOps = [];
  if (due.length) {
    let from = due.map((u) => u.closed_until || L.addDays(yest, -1)).sort()[0];
    if (from < L.addDays(yest, -62)) from = L.addDays(yest, -62);
    const start = L.addDays(from, 1);
    const recs = await all(db.collection('records').where('date', '>=', start).where('date', '<=', yest));
    for (let d = start; d <= yest; d = L.addDays(d, 1)) {
      const lcs = new Set(due.filter((u) => (u.closed_until || '') < d).map((u) => u.username_lc));
      if (!lcs.size) continue;
      for (const r of L.missingForDay(groups, recs.filter((x) => x.date === d), d, opts, lcs, ts)) {
        report.falses++;
        outOps.push((b) => b.set(db.collection('records').doc(recordId(r)), r));
      }
    }
    for (const u of due) outOps.push((b) => b.update(u.ref, { closed_until: yest }));
    report.users = due.map((u) => u.username);
  }
  if (!dryRun) await commitInParts(db, outOps);

  // 3) month-end snapshot of last month (same as the portal's automatic one)
  const prev = L.addDays(today.slice(0, 8) + '01', -1).slice(0, 7);
  const snap = await db.collection('monthly').doc(prev).get();
  if (!snap.exists) {
    const { start, end } = L.monthBounds(prev);
    const recs = await all(db.collection('records').where('date', '>=', start).where('date', '<=', end));
    if (recs.length) {
      const sal = new Map((await all(db.collection('users'))).map((u) => [u.username_lc, Number(u.salary) || 0]));
      const m = L.monthly(recs, prev, S, sal);
      if (!dryRun) {
        await db.collection('monthly').doc(prev).set({ month: prev, generated_at: ts, rows: m.rows.map((u) => ({ user: u.key, total: u.total, done: u.done,
          missed: u.missed, pct: u.pct, grade: u.grade, task_fine: u.task_fine, pct_fine: u.pct_fine, total_fine: u.total_fine, salary: u.salary })) });
      }
      report.monthly = prev;
    }
  }
  if (!dryRun) {
    await db.collection('logs').add({ ts, user: 'Nightly job', action: 'NIGHT_CLOSE',
      detail: `through ${yest}: ${report.ticks_saved} tick(s) saved, ${report.falses} FALSE${report.users.length ? ' for ' + report.users.join(', ') : ''}${report.monthly ? ', snapshot ' + report.monthly : ''}` });
  }
  return report;
}

// run from the command line (GitHub Actions)
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { default: admin } = await import('firebase-admin');
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) { console.error('Missing secret FIREBASE_SERVICE_ACCOUNT'); process.exit(1); }
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  const r = await closeDays(admin.firestore(), { dryRun: process.env.DRY_RUN === '1' });
  console.log(JSON.stringify(r, null, 2));
}
