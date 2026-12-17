# Phase 0 runbook: indexes, stamping, backfill

**Status:** built and tested against the emulators on 17 Dec 2026. **Not deployed.**
**Visible change for anyone:** none. The app, the rules and every permission stay as they are.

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

Wait until all 12 show *Enabled* in the console (Firestore → Indexes). The 6 old ones are unchanged.

### 2. Server code (stamping only)

`RECOVERY.md` warns that `firebase.json` was rebuilt, not recovered. Before the first deploy from this
repo, compare it with the live settings (region `us-central1`, the `/api/**` rewrite, database `default`).

```bash
cd functions && npm ci && cd ..
```

```bash
firebase deploy --only functions --project student-lesson-tracker-e42f5
```

Check: open the app as the owner and as a student; add a lesson; mark it done. Everything must behave as
before. New records now carry the extra fields, which the current app ignores.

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

Then go on to Phase 1 (rules), PLAN.md section 12.

## Running the tests yourself

Needs Node 22 and Java 11+. Start the emulators from `docs/multi-teacher/tests` (once: `npm install`):

```bash
npx firebase emulators:start --only firestore,auth --project demo-phase0
```

In a second terminal:

```bash
cd functions && npm test
```

Expected: `# pass 13`, `# fail 0`. The rules tests (`docs/multi-teacher/tests`, `npm test`) need the same
emulator and still give `# pass 24`.

## Known limits

- `skips` are stamped by the backfill only, not by the server (PLAN §8.3). The rules never read them.
- Until Phase 2, a new student, lesson or group gets an org only if its creator (or student) has one, so
  records created between step 2 and step 4 are filled in by the backfill. This is why the backfill runs
  after the deploy.
