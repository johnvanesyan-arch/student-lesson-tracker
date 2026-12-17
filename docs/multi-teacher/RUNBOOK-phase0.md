# Phase 0 runbook: indexes, stamping, backfill

**Status:** **deployed 17 Dec 2026, 12:55–13:03 UTC**, together with Phase 2, cover and the live code
merged from `claude/laughing-babbage-u4snyz` (commit `5f0c83f`). Backup taken first:
`gs://student-lesson-tracker-e42f5-backups/before-multi-teacher-2026-12-17T12-54-30-003Z` (119 documents).
Org id `main`; backfill wrote 73 records, the second run 0. **Deploy only from this branch from now on:**
the laughing-babbage branch no longer has the multi-teacher code, and a deploy from it would undo it.
**Visible change for anyone:** none. The app, the rules and every permission stay as they are.

> **Deploying from this branch? Use the combined order below.** The branch now also holds Phase 2
> (`RUNBOOK-phase2.md`), so step 2's `firebase deploy --only functions` ships the Phase 2 server, not a
> Phase 0-only one. That is safe for the owner and for students (owner access does not depend on the org,
> and with no teachers assigned, notifications and clash warnings behave as before; checked in the code
> and the emulator tests, not against live data). The full order:
>
> | # | Step | Where |
> |---|---|---|
> | 1 | Backup, uid, tutor list, org id, credentials, `firebase.json` check | "Before you start" below |
> | 2 | Indexes; wait for all 14 *Enabled* | step 1 below |
> | 3 | Functions (Phase 0 + Phase 2 server). **Add no staff yet** | step 2 below |
> | 4 | Backfill dry run, apply, run again (`wrote 0 records`) | steps 3–4 below |
> | 5 | Rules | `RUNBOOK-phase2.md`, deploy step 1 |
> | 6 | Hosting (new app) | `RUNBOOK-phase2.md`, deploy step 3 |
> | 7 | Checks on your phone | `RUNBOOK-phase2.md`, "Checks after deploy" |
>
> Do all seven in one sitting. Between steps 3 and 6, devices still run the old app, whose "Add tutor"
> button now creates a **teacher**; a staff account made before the backfill gets no org and sees
> nothing. Rollback: redeploy the previous commit's hosting, then functions. Rules and backfilled fields
> can stay; they only add.
>
> Already deployed an earlier commit of this branch and now shipping cover? See "Deploying cover" in
> `RUNBOOK-phase3.md`: functions then hosting, nothing else, and its own rollback rule.

What Phase 0 ships:

| Part | File | Tested by |
|---|---|---|
| 6 teacher indexes (added to the 6 live ones) | `firestore.indexes.json` | Not testable in the emulator; check in step 1 |
| New records get `orgId` / `teacherIds` / `teachers` / `cover` | `functions/index.js`, `functions/lib/access.js` | `functions/test/phase0.test.js`, tests 1–6 and 11–13 |
| One-off backfill of existing records | `functions/scripts/backfill-org.js` | `functions/test/phase0.test.js`, tests 7–10 |

## Before you start

1. **Your account id (uid).** Firebase console → Authentication → Users → your email → *User UID*.
2. **The extra tutor accounts.** Firestore console → `users` → filter `role == tutor`. Write them down.
   They stay tutors in Phase 0 (decision D8: they're converted one by one in Phase 3).
3. **An org id.** Any short fixed string, for example `main`. It is never shown to users.
4. **Credentials for the backfill**, on the computer you run it from: `gcloud auth application-default login`
   with an account that is an owner/editor of the project, or a service-account key in
   `GOOGLE_APPLICATION_CREDENTIALS`. Don't commit the key.
5. **A backup.** Firestore console → *Import/Export* (or a scheduled backup). The backfill only adds fields,
   but take one anyway.

## Steps

### 1. Indexes

```bash
firebase deploy --only firestore:indexes --project student-lesson-tracker-e42f5
```

Wait until all 14 show *Enabled* in the console (Firestore → Indexes). The 7 live ones are unchanged.

### 2. Server code (stamping; on this branch also the Phase 2 server)

`RECOVERY.md` warns that `firebase.json` was rebuilt, not recovered. Before the first deploy from this
repo, compare it with the live settings (region `us-central1`, the `/api/**` rewrite, database `default`).

```bash
cd functions && npm ci && cd ..
```

```bash
firebase deploy --only functions --project student-lesson-tracker-e42f5
```

Check: open the app as the owner and as a student; add a lesson; mark it done. Everything must behave as
before. New records now carry the extra fields, which the current app ignores. Do not add staff accounts
until the new app is live (combined order, step 6).

Rollback: redeploy the previous functions (`git checkout <previous commit> -- functions` and deploy).
Records written in the meantime keep the extra fields, which is harmless.

### 3. Backfill: dry run

From the `functions` folder:

```bash
node scripts/backfill-org.js --project student-lesson-tracker-e42f5 --owner YOUR_UID --org main --org-name "Your school name"
```

It refuses to run unless `YOUR_UID` is an account with role `tutor`. Read the report:
- `to update` per collection: the number of records that will change;
- `conflicts`: records that already belong to another org. Expected 0. If not 0, stop and investigate;
- `orphans`: lessons/history whose student no longer exists. They get the org and an empty teacher list.

### 4. Backfill: apply

Same command with `--apply` at the end. It finishes with `still missing orgId/teacherIds: 0`. Run it a
second time: it must report `wrote 0 records`. That shows it's complete and idempotent.

Rollback: not needed. The added fields are ignored by the current app and rules.

### 5. Check

- The app works exactly as before for you and for a student.
- Firestore console: a few students have `orgId`, `teachers: []`, `cover: []`, `teacherIds: []`; their
  lessons have `orgId` and `teacherIds`.

Then go on with the rules and the new app: `RUNBOOK-phase2.md`, deploy steps 1 and 3 (combined order,
steps 5–6). Functions are already deployed, so skip its step 2 unless you have changed them since.

## Running the tests yourself

Needs Node 22 and Java 11+. Start the emulators from `docs/multi-teacher/tests` (once: `npm install`):

```bash
npx firebase emulators:start --only firestore,auth --project demo-phase0
```

In a second terminal:

```bash
cd functions && npm test
```

Expected: `# pass 50`, `# fail 0` (13 Phase 0, 32 Phase 2 including cover and private fields, 5 Phase 3). The rules tests (`docs/multi-teacher/tests`,
`npm test`) need the same emulator and give `# pass 25` (17 rules, 8 old proposal). The live code's own check is `tests/emulator-check.js` (see its header).

## Known limits

- `skips` are stamped by the backfill only, not by the server (PLAN §8.3). The rules never read them.
- A new student, lesson or group gets an org only if its creator (or student) has one, so records
  created between step 2 and step 4 are filled in by the backfill. This is why the backfill runs after
  the deploy.
