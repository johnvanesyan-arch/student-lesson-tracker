# Phase 2 runbook: teacher permissions and the role-aware app

Phase 2 of `PLAN.md` (section 12, steps 8–10). Nothing here has been deployed. Every step below is
for you to run; nothing in this branch touches production by itself.

## What Phase 2 changes

| Part | Change |
|---|---|
| Server (`functions/index.js`) | Teachers see and act only on their own students and lessons (PLAN 8.2); owner-only money, packages, accounts, timetable, staff. Restamping of `teacherIds` when teachers, group members or cover change. Notifications go to the owner plus that student's teachers. Clash checks per teacher. Cover expires in the scheduler. New staff accounts get role `teacher`. |
| Rules (`firestore.rules`) | The Phase 1 rules: a teacher may read students, lessons and history of their org that list them in `teacherIds`. Everything else as before. |
| App (`public/`) | Teacher queries filtered by org and `teacherIds`; role badge; owner-only controls removed for teachers; teacher pickers in the student and group forms (owner only); staff settings text; empty state for a teacher with no students; service-worker cache `lesson-app-v3`. |

## Prerequisites

1. **Phase 0 done:** indexes deployed and built (Firebase console → Firestore → Indexes: all "Enabled"),
   and the backfill applied with `verify` showing 0 missing (see `RUNBOOK-phase0.md`).
   Teacher queries fail without the 6 teacher indexes.
2. **A backup** of the Firestore database from the same day.
3. Firebase CLI logged in on your machine, project `student-lesson-tracker-e42f5`.

## Deploy order

Deploying Phase 0 and Phase 2 together from this branch? Follow the combined order at the top of
`RUNBOOK-phase0.md`: there, functions go out before the backfill, and only rules and hosting are left
for this runbook.

On its own (Phase 0 already live): rules first, then functions, then hosting. Each step is safe for the owner on its own:

1. Rules:
   ```bash
   firebase deploy --only firestore:rules
   ```
   The owner's reads are unchanged (tests A1–A4). Check the owner app still loads.
2. Functions:
   ```bash
   firebase deploy --only functions
   ```
   With no teachers assigned, the owner sees no difference except: "Add tutor" in Settings now creates a
   **teacher** account (only an old cached app still says "tutor"). Don't add staff until step 3 is live.
3. Hosting:
   ```bash
   firebase deploy --only hosting
   ```
   Devices pick up the new app at their next start (`sw.js` is served `no-cache`; cache name `v3`).

Rollback: redeploy the previous commit's hosting, then functions. The rules can stay: they only add a
read path for role `teacher`.

## Checks after deploy (owner's phone)

- The students list, schedule, reports and money look as before.
- Edit a student: a "Teachers" picker appears only once at least one teacher account exists.
- Settings → "Staff accounts" lists everyone with "owner" or "teacher".

The first real teacher and the conversion of existing extra tutors are Phase 3 (PLAN section 12,
steps 11–12). Do them one person at a time.

## Behaviour changes to know about

1. **Time zone is no longer re-sent on every start.** The owner's device sets it only when the school has
   none yet. If you move time zones for good, change it on purpose (today only through the API; a
   Settings control would be a small follow-up). Reason: the setting is school-wide, so any staff device
   in another zone would otherwise move every reminder (PLAN 8.2).
2. **Clash warnings are per teacher.** Two lessons at the same time warn only if they share a teacher.
   With nobody assigned, all lessons count as the owner's, so warnings work exactly as before.
3. **"Already counted" on a lesson is owner-only.** A teacher's form no longer shows it; the server
   refuses a teacher's change to it but accepts the unchanged value an older form sends.

## Known limits

- **Cover teachers** (D10): data, access and expiry work; there is no screen to set cover yet. Interim:
  add the substitute as a teacher of the student, and remove them afterwards.
- **Group call link** stays owner-only (PLAN 8.2). A group's teacher sees it read-only and can manage the
  group's materials.
- **Hiding is presentation only.** Every owner-only action is refused by the server for teachers in any
  case (tested in `functions/test/phase2.test.js`).

## How this was tested (emulators, 17 Dec 2026)

- `functions`: `npm test` → 33 pass (13 Phase 0, 20 Phase 2). Mutation check: breaking visibility,
  per-lesson permission, notification targeting, clash scoping or cover expiry each made tests fail.
- Rules: `docs/multi-teacher/tests` → 16 pass against the root `firestore.rules`; the old-proposal
  suite (8) still passes.
- Browser (Chromium, local server in front of the real API, emulators, the root rules), as owner and as
  two teachers:
  - the owner sees all three students, every control, and money;
  - teacher A sees only their student, no money, no add/edit/package/archive/settings/export, and action
    buttons only on their own individual lesson, not on the group lesson taught by teacher B;
  - teacher A marked their lesson done, and teacher B marked the group lesson done for all, with no
    error responses;
  - the owner assigned teacher A to another student through the new picker, and that student appeared
    in teacher A's app.
- **Not tested:** a real phone, push notifications to a teacher, the offline copy for a teacher, and
  production indexes. Those belong to the Phase 3 hand checks (PLAN section 14).
