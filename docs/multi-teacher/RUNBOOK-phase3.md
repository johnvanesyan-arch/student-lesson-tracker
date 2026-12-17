# Phase 3 runbook: the first teacher, then converting the extra tutors

Phase 3 of `PLAN.md` (section 12, steps 11–13; decision D8). Everything here happens in production
and is yours to do. The only new code is `functions/scripts/set-role.js`, which changes one account's
role (step 12c).

## Before you start

- Phase 0 and Phase 2 are deployed and checked (`RUNBOOK-phase0.md`, combined order, steps 1–7).
- Your phone and one more phone or browser for the teacher, each with the **new** app. Check that
  Settings shows "Staff accounts", not "Tutor accounts". If not, close and reopen the app.
- The list of extra tutor accounts you wrote down for Phase 0.
- For step 12 only: the same credentials you used for the backfill, and the org id you chose (e.g. `main`).

## Step 11: one new teacher, checked by hand

1. Owner app → Students → Settings → Staff accounts → fill in name, email, password → **Add teacher**.
2. Edit two students → tick the new teacher under **Teachers** → Save. Optionally edit one group and
   tick them under **Teacher**.
3. Sign in as the teacher on the second device and go through these checks (PLAN section 14):

| # | Check | Pass when |
|---|---|---|
| 4 | Students, Schedule, Groups and search | Only the two students (plus their groups, and the classmates in those groups by name only) |
| 5 | No money or admin | No prices, "Not paid", payments, export, Settings, Add/Edit/Archive buttons |
| 7 | Mark one of their lessons done | Lessons left drops by one; Details → Package history has the entry; the student gets a notification |
| 8 | A student of this teacher asks to move a lesson | The teacher and you both get the request; no other teacher does |
| 9 | Owner unticks the teacher on one student | That student disappears from the teacher's open app within seconds |
| 10 | Owner: the student's Details → Cover → choose the teacher, a last day → Add cover. Then End now | The teacher sees the student at once (card says "You cover until …") and can mark their lesson done; after End now the student disappears from their app |
| 10b | Owner: a group the teacher does not teach → Details → Cover → the teacher → Add cover. Then End now | The teacher's group card says "You cover until …" and they can mark that group's lesson done, but not the members' individual lessons; after End now the buttons go (reload the app) |
| 11 | Teacher signs out | The device keeps no copy of the student list (DevTools → Application → Local Storage: no `lesson-app-cache-tutor`; skip if you can't open DevTools) |

Check 6 (a teacher asking the API for another teacher's student gets 404) and the automatic end of
cover, student and group (within 5 minutes after the last day), are covered by the automated tests.
Settings → Cover… for a whole teacher now covers their groups as well as their own students.

If any check fails, stop here and remove the teacher (Settings → Remove). Nothing else depends on them.

## Step 12: each extra tutor, one at a time

For one person:

**a. Tell them first.** From now on they see only their own students: no payments, no export, no staff
settings, no adding or editing students.

**b. Assign their students and groups.** Edit each of their students → tick them under **Teachers**.
Edit each group they teach → tick them under **Teacher**. They appear as "(owner account)" in the picker
until they're converted. While they're still a tutor this changes nothing for them.

**c. Convert.** From the `functions` folder, a dry run first:

```bash
node scripts/set-role.js --project student-lesson-tracker-e42f5 --uid THEIR_UID --org main --to teacher
```

Read the list of students they will see. If it's wrong, go back to b. Then:

```bash
node scripts/set-role.js --project student-lesson-tracker-e42f5 --uid THEIR_UID --org main --to teacher --apply
```

The script refuses three cases:
- the person would see no students (do b first, or pass `--allow-empty` if that's intended);
- they're the last owner of the org;
- they belong to another org.

**d. Have them close and reopen the app,** then run checks 4–5 on their phone. The change applies
on their next request with no sign-out. But an app that is already open keeps the owner screen until
it restarts, and that screen's lists then stop updating (the database refuses them) and its
owner-only buttons fail.

**Rollback for one person:** the same command with `--to tutor --apply`, then they reopen the app.
Their student assignments stay in place and do no harm.

## Step 13: new staff

Add new staff from Settings → Staff accounts. They are created as teachers. Assign their students
before they first sign in, so they don't open an empty app.

## Not covered yet

- **Group call link:** owner only. A group's teacher sees it read-only.
- **Phase 4** (limits the owner to their own org; needed only for SaaS) is separate. Don't start it
  until no device runs the pre-Phase-2 app.

## How the script was tested (emulators, 17 Dec 2026)

`functions/test/phase3.test.js`, 5 tests (44 in all with Phase 0 and 2):

- End to end through the real API. A co-tutor is assigned one student while still a tutor and still
  sees everything. Dry run: nothing changes. After `--apply`, with the same sign-in token, they see
  only that student and get 403 on payments and staff. Rollback restores full access.
- Refusals: would see no students, last owner, another org, a student account, an unknown uid, an
  invalid role. Repeating a conversion changes nothing.
- An account without an org gets the org when converted.

Removing each of the three safety refusals in turn made a test fail. Not tested: the production
database, and a real phone with the app already open during the change. That second case is why step
12d asks the person to reopen the app.
