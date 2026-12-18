# Multi-teacher scoping: implementation plan (rewrite)

**Status:** plan only. Nothing is built or deployed.
**Date:** 17 Dec 2026. Replaces the plan of 11 Dec 2026.
**Goal:** go from "one tutor, or several tutors who all see everything" to "one school owner and N
teachers, where each teacher sees only their own students". The data is stamped so that a later
multi-school (SaaS) version is an add-on, not a rewrite.

Evidence labels used below:

| Label | Meaning |
|---|---|
| **[code]** | Read in this repository (`functions/index.js`, `public/js/*`, `firestore.rules`), recovered from the live project on 16 Dec 2026 |
| **[emulator]** | Proved by `tests/rules.test.mjs` against the Firestore emulator |
| **[assumption]** | My judgement; needs your confirmation |
| **[unverified]** | Believed true, not tested here; how to check is stated |

---

## 0. What changed from the 11 Dec plan, and why

The 11 Dec plan was written without the server code or the live rules. Both are now in the repo, and
checking against them changed the design:

| 11 Dec plan | This plan | Reason |
|---|---|---|
| Teachers write some fields of `students` / `lessons` directly from the browser | **No client writes at all, as today.** Teachers act through the API | Live rules block every client write to these collections [code: `firestore.rules`]. A direct `status: "done"` write would skip the server's bookkeeping (lessons left, history, notifications). One write path means one place to check |
| Role and org from Firebase Auth custom claims | **Role and org from `users/{uid}` with `get()`**, as the live rules already do | Takes effect on the next request, with no token refresh step. Removing a teacher cuts access at once [emulator B7]. With claims, an already-issued token would likely keep its old role until it expires (about an hour) [unverified: Firebase docs not reachable from this session] |
| Owner limited to their org from Phase 1 | **Owner org check deferred to Phase 4** | Today's client asks for all students with no `orgId` filter. Rules are not filters, so an org check would refuse those queries and lock you out. The old proposal fails exactly this check [emulator A1 with the old file] |
| Students identified by a `student` role in claims | **Unchanged: a student reads documents where `user == uid`** | Existing students have no claims. The old proposal locked them out [emulator A2 with the old file] |
| `pushSubscriptions/{uid}/{device}` | **`pushSubscriptions/{uid}/devices/{deviceId}`**, as today | The old path did not match where devices are saved (`data.js:110`). Push would have stopped [emulator A3 with the old file] |
| `config` readable by staff | **`config` closed, as today** | `config/vapid` holds the push private key [code: `index.js:176`] |
| Groups store `members: [{student, teacherIds}]` | **`members` stays a list of student ids**; the group gets its own `teachers` list | `array-contains student.id` is used in 6 places [code: `index.js:665, 1226, 1241, 2042, 2062, 2365`] |
| `teacherIds` + `coverTeacherIds` on every document | **One computed `teacherIds` list** per student, copied onto their lessons and history | One field for the rules to check; the server works out who belongs in it |
| Teacher-editable fields `notes`, `scheduleNote`, `attended`, `feedback` | Removed | These fields do not exist anywhere in the code [code] |

---

## 1. Decisions

The ones marked **open** need your call (section 15). The rest follow from the code.

| | Decision | Status |
|---|---|---|
| D1 | Own school with hired teachers now; SaaS later | Yours (11 Dec) |
| D2 | Every document gets an `orgId` now (multi-tenant-ready data) | Yours (11 Dec) |
| D3 | Client reads through the rules, client writes only through the API | Follows from the live design |
| D4 | Role and org come from `users/{uid}`, not from claims | Recommended, see section 3 |
| D5 | Money is owner-only | Recommended (11 Dec). One leftover exposure is described in section 13 |
| D6 | A student can have several teachers | Recommended (11 Dec) |
| D7 | What a teacher may do through the API | **Decided 17 Dec**: the tables in section 8.2 |
| D8 | What happens to existing second "tutor" accounts | **Decided 17 Dec**: converted to `teacher`, in Phase 3 (section 12) |
| D9 | Who teaches a group | **Decided 17 Dec**: a set teacher on each group (section 4.4) |
| D10 | Cover teachers now or later | **Decided 17 Dec**: data and expiry now, screen later (section 11) |

Not in scope: billing, public signup, a parent portal, payroll.

---

## 2. Current state (verified in the code)

### 2.1 Roles

| Fact | Where |
|---|---|
| `users/{uid}.role` is `"tutor"` or `"student"`; written by the server only | `index.js:930, 1016, 1041, 2647`; rules: `users` write is blocked |
| The server reads the role from `users/{uid}` on every request; no claims anywhere | `authUser()` at `index.js:819–848` |
| `requireTutor` lets in `role === "tutor"` and nobody else | `index.js:866` |
| `POST /api/tutors` creates another account with `role: "tutor"`, i.e. a full co-owner | `index.js:2634–2649` |
| Routing: `role === "tutor"` gets the tutor screen, anyone else the student screen | `app.js:107` |
| Settings text: "Every tutor sees the same students and lessons and gets the same notifications." | `views_tutor.js:1892` |

### 2.2 What the client reads directly from Firestore

Only five collections: `users` (own profile), `students`, `lessons`, `history`, `notifications`, plus
writes to `pushSubscriptions/{uid}/devices/*` and the `read` flag on notifications [code: `data.js`,
`api.js:137`]. Everything else (`payments`, `groups`, `groupPosts`, `skips`, `referrals`, `config`) is
only reached through the API.

| `data.js` function | Tutor query today | Used at |
|---|---|---|
| `watchStudents` | all students, `orderBy(name)` | `views_tutor.js:67`, `views_student.js:226` |
| `watchLessons` | all lessons in `[now−14d, now+35d]` | `views_tutor.js:75`, `views_student.js:239` |
| `watchLessonsByStatus` | all lessons with a status, **no date limit** | `views_tutor.js:84, 88` |
| `fetchScheduledForStudent` | `student ==`, `status == scheduled` | `views_tutor.js:1645` |
| `fetchLessonsRange` | all lessons in a range | `views_tutor.js:799, 920, 955, 1031` |
| `watchPackageStarts` | all history with `type in [package, start]` | `views_tutor.js:92` |
| `historyForStudent` | `student ==` | `views_tutor.js:1483` |
| `watchNotifications`, `watchHistory`, `watchOwnHistory`, `fetchOwnLessonsRange` | already `user == uid` | student view and notifications |

### 2.3 Where the server creates documents (every place that must stamp the new fields)

| Collection | Created at | Through |
|---|---|---|
| `lessons` | `index.js:387` (weekly), `:654` (group), `:1576` (`POST /lessons`) | `generateForStudent`, `generateForGroup`, the endpoint |
| `history` | `index.js:259` | `addHistory()`, the only writer |
| `students` | `index.js:1010` (invite sign-up), `:1171` (`POST /students`) | |
| `payments` | `index.js:318` | `addPayment()` |
| `skips` | `index.js:285, 2457, 2467, 2482` | |
| `groups` | `index.js:1944` | |
| `groupPosts` | `index.js:2325` | |
| `notifications` | `index.js:221` | `notifyUser()`, the only writer |

Four writer functions cover lessons and history. That makes copying the access list onto documents
manageable.

### 2.4 Notifications to staff

`notifyTutors()` (`index.js:236`) sends to every user with `role == "tutor"`. It is called for:
package running out (`:728`), the upcoming-lessons summary (`:776`), reschedule request (`:1712`),
request withdrawn (`:1738`), referral (`:1886`), absence notice (`:2298`), student message (`:2394`).
Targeting is a change to these seven call sites only; no schema change.

### 2.5 Facts that shape the design

1. **Rules are not filters.** A query is allowed only if the rules can prove from the query itself that
   every possible result is readable. A teacher query must therefore carry
   `where("orgId","==",org)` and `where("teacherIds","array-contains",uid)` [emulator B5].
2. **Old app versions keep running for a while.** The service worker (`sw.js`, cache `lesson-app-v2`)
   serves the cached app. New rules must accept the queries of the app version people already have
   [emulator A1, A2].
3. **Student documents carry a little money information:** `unpaid` (true/false), written by
   `refreshUnpaid` (`index.js:332`). Prices live only in `payments`.

---

## 3. Access model

**One sentence:** a teacher can read a student, lesson or history document when it belongs to their
org and its `teacherIds` list contains their uid. The server decides who is on that list and copies it
onto every document of the student.

Why `get()` on the profile instead of claims (D4):

| | `get(users/uid)` (recommended) | Custom claims |
|---|---|---|
| Removing or demoting a teacher | Effective on the next request [emulator B7] | Likely keeps working until the token expires, about 1 hour [unverified] |
| Extra machinery | None, the live rules already do this | Set claims on every change, force token refresh on clients, handle stale tokens |
| Cost | One billed document read per rules evaluation (per query or listener start, not per result) [unverified: Firebase billing docs say reads made by rules are charged; check one day of usage after Phase 1] | None |
| Limits | Uses 1 of the 10 document accesses a request may make | None |

At the scale of one school the extra read is negligible. Claims become worth it at SaaS scale, where the
switch is contained: change `me()` in the rules and set claims in the server.

---

## 4. Data model

### 4.1 New fields

```
orgs/{orgId}                    NEW. Server-only.
  name, currency, timezone, createdAt
  // currency + timezone move here from config/app later (SaaS); not needed in Phase 1-3

users/{uid}
  role: "tutor" | "teacher" | "student"     // "teacher" is new
  orgId: string                             // NEW, set on staff; on students too (harmless, needed for SaaS)

students/{id}
  orgId: string                 // NEW
  teachers: string[]            // NEW. Permanent teachers, set by the owner
  // (no primaryTeacher field: the first entry of teachers is the main teacher. Changed in Phase 0, 17 Dec)
  cover: [{ uid, until }]       // NEW. Temporary cover, see section 11
  teacherIds: string[]          // NEW. COMPUTED by the server, never edited by hand:
                                //   teachers  ∪  active cover uids  ∪  teachers and active cover of every
                                //   group the student is in

groups/{id}
  orgId: string                 // NEW
  teachers: string[]            // NEW. Who teaches the group (see 4.4)
  cover: [{ uid, until }]       // NEW (17 Dec 2026). Temporary group cover, see section 11

lessons/{id}, history/{id}
  orgId: string                 // NEW
  teacherIds: string[]          // NEW. Copied from the student's teacherIds

payments, skips, groupPosts, referrals
  orgId: string                 // NEW. Server-only collections; orgId is for SaaS export/delete only
```

`notifications` need no change: they are addressed to one `user`, deleted with that user.

### 4.2 Why one computed list

The rules check one field. Every question about *why* a teacher has access (permanent, cover, group)
is answered by the server in one function, `accessFor(student, groups)`, which returns `teacherIds`.
When any input changes, the server calls `restampStudent(studentId)`:

1. recompute `teacherIds`,
2. write it on the student,
3. write it on every lesson of the student (all statuses; at this scale a few hundred documents per
   student at most) and every history entry.

Called from: student create and edit (owner changes `teachers`), group create/edit/membership change
(`index.js:1944, 1978, 2042, 2062`), group delete (`:2013`), cover start and end, and teacher removal.

### 4.3 Documents the backfill misses

A document without `orgId` or `teacherIds` is invisible to teachers and still visible to the owner and
the student [emulator B4, `sOld`]. Missing data fails closed. The backfill (section 12) is still
required, or teachers see an incomplete schedule.

### 4.4 Groups (D9, decided 17 Dec 2026)

**A group class is taught by a teacher (or a fixed set) chosen on the group** (`groups/{id}.teachers`),
not inherited from the members' individual teachers. The owner picks it in the group form. A group saved
without one has `teachers: []`: only the owner (who sees everything by role) runs it. The backfill sets
the same for existing groups. (Changed in Phase 0, 17 Dec: an empty list instead of listing the owner,
because the owner's access comes from the role, and listing them would make them a "teacher" in notifications.) A student in teacher B's group whose individual teacher is A
then has `teacherIds = [A, B]`. Both see all of that student's lessons. That is reasonable: the student
is a student of both, and A needs to see B's group times to avoid clashes.

**Seeing is wider than acting.** Visibility follows the student (`teacherIds`, above). Acting on a lesson
follows the lesson:

| Lesson | Who may mark done / undo / note / move / cancel it |
|---|---|
| Group lesson (`lesson.group` set) | the group's `teachers` (and the owner) |
| Individual lesson | the student's own `teachers` and active cover (and the owner) |

So A sees B's group lessons for s1 (useful for avoiding clashes) but cannot mark them done, and B cannot
mark A's individual lessons done. Section 8.1 has the check (`canActOnLesson`).

---

## 5. Firestore rules

File: `firestore.rules.proposed` (this folder). Status: **compiles and passes 16 of 16 checks** in
`tests/rules.test.mjs` against the Firestore emulator (firebase-tools 13.35, 17 Dec 2026).

Difference from the live file, in full:

```diff
+    function me() {
+      return get(/databases/$(database)/documents/users/$(request.auth.uid)).data;
+    }
+    function isAssignedTeacher(data) {
+      return signedIn() && me().role == 'teacher'
+        && data.orgId == me().orgId
+        && data.teacherIds.hasAny([request.auth.uid]);
+    }
     students, lessons, history:
-      allow read: if isTutor() || isMine(resource.data);
+      allow read: if isTutor() || isAssignedTeacher(resource.data) || isMine(resource.data);
```

(`isTutor()` is rewritten to use `me()`; it means the same thing.) Writes, notifications, push
subscriptions, `config` and `users` are unchanged. A teacher reads only their own profile, because the
existing `users` rule only opens other profiles to `isTutor()`.

### 5.1 What the tests prove

| Group | Checks | Result with the new file | Live file | Old (11 Dec) file |
|---|---|---|---|---|
| A. The current app keeps working (owner + student queries copied from `data.js`, push, notifications) | A1–A4 | pass | pass | **A1, A2, A3 fail** |
| B. Teacher isolation (own students only, shared student, wider queries refused, other org refused, removal takes effect at once, no profile = nothing) | B1–B8 | pass | B1–B4, B7 fail (no teacher role yet; expected) | B1–B4, B7 fail (it reads role from claims, which this suite does not set) |

This suite runs without sign-in claims, so on its own it can't show *why* the old file fails A1–A3.
`tests/old-proposal.test.mjs` re-runs those cases with claims set exactly as the 11 Dec plan intended;
the failures remain. See `VERIFICATION.md`.
| C. What stays closed (no client writes, profiles, payments, push keys, other students) | C1–C4 | pass | pass | C2 fails |

The A checks are the ones that matter for a safe deploy. They show the new file accepts every query
today's app sends.

### 5.2 Phase 4 change (later, not now)

Once every device runs the new client (section 12), the owner is limited to their org:

```diff
-    function isTutor() { return signedIn() && me().role == 'tutor'; }
+    function isTutor() { return signedIn() && me().role == 'tutor'; }        // keep for users/{uid}
+    function isOrgTutor(data) { return isTutor() && data.orgId == me().orgId; }
     students, lessons, history:
-      allow read: if isTutor() || ...
+      allow read: if isOrgTutor(resource.data) || ...
```

Before that change, add owner-shape checks with the `orgId` filter to the test suite, and update check A1
to expect the *old* owner queries to fail.

---

## 6. Client changes (`public/js`)

### 6.1 `data.js`: queries by role

The functions take a `who` object, `{ role, uid, orgId }`, instead of the `isTutor` boolean.

| Function | Owner (`tutor`) | Teacher |
|---|---|---|
| `watchStudents` | unchanged until Phase 4 | `where(orgId ==) + where(teacherIds array-contains uid) + orderBy(name)` |
| `watchLessons` | unchanged until Phase 4 | the same two filters + `start` range + `orderBy(start)` |
| `watchLessonsByStatus` | unchanged until Phase 4 | the same two filters + `where(status ==)` |
| `fetchLessonsRange` | unchanged until Phase 4 | the same two filters + `start` range |
| `fetchScheduledForStudent` | unchanged until Phase 4 | the same two filters + `student ==` + `status ==` + `orderBy(start)` |
| `watchPackageStarts` | unchanged until Phase 4 | the same two filters + `type in [...]` |
| `historyForStudent` | unchanged until Phase 4 | the same two filters + `student ==` + `orderBy(createdAt desc)` |
| student functions, notifications, push | unchanged | unchanged |

Every teacher shape above is exercised in tests B1–B3. Write the two filters in **one helper**
(`scope(who)` returning the `where` clauses), so no teacher query can be written without them.

### 6.2 Other client files

| File | Change |
|---|---|
| `api.js:137` `loadProfile` | also return `orgId` from the profile (`users/{uid}` or `/api/me`) |
| `app.js:107` | `role === "tutor" \|\| role === "teacher"` → staff screen, passing the role |
| `views_common.js:10` | badge: "Tutor" / "Teacher" / "Student" |
| `views_tutor.js` | role-aware: see section 10 |
| `views_student.js` | optional: show the teacher's name |
| `sw.js` | bump `CACHE` from `lesson-app-v2` to `lesson-app-v3` so devices take the new app promptly |
| `offline-cache.js` / `views_common.js:38` | no change: `clearOfflineData()` already clears the `tutor` and `student` caches on logout |

What happens if a teacher opens an **old cached app** (a teacher account created before their device
updated): `app.js:107` sends anyone who isn't `tutor` to the student screen, and the student queries
(`user == uid`) return nothing. They see an empty student screen, not data [code + emulator A2/C4].
That's safe, just confusing; it's one more reason to create teacher accounts only in Phase 3.

---

## 7. Indexes

File: `firestore.indexes.proposed.json`: the 6 live indexes plus 6 for teachers:

| Collection | Fields |
|---|---|
| students | `orgId ↑`, `teacherIds (array)`, `name ↑` |
| lessons | `orgId ↑`, `teacherIds (array)`, `start ↑` |
| lessons | `orgId ↑`, `teacherIds (array)`, `status ↑` |
| lessons | `orgId ↑`, `teacherIds (array)`, `student ↑`, `status ↑`, `start ↑` |
| history | `orgId ↑`, `teacherIds (array)`, `type ↑` |
| history | `orgId ↑`, `teacherIds (array)`, `student ↑`, `createdAt ↓` |

**[unverified]** The emulator does not enforce indexes, so these are the expected definitions, not
tested ones. Deploy them in Phase 0, then run each teacher query once against production with a test
teacher in Phase 3. Firestore's error message names any missing index exactly.

Phase 4 (owner org filter) needs 6 more owner-shaped indexes (`orgId` in place of `teacherIds`). Not
needed before then.

---

## 8. API changes (`functions/index.js`)

### 8.1 Who is calling

`authUser()` (`index.js:819`) already reads the profile; add `orgId` to what it returns. Then:

```js
// owner: unchanged name and behaviour
async function requireTutor(req, res)   // role === "tutor"
// new
async function requireStaff(req, res)   // role === "tutor" || role === "teacher"
function canSeeStudent(user, student)   // tutor: same org (once orgs are enforced); teacher: student.teacherIds includes uid
async function requireStudentAccess(req, res, studentId)   // requireStaff + getStudent + canSeeStudent, else 403/404
function canActOnLesson(user, lesson, student, group)     // tutor: yes; group lesson: group.teachers has uid;
                                                          // individual: student.teachers or active cover has uid
```

Answer **404, not 403**, for a student the teacher may not see, so ids can't be probed.

**Lesson actions are checked per lesson, not per student** (D9). This matters because the individual-lesson
endpoints accept group lessons too [code, 17 Dec]:
- `POST /students/:id/lesson-done` takes any lesson of the student, and **without a `lessonId` it picks the
  student's next scheduled lesson, group or not** (`index.js:1394–1402`). For a teacher, that fallback
  must pick the next lesson the teacher may act on, or answer "no lesson of yours to mark".
- `PATCH /lessons/:id` (`index.js:1598`), `POST /lessons/:id/undo-done` and `/decision` do not look at
  `lesson.group` either. Each calls `canActOnLesson`.
- `POST /day/done` and `/day/undo` act only on that day's lessons that pass `canActOnLesson`.
- `/group-lessons/*` act on groups whose `teachers` include the caller.

### 8.2 What a teacher may do (D7, decided 17 Dec 2026)

Rule of thumb: **a teacher runs the lessons of their own students; the owner runs money, packages,
accounts and the timetable of the school.**

| Teacher may (own students / own groups only) | Endpoints |
|---|---|
| See student details | `GET /students/:id` |
| Mark done / undo | `POST /students/:id/lesson-done`, `POST /lessons/:id/undo-done`, `POST /day/done`, `POST /day/undo` (only their lessons that day) |
| Lesson note, cancel, restore, move | `PATCH /lessons/:id` |
| Add an extra lesson | `POST /lessons` |
| Answer a reschedule request | `POST /lessons/:id/decision` |
| Group lessons: done, undo, note, cancel, restore | `POST /group-lessons/done`, `/undo`, `PATCH /group-lessons` (groups they teach) |
| Group posts | `GET/POST/DELETE /groups/:id/posts` (groups they teach) |
| Materials and call link | `POST/DELETE /students/:id/materials…`, `POST /students/:id/link` |
| Message the student | `POST /students/:id/notify` |
| See their groups | `GET /groups` (filtered to groups they teach or that contain their students) |
| Read settings | `GET /settings` (already open to everyone) |

| Owner only (teacher gets 403) | Endpoints |
|---|---|
| Students: create, edit (package, slots, teachers), delete, archive, invite, reset password | `POST/PATCH/DELETE /students…`, `/invite`, `/reset-password` |
| Packages and money | `/students/:id/package`, `/adjust`, `/payment`, `/payments…`, `/groups/:id/package`, `/export`, `/referrals` |
| Delete a lesson (as opposed to cancel) | `DELETE /lessons/:id`, `DELETE /group-lessons` |
| Groups: create, edit, members, delete | `POST/PATCH/DELETE /groups…` |
| School holidays | `/schedule/skip-date`, `/restore-date` |
| Staff and settings | `/tutors…`, `POST /settings/currency`, `POST /settings/timezone` |
| Run the scheduler by hand | `POST /scheduler/run` (`index.js:964`) |

Endpoints for students (`/lessons/:id/request`, `/withdraw`, `/absent`, `/my/*`, `/me/message`) are
unchanged. A teacher calling them gets nothing useful [code]: `/my/*` and `/me/message` look up the
caller's own student record (`where("user","==",uid)`), which a teacher does not have, and
`/request`, `/withdraw`, `/absent` refuse anyone who is neither the lesson's student nor a `tutor`
(`index.js:1695, 1730, 2291`).

**Coverage check, done 17 Dec 2026.** All 65 routes in `functions/index.js` were listed with their
guard. Each of the 49 `requireTutor` routes is in one of the two tables above. The 10 `requireUser`
routes are the student endpoints, `/me`, `/push/test` and `GET /settings`. The 6 routes without a guard
(`/health`, `GET/POST /bootstrap`, `/push/public-key`, `GET/POST /invite/:token…`) are reachable
before sign-in and are not affected. Two routes appear twice (`/my/referral`, `/referrals`); see
section 13.

**Client consequence found by the check:** the staff screen POSTs the device's time zone to
`/settings/timezone` on every start (`views_tutor.js:50–53`), and that setting is school-wide. A
teacher's start must skip this call; otherwise it gets a silent 403 today and, if the route were ever
opened to staff, a teacher in another time zone would move every lesson reminder. The same flaw already
exists with two co-owners in different time zones. Recommended: send it only when no time zone is set
yet, and change it only from Settings.

### 8.3 Stamping

- One function `accessFor(student)` returns `{ orgId, teacherIds }`. `generateForStudent` (`:387`),
  `generateForGroup` (`:654`), `POST /lessons` (`:1576`) and `addHistory` (`:259`) spread it into every
  new document.
- `POST /students` and invite sign-up (`:1010`) set `orgId`, `teachers`, `teacherIds`.
- `addPayment`, groups, group posts, referrals: add `orgId`. **Skips are not stamped by the server**
  (`addSkip` and the skip-date paths only have a student id; stamping would cost an extra read per skip).
  The rules never read skips, so `orgId` there matters only for SaaS export; re-run the backfill before Phase 4.
- `restampStudent(id)` (section 4.2) after every change to who may see a student.

### 8.4 Staff accounts

- `POST /tutors` creates `role: "teacher"` with the owner's `orgId` (today it creates a co-owner).
- `DELETE /tutors/:uid`: must accept `role: "teacher"` (today it answers 404 for anyone who is not a
  `tutor`, `index.js:2656`, so converted or new teachers could not be removed). It removes the uid from every student's `teachers` and from every group, restamps,
  then deletes the account. Refuse to delete the last owner.
- `GET /tutors` → all staff of the org, with role.
- Queries `where("role","==","tutor")` at `index.js:237, 890, 904, 2622, 2672` need review: bootstrap
  still means "is there an owner?"; `notifyTutors` is replaced (section 9).

### 8.5 Scheduler

`runScheduler()` (`index.js:784`) already runs every 5 minutes. Add one step at the start: expire cover
entries whose `until` has passed and restamp those students (section 11).

### 8.6 Phase 2 server: as built (17 Dec 2026)

Built as planned in 8.1–8.5, with these additions found while building:

1. **Clash checks per teacher.** The old checks treated the whole school as one person, so with several
   teachers they would warn on every parallel lesson. Two lessons now clash only when they share a teacher;
   a student or group with nobody assigned counts as the owner's, so with no teachers assigned the
   behaviour is exactly as before.
2. **Upcoming-lessons heads-up for teachers.** The owner still gets the full list; each teacher gets only
   the lessons they act on (group lesson → group teachers; individual → own teachers and active cover).
3. **`GET /groups` for a teacher** lists groups they teach or that contain a student they can see.
   Classmates they cannot see appear by name only (`limited: true`); nobody but the owner gets `unpaid`.
4. **`DELETE /tutors/:uid`** accepts teachers and removes the uid from every student's `teachers`/`cover`
   and every group's `teachers`, then restamps.
5. **Not changed:** the group call link stays owner-only (8.2). Possible follow-up if group teachers need it.

6. **Lesson edit and "already counted".** The lesson form always sent the flag, so every teacher edit
   would have been refused. The server now refuses only a change to it; the client hides it from teachers.

The client side (sections 6 and 10) is built too; see `RUNBOOK-phase2.md` for deploy order, checks and
behaviour changes (notably: the time zone is sent only when none is set yet).

Tested on the emulators: `functions/test/phase2.test.js` (20 tests; 33 with Phase 0). A mutation check
(each rule broken in turn: visibility, per-lesson action, notification targeting, clash scoping, cover
expiry) made at least one test fail every time.

---

## 9. Notifications

Replace `notifyTutors(opts)` with `notifyStaff(student, opts, { owner })`: the student's `teacherIds`,
plus the owner when `owner` is true.

| Event (call site) | Teachers of the student | Owner |
|---|---|---|
| Reschedule request (`:1712`), withdrawn (`:1738`) | yes | yes |
| Absence notice (`:2298`) | yes | yes |
| Student message (`:2394`) | yes | yes |
| Package running out (`:728`) | yes | yes |
| Referral (`:1886`) | no | yes |
| Upcoming-lessons summary (`:776`) | each teacher gets a summary of **their** lessons | the whole school |

Correction (checked 17 Dec): `tutorSummary` (`index.js:738`) is **not** a digest. It is a heads-up
("N lessons coming up") sent when the next lesson is less than 2 hours away, listing the lessons of the
next 12 hours. It can fire several times a day. What the owner does **not** get today is one message
per lesson marked done: marking done notifies only the student (`index.js:1325`). So the 11 Dec worry
("200 notifications a week to the owner") does not apply to the current code, and a daily digest is not
needed to prevent it. With teachers, the owner's volume is set by the table above (requests, absences,
messages, package alerts). Splitting the heads-up per teacher is the only required change. Build a digest
only if the owner later finds that volume too high.

---

## 10. Staff screen for a teacher (`views_tutor.js`)

Pass the role into `renderTutor`. For a teacher:

- **Hide**: payments loading (`views_tutor.js:130`, the call would get 403), income and "Not paid"
  badges (`:592, :754, :2052`), Reports money block (`:1122–1140`), export (`:1182`), referrals
  (`:1216`), currency setting, staff management (`:1883–1938`), student create/edit/delete, package and
  payment buttons, group create/edit, skip-date.
- **Keep**: students list, schedule (today/week/month), done/undo, notes, requests, groups they teach,
  materials, messages.
- **New, owner only**: a "Teachers" picker in the student form, a "Teacher" picker in the group form,
  and staff list text: "Each teacher sees only their own students."
- **Empty state** for a teacher with no students: "No students are assigned to you yet."

Hiding is presentation only; the API refuses these actions in any case (section 8).

---

## 11. Cover teachers (D10, decided 17 Dec 2026: data now, screen later; screen built 17 Dec 2026)

`students/{id}.cover = [{ uid, until }]`, set by the owner. While `until` is in the future, the uid is
part of `teacherIds` (section 4.1), so the cover teacher sees exactly that student. The scheduler
removes expired entries within an hour (the hourly part of the scheduler, since the merge with the live code on 17 Dec 2026) and restamps. Server actions check the end date themselves, so the substitute cannot act after it; only reading through the database can last up to that hour.

**Built in Phase 2:** the `cover` field, its place in `accessFor`, `canActOnLesson` honouring active
cover (individual lessons only; group lessons stay with the group's teachers, section 4.4), and the
expiry step in the scheduler.

**Not built yet:** any screen or endpoint to set cover. An endpoint with no screen would be untested
surface that nobody uses, so it waits for the screen. Until then, `cover` stays empty for every student
and changes nothing.

**If a substitute is needed before the screen exists:** add the substitute to the student's **Teachers**
in the student form (D6), and remove them when the regular teacher is back. The effect is the same
except that nothing expires on its own. Put a reminder in your calendar.

**Built (17 Dec 2026):** owner-only `POST /students/:id/cover` (replaces the list; checks each entry:
staff of the same org, not already the student's teacher, ends in the future and within 90 days, at
most 5; then `restampStudent`; tells each new cover teacher once). In the app: a **Cover** section in
the student's **Details** (who + last day, "End now"), and badges on the student card ("Cover: Anna
until …", or "You cover until …" for the substitute). It sits in Details rather than the student
form, as first planned, because it is a day-to-day action with its own save, separate from package and
timetable edits.

The 90-day limit is a choice, not a requirement: longer than that, the person is really one of the
student's teachers.

**Cover for all of one teacher's students** (built 17 Dec 2026): Settings → Staff accounts → **Cover…**
next to the absent person. Owner-only `POST /tutors/:uid/cover` with `{ by, until }` adds or extends
cover on every non-archived student whose own teachers include them, with the same checks as single
cover; `{ by, end: true }` ends it. Students the substitute already teaches, or that already have 5 cover
teachers, are skipped and reported. The substitute gets one notification listing the students.
(Until group cover was built, the same day, groups were listed here but not covered.)

**Group cover** (built 17 Dec 2026): `groups/{id}.cover = [{ uid, until }]`, same shape and limits as
a student's. While an entry is active the uid counts as one of the group's teachers everywhere section
4.4 asks "who teaches this group": acting on its lessons (`teachesGroup`), the members' `teacherIds`
(so the substitute sees the members and their lessons), the upcoming-lessons summary, and the clash
check for one-off lessons. The weekly-time clash check still uses permanent teachers only, as for
student cover: cover is temporary and does not own a weekly time. Owner-only `POST /groups/:id/cover`
replaces the list (refuses someone who already teaches the group), restamps the members, and tells
each new substitute once. The scheduler removes expired group cover and restamps the members before it
makes new lessons; removing a staff account takes them off every group's cover too. In the app: a
**Cover** section in the group's **Details** and a cover badge on the group card. **Cover for all of
one teacher's students** now also covers every non-archived group whose teachers include the absent
person, with the same skip rules; the response lists the changed groups and the single notification
counts students and groups.

**Review fixes (17 Dec 2026):**
- Expired cover (student or group) is removed only *after* the restamp succeeds, so a failed restamp
  is retried on the next run instead of leaving the substitute in `teacherIds`.
- Cover made by "Cover all" carries `for: <absent uid>`. Ending it also finds entries on students and
  groups the absent teacher has since left, or that were archived; the dialog lists those too. Editing
  a cover list keeps the mark on entries that stay. Cover made for another absence is not touched.
- An existing cover entry for someone who has since become a permanent teacher is dropped quietly
  when the list is saved, instead of refusing the whole list. A *new* entry for a permanent teacher is
  still refused.

What a group substitute does *not* get: the members' individual lessons (those stay with each
student's own teachers and cover), their links and materials (`teachesStudent`), or the group's call
link (owner only, as for the group's own teachers).

**Start date (added 18 Dec 2026).** A cover entry may carry `from` (the start of the chosen day), for
an absence known in advance. Student, group and "Cover all" forms have a "Starting on" field; today
means straight away, and no `from` is stored for a start that is not ahead.
- `activeCover` counts an entry only from `from` on; `liveCover` (not ended, started or not) is what is
  kept on the record and what the app sends back when the list is edited, so a planned entry is never
  dropped by an edit.
- Limits: the start can be at most 90 days ahead, and the cover lasts at most 90 days from its start.
- The hourly scheduler restamps a student (or a group's members) when an entry's start has come and the
  cover teacher is not yet in `teacherIds`, so access begins within an hour of midnight that day.
- The cover teacher is told when the cover is saved ("From … until …"), and again on the start day:
  the hourly scheduler sends "Your cover starts today" once per cover teacher and start date, listing
  every student and group it covers. It waits until 7 am in the school's time zone so nobody is woken
  at midnight, and only for a start in the last 24 hours. Clash checks count cover only once it has
  started.

---

## 11b. Merged with the live code (17 Dec 2026)

Production had moved on from the code this plan started from: branch `claude/laughing-babbage-u4snyz`
(deployed 17 Dec 06:08 UTC) keeps tutor notes and phone numbers in `studentPrivate`, changes lesson
counts inside transactions, cancels an archived student's lessons, splits the scheduler into a
5-minute part (reminders, summaries) and an hourly part (weekly lessons, package alerts), and runs the
functions in `me-central1`. It was merged into this branch. What that means for multi-teacher:

- **Teachers get no notes or phone numbers.** `studentPrivate` is owner-only in the rules, and the API
  blanks both fields for teachers. (Before the merge a teacher could read both on the student record.)
  If teachers need the phone, that is a separate change: a teacher-readable field or an API route.
- History lines written inside the new transactions carry `orgId` and `teacherIds`.
- Clash checks on reschedule requests and approvals use the student's teachers and cover.
- Cover expiry runs in the hourly part (section 11).
- One more index: lessons `orgId, teacherIds, status, updatedAt` (the teacher's done-lessons query).

## 12. Rollout

Each phase is deployable and reversible on its own.

**Phase 0: data (nothing visible changes)**
0. **Name the owner (D8).** List `users` with `role == "tutor"`. Every one except you will become a
   `teacher` in Phase 3 (D8). The backfill takes **your uid as an explicit parameter**, and refuses to run if
   that uid is not a `tutor`. It does not guess. `config/tutor` records the email of the first account
   (`index.js:915`), which is a useful cross-check but not proof: that account may have been deleted since.
   The backfill does **not** change anyone's role.
1. Deploy the new indexes (section 7). Wait until they show *Enabled*.
2. Deploy server code that **stamps** the new fields on new documents (section 8.3) but changes no
   permissions.
3. Run the backfill: a one-off admin script, idempotent, safe to re-run.
   - create `orgs/{orgId}`; set `orgId` on every user;
   - every student: `orgId`, `teachers: []` and `cover: []` where missing (existing lists kept), `teacherIds` computed;
   - every lesson and history entry: `orgId` and the student's `teacherIds`;
   - groups: `orgId`, `teachers: []` where missing; payments, skips, posts, referrals: `orgId`.
   - **Built 17 Dec:** `functions/scripts/backfill-org.js`. Dry run by default; `--apply` to write.
     Tested in `functions/test/phase0.test.js`.
   - At the end it reports counts of documents still missing `orgId` or `teacherIds`. That count must be 0.
   - Roles stay as they are. Converting the extra tutors now would cut them off at once: the app still
     running in Phase 0 sends anyone who is not `tutor` to the student screen (`app.js:107`), and the
     server refuses them every staff action (`requireTutor`, `index.js:866`).
4. Rollback: nothing to undo. Extra fields are ignored by the current app.

**Phase 1: rules**
5. Run `tests/` against `firestore.rules.proposed` (16/16) and diff it against the *live* rules once
   more (someone may have changed them in the console).
6. Deploy the rules. Check on a real phone: owner app, a student app, push "Test notification".
7. Rollback: redeploy `firestore.rules` from this repo.

**Phase 2: server permissions and new client, together**
8. Server: `requireStaff`, per-endpoint checks (section 8.2), `notifyStaff`, staff accounts as
   `teacher`, restamping, cover expiry.
9. Client: sections 6 and 10, `sw.js` cache `v3`.
10. Deploy functions first, then hosting. The owner experience must be unchanged.

**Phase 3: first real teacher, then convert the existing tutors (D8)**
11. Create one teacher via Staff → Add. Assign two students. On the teacher's phone, check every item in
    section 14 by hand.
12. For each existing extra tutor, one at a time:
    a. tell them first: from now on they see only their own students, no payments, no export, no staff settings;
    b. assign their students (student form → Teachers) and the groups they teach. While they are still a
       `tutor`, this changes nothing for them;
    c. change their role to `teacher` and their `orgId` to yours with `functions/scripts/set-role.js`
       (`users/{uid}` is server-only; a script, not an app button, so a co-tutor can't demote the owner).
       Rules and server read the role on every request, so the change applies at once; no sign-out is
       needed [emulator B7, phase3 test 1]. An app already open must be reopened to switch screens;
    d. on their phone: they see exactly their students (section 14, checks 4–6).
    Steps, commands and checks: `RUNBOOK-phase3.md`.
    Rollback for one person: set the role back to `tutor`.
13. Then add new staff.

**Phase 4: owner limited to org (only when you start on SaaS)**
13. Owner queries get the `orgId` filter, plus the owner-shaped indexes and the rule change in
    section 5.2. Wait until old cached clients are gone; a check on the `X-Client-Version` header, or two
    weeks, is a reasonable proxy [assumption].

---

## 13. Risks and remaining exposures

| Risk | Effect | Handling |
|---|---|---|
| Teacher can see `unpaid: true/false`, `phone`, `inviteEmail`, `inviteToken` on their own students in the browser's dev tools | Rules cannot hide single fields. No amounts are exposed. The invite token exists only until the student registers; registration clears it (`index.js:1042`). Until then, anyone holding it can create that student's login with any email (`index.js:1024–1048`) and use the app as that student; the real student then sees "This invite has already been used" | Accept `unpaid` and `phone` (teachers need the phone). Invite token: **low risk**, because the teacher already sees that student's data and misuse becomes visible at once. Optional: move tokens to a server-only `invites/{token}` collection (`index.js:978–1050, 1276–1282`) |
| Group lessons carry `groupMembers` names (`index.js:521, 642`) | A teacher sees classmates' names on a group lesson | Same as students today; accept |
| Restamp misses a path | A teacher loses or keeps access wrongly | All writers go through `accessFor` / `restampStudent`; the backfill report (step 3) can be re-run as a nightly check |
| `watchLessonsByStatus("done")` has no date limit (`data.js:41`) | Reads every done lesson ever, on every tutor start. Cost grows forever | Unrelated to this plan; flagged. Add a date bound when touching `data.js` |
| `get()` read cost | ~1 extra read per listener/query evaluation | Check billing after Phase 1 (section 3) |
| Duplicate routes `GET /my/referral` and `GET /referrals` (`index.js:1056/1091`, `1067/1102`) | Express uses the first. The two copies are identical (checked), so this is dead code, not a bug | Unrelated; remove when editing that area |

---

## 14. Acceptance checks

**Automated (run before every rules deploy):** `tests/rules.test.mjs`, 16 checks (section 5.1).

**By hand, Phase 1:**
1. Owner: students, schedule, reports, payments all load as before.
2. Student: lessons, history, notifications load; a reschedule request reaches the owner.
3. Push "Test notification" arrives on both.

**By hand, Phase 3 (teacher phone + owner phone):**
4. Teacher sees exactly their assigned students, in students, schedule, groups and search.
5. Teacher sees no payments, prices, "Not paid" badges, export or staff settings.
6. `GET /api/students/<another teacher's student id>` with the teacher's token returns 404.
7. Teacher marks a lesson done: the student's lessons left drop by one, history gets an entry, the student is notified.
8. A student of teacher A sends a reschedule request: A and the owner get it, teacher B does not.
9. Owner removes the teacher from a student: the student disappears from the teacher's open app within seconds.
10. Cover: owner adds cover in Details; the substitute sees the student at once and can mark their individual lesson done; "End now" removes the student from the substitute's open app. The automatic end (within an hour of the last day) is covered by the automated tests; the screen only offers whole days.
11. Teacher logs out: `localStorage` has no `lesson-app-cache-tutor`.

---

## 15. Decisions (all main decisions made 17 Dec 2026)

1. ~~**D7: teacher permissions.**~~ **Decided 17 Dec 2026:** the tables in 8.2 as proposed. Teachers
   may move and add lessons for their own students.
2. ~~**D8: existing extra "tutor" accounts.**~~ **Decided 17 Dec 2026:** convert all of them to
   `teacher`, one at a time in Phase 3 (section 12, step 12), after their students are assigned.
3. ~~**D9: groups taught by a set teacher.**~~ **Decided 17 Dec 2026:** yes, chosen on each group; acting on a lesson is checked per lesson (4.4, 8.1).
4. ~~**D10: cover.**~~ **Decided 17 Dec 2026:** data, access and expiry in Phase 2; screen later (section 11).
5. **Invite tokens off the student document** (section 13). Low risk (checked 17 Dec). Optional; do it only if Phase 2 has room.

---

## 16. SaaS later: what this leaves ready

Already in place after Phase 3: `orgId` on every document, an `orgs` collection, teacher rules that
check the org, and a server that resolves the caller's org on every request. Still to do: Phase 4
(owner org filter), signup that creates an org, `bootstrap` per org instead of global (`index.js:889`),
currency and timezone per org (`config/app` today), billing, and the legal work for holding minors' data.
Possibly custom claims (section 3).

---

## Appendix: files in this folder

| File | What |
|---|---|
| `PLAN.md` | this plan |
| `firestore.rules.proposed` | Phase 1 rules; tested |
| `firestore.indexes.proposed.json` | live indexes + 6 teacher indexes; not tested (emulator ignores indexes) |
| `tests/rules.test.mjs` | 16 emulator checks; `RULES_FILE=…` runs them against another rules file |
| `tests/README.md`, `tests/package.json`, `tests/firebase.json` | how to run them |

---

## 13. Teacher pay (18 Dec 2026)

Decided with the owner: hourly rates set by the owner; a teacher is paid for lessons marked done
(and, once it exists, a student no-show); the teacher paid is whoever marks the lesson done; a group
lesson is paid once per session at a separate group rate.

- **Rates.** `users/{uid}.payRate` and `groupPayRate` (per hour, school currency, empty = not set),
  plus `payRates: [{ from, rate, groupRate }]`. A change applies from its date; lessons before the first
  rate use the first rate. Set in Settings → Staff accounts → Pay rates (`POST /tutors/:uid/pay`, owner
  only). Only the owner and the person can read a `users` record, so teachers never see each other's rates.
- **Who taught.** Marking a lesson done stores `lessons.taughtBy`. A teacher marking: that teacher. The
  owner marking: a running cover teacher, else the only teacher, else the owner if nobody is assigned,
  else `""` (undecided). The owner may name someone (`taughtBy` on lesson-done, group-lessons/done and
  `PATCH /lessons`). Undo removes it. Lessons marked before this change have no `taughtBy`; the report
  uses the student's or group's only teacher, or the owner if none, else lists them as undecided.
- **Report.** `GET /pay?month=YYYY-MM` (school time zone): per staff member, lessons, group sessions,
  hours, amount and each line. A group session (one record per member) counts once. Owner gets all
  staff and the undecided lessons, which they settle with `POST /pay/taught-by`; a teacher gets only
  their own. Shown in Money (owner, "Teacher pay") and Report (teacher, "Your pay").
- **Not included:** recording that pay was handed over, and exporting pay. A lesson with no rate at the
  time counts in hours but not in the amount ("without rate").

**Student no-show (18 Dec 2026).** Decided: a no-show uses a lesson from the package. Stored as
`status: "done"` with `noShow: true`, so package counting, undo, the scheduler, exports of done lessons
and pay all treat it as done. A "No-show" button sits next to every Done button (individual lessons and
each group member); `lesson-done` takes `noShow: true`; the lesson form has "no-show" as a status; undo
or any status other than done removes it. The student sees "Missed (counted)" and a notice. The monthly
report gets a No-show column, and "Missed" is renamed "Not marked" (lessons past and never marked).

**Late cancellation (18 Dec 2026).** Decided: cut-off 12 hours (Settings, 0 = off, `config/app.lateCancelHours`).
A student's cancel request inside the cut-off is stored with `requestLate: true`; the student is warned in
the form. Approving it records the lesson as done with `noShow` and `lateCancel` (lesson used, teacher paid,
"Late cancel" label); "Waive: keep credit" cancels it as before (`lateWaived: true`). An empty package
refuses the late approval and suggests waiving. Groups: students cannot cancel; "I can't attend" now says
the lesson still counts, and "Done for all" records those members as no-shows. A whole-group move keeps
everyone's credit (unchanged). Not covered: a late *move* request, and staff cancelling directly (staff
choose: Cancel keeps the credit, No-show uses it).

**Profit per month (18 Dec 2026).** Owner only, in Money under the monthly report (`GET /pay` returns
`profit`; teachers get `null` and never see prices). Earned = each lesson record used that month (done,
no-show, late cancel; a group session counts each member's record) valued at that student's amount ÷ size
from their latest package with a price created before the lesson (the earliest if none is older), paid or
not. Free packages are ignored; a student with no priced package counts as 0 and is reported. Profit =
earned − teacher pay, overall and per teacher (by who taught). Cash in = packages marked paid that month,
shown alongside because it can cover other months. Limits: an estimate, not accounting; owner's own
lessons show pay 0 unless the owner sets a rate for themself.

**Recording teacher pay (18 Dec 2026).** Owner records a month as paid per teacher (Money → Teacher pay →
open a teacher → Record payment: amount, prefilled with the month's pay and editable, plus an optional
note). Stored server-only in `payouts/{uid}_{YYYY-MM}` (`amount`, `note`, `paidAt`, `paidBy`, `orgId`; no
client rules, so clients cannot read it directly). `POST /pay/paid` records or replaces it and notifies the
teacher; `POST /pay/unpaid` removes it; both owner only and org-checked. `GET /pay` attaches `payout` to
each row (a teacher gets only their own). The month is not locked: lessons marked afterwards change the
amount, and the screen shows "Paid X · Y more due". "Download pay" (owner: everyone; teacher: "Download
my pay") gives one CSV row per paid lesson, then each teacher's total and the recorded payment.

**Teacher time off (18 Dec 2026).** Decided: teacher asks, owner approves; one substitute suggested, ranked;
nothing is cancelled automatically. `timeOff/{id}` (`uid`, `orgId`, `firstDay`/`lastDay` as school-time
days, `from`/`until` = start of the first day to start of the day after the last, `note`, `status` pending
/ approved / declined / withdrawn / cancelled, `coverBy`). Server-only collection (no client rules).
Routes: `POST /time-off` (teacher: for themself, pending, owners notified with the lesson count; owner:
for any staff of the school, approved, that person notified; up to a year ahead, at most 90 days, no
overlap with their own pending/approved time off), `GET /time-off` (owner: all current and coming, with
the affected lessons, how many are uncovered, and suggestions; teacher: their own, no suggestions),
`POST /time-off/:id/decide`, `/cancel` (teacher withdraws while pending; owner cancels any; cover already
set stays), `/cover` (approved only; runs cover-all, now the shared `coverAll()`, for exactly
from–until). Affected lessons = scheduled lessons in the period of the teacher's own students and groups;
covered = cover running at the lesson's start from someone else, or the student has another own
teacher. Ranking: not away at the same time, then fewest clashes with those lessons, then fewest own
lessons in the period. Hourly: approved time off starting within 2 days with uncovered lessons warns
the owners once. Limit: a student or group holds one cover entry per substitute, so time-off cover by
someone already covering a different period replaces that entry (existing cover-all behaviour).

**Changing who taught (18 Dec 2026).** Every line in the owner's Teacher pay has "Change": the owner
picks any staff member of the school and the lesson (or every member's record of a group session)
moves to that teacher's pay (`POST /pay/taught-by`, owner only, done lessons only). The teacher who
loses the lesson and the one who gets it are notified (not the owner, and nobody when nothing changes).
Lessons from before "who taught" was recorded have no previous teacher stored, so only the new one is
told. A month already recorded as paid is not locked: its badge shows the difference.

**Unmarked lesson reminders (18 Dec 2026).** Decided: teachers once, the next morning; owner summary
after 3 days. Hourly job, from 9 am school time (`unmarkedReminders`): lessons still "scheduled"
before today. Teachers: one notification (type `unmarked`, at most one a day) listing the lessons of
the previous two days not reminded about yet; each lesson (every member record of a group session) then
gets `markReminderAt` and is never reminded again. Lessons with an open student request are left out
(they wait for a decision). Responsible: cover running at the lesson's start, else the student's or
group's own teachers, else the owners. Owners: one summary a day of lessons unmarked for 3+ days (up
to 60 days back), per responsible teacher with the oldest date. Paused and archived students are
skipped. Note for the first deploy: older unmarked lessons are not sent to teachers, but appear in
the owner summary.

**Phone numbers for teachers (18 Dec 2026).** Decided: per teacher; own teachers and running cover only.
`users/{uid}.seePhones` (default off), set by the owner in Settings → Staff ("Phones: hidden/shown",
`POST /tutors/:uid/see-phones`, teachers of this school only; owners always see phones). `studentPrivate`
stays owner-only in the rules; a teacher who is switched on gets the phone, and only the phone, from
`GET /students/:id` (`phoneShared: true`) when they teach the student one-to-one or cover them right now
(`teachesStudent`). Group-only teachers never get it. The owner's notes are never sent to teachers. The
details screen shows "Not shared" when it is off.

**Group attendance (18 Dec 2026).** Group details → Attendance (owner and the group's teachers with
running cover; `GET /groups/:id/attendance?days=30|90|0`, default 90). From each member's record of
past sessions: done = there, done + noShow = missed ("told us" when `absentNotice` or `lateCancel`),
all records cancelled = cancelled session, still scheduled = not marked. Per student: there, missed,
told us, rate = there ÷ (there + missed); former members who have records are listed as "left". Per
period: lessons held, average students per lesson, cancelled, not marked, and the last 8 sessions with
who missed. Rates under 75% are highlighted (an arbitrary marker, not a rule).

**Group waiting list (18 Dec 2026).** Decided: students and enquiries; the owner is told, nobody is
added automatically. `groupWaitlist/{id}` (`groupId`, `orgId`, `studentId` or `name` + `contact`,
`note`, `createdAt`), server-only (no client rules): enquiries carry contact details and group records
are readable by teachers and students. Owner-only routes: `GET/POST /groups/:id/waitlist`,
`/waitlist/:entryId/remove`, `/waitlist/:entryId/add` (full groups refused; an enquiry is first made a
student through the normal New student form, prefilled, and its new id is sent). Adding a member
directly also takes them off that group's list. A place opening (member removed, student deleted, max
size raised) notifies the owners once per opening, naming who is first. The group card shows "N
waiting" to the owner; deleting a group or a student removes their entries. Order is first come, first
served; there is no reordering.

### Review fixes before the deploy (Dec 2026)

- Cover-all and time-off cover no longer replace cover the substitute already has for another
  period: an overlapping or touching entry is joined into one; a separate period is left as it is
  and the student or group is reported as skipped.
- Time off counts a group session once (not once per member) in its counts, warnings and the
  ranking of who could cover.
- Time off for an owner covers the owner's own students and groups (those with no teachers).
- Every hour, before ended cover is taken off, still-unmarked lessons of the last three days get
  `responsible` (the uids responsible at the lesson's start; [] = owners). Unmarked reminders use
  it, so a substitute is still reminded after the cover has ended. Moving a lesson clears it.
- Add time off: the owner must choose who is away (no default).
