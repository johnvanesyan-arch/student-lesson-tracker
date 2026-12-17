#!/usr/bin/env node
// Phase 3 of multi-teacher scoping (docs/multi-teacher/PLAN.md, section 12, step 12c):
// turn one existing "tutor" account into a "teacher", or back again.
//
// users/{uid} is server-only, so a role can only change through the Admin SDK. This is a script,
// not a button in the app, on purpose: in the app every "tutor" is an owner, so a co-tutor
// with such a button could demote the real owner. Running this needs project credentials.
//
// Safe by design:
//   * Dry run unless --apply is given. The dry run says what the person will see afterwards.
//   * One account per run.
//   * Refuses to leave the org without a single "tutor" (owner).
//   * Refuses an account that belongs to another org.
//   * Converting someone who would see no students is refused unless --allow-empty, because
//     they would open an empty app (assign their students first: step 12b).
//   * Changes only users/{uid}: role, orgId and updatedAt. Students, groups and lessons are
//     untouched; their teacher lists already name this person if step 12b was done.
//
// Usage (from the functions folder, with the same credentials as the backfill):
//
//   node scripts/set-role.js --project student-lesson-tracker-e42f5 --uid <uid> --org <orgId> --to teacher
//   node scripts/set-role.js ... --apply
//   node scripts/set-role.js ... --to tutor --apply        (rollback for one person)
//
// The person must close and reopen the app afterwards: the app picks its screen at start.

const ROLES = ["tutor", "teacher"];

function parseArgs(argv) {
  const out = { apply: false, allowEmpty: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--allow-empty") out.allowEmpty = true;
    else if (a.startsWith("--")) out[a.slice(2)] = argv[++i];
  }
  return out;
}

async function setRole(db, opts) {
  const log = opts.log || console.log;
  const { uid, org, to } = opts;
  if (!uid || !org || !to) throw new Error("--uid, --org and --to are required.");
  if (ROLES.indexOf(to) === -1) throw new Error('--to must be "teacher" or "tutor".');

  const ref = db.collection("users").doc(uid);
  const snap = await ref.get();
  if (!snap.exists) throw new Error("No account with uid " + uid + ".");
  const user = snap.data();
  const name = user.name || user.email || uid;
  if (ROLES.indexOf(user.role) === -1) {
    throw new Error(name + ' has role "' + (user.role || "none") + '". Only tutor and teacher accounts can be changed here.');
  }
  if (user.orgId && user.orgId !== org) {
    throw new Error(name + " belongs to org \"" + user.orgId + "\", not \"" + org + "\".");
  }

  // Who they will see and teach once the role applies (the rules need the same org).
  const visible = (await db.collection("students").where("teacherIds", "array-contains", uid).get()).docs
    .filter((d) => d.data().orgId === org);
  const own = (await db.collection("students").where("teachers", "array-contains", uid).get()).docs
    .filter((d) => d.data().orgId === org);
  const groups = (await db.collection("groups").where("teachers", "array-contains", uid).get()).docs
    .filter((d) => d.data().orgId === org);
  const report = {
    uid: uid, name: name, from: user.role, to: to, applied: false,
    visible: visible.length, own: own.length, groups: groups.length
  };

  log(name + ": " + user.role + " -> " + to + (user.orgId ? "" : " (org set to " + org + ")"));
  if (to === "teacher") {
    log("  will see " + visible.length + " student(s); teaches " + own.length + " of them directly and " + groups.length + " group(s)");
    visible.slice(0, 30).forEach((d) => log("    - " + (d.data().name || d.id)));
  }

  if (user.role === to && user.orgId === org) {
    log("  nothing to change");
    return report;
  }

  if (to === "teacher") {
    const owners = (await db.collection("users").where("role", "==", "tutor").get()).docs
      .filter((d) => d.id !== uid && (!d.data().orgId || d.data().orgId === org));
    if (!owners.length) throw new Error("Refused: " + name + " is the last tutor (owner) of the org.");
    if (!visible.length && !opts.allowEmpty) {
      throw new Error("Refused: " + name + " would see no students. Assign their students and groups first " +
        "(student form and group form, PLAN step 12b), or pass --allow-empty.");
    }
  }

  if (!opts.apply) {
    log("  dry run: nothing written. Add --apply to change the role.");
    return report;
  }
  await ref.update({ role: to, orgId: org, updatedAt: new Date() });
  report.applied = true;
  log("  done. Ask " + name + " to close and reopen the app.");
  return report;
}

module.exports = { setRole };

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const { initializeApp } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  const app = initializeApp(args.project ? { projectId: args.project } : undefined);
  const dbId = args.database || (process.env.FIRESTORE_EMULATOR_HOST ? "" : "default");
  const db = dbId ? getFirestore(app, dbId) : getFirestore(app);
  setRole(db, { uid: args.uid, org: args.org, to: args.to, apply: args.apply, allowEmpty: args.allowEmpty })
    .then(() => process.exit(0))
    .catch((e) => { console.error("set-role: " + e.message); process.exit(1); });
}
