# Verification of the problems flagged on 17 Dec 2026

Every problem raised in the review of the 11 Dec plan, and every risk in `PLAN.md`, was re-checked.
Where possible it was tested against the Firestore emulator; otherwise it was traced in the code.

**How confirmed:**
- **[test]**: `tests/old-proposal.test.mjs`, run against the emulator with sign-in claims set exactly as
  the 11 Dec plan intended. Each test includes a control that shows the cause.
- **[code]**: traced in `functions/index.js` / `public/js`, with lines given.
- **[not verified]**: Firebase documentation could not be reached from this session (no network access to
  firebase.google.com; the Firebase docs tool needs a Firebase sign-in).

## A. Problems in the 11 Dec proposal

| # | Problem | Verdict | Evidence |
|---|---|---|---|
| 1 | Owner locked out after the Phase 1 rules deploy | **Confirmed** | P1: owner *with* correct claims is refused today's `students orderBy(name)` and `lessons status==done` queries; the same query with an `orgId` filter succeeds. Cause: the `inOrg()` check, not missing claims |
| 2 | Existing students locked out | **Confirmed** | P2: a student without a claim is refused their own data; with a `student` claim it works. The 11 Dec plan sets claims only for the owner (its §11 step 4) and teachers (step 11), never for students |
| 3 | Push subscriptions break | **Confirmed, and worse than stated** | P3. The rule `pushSubscriptions/{uid}/{device}` names 3 path segments; document paths always have an even number, so the rule can match no document at all. The app writes `pushSubscriptions/{uid}/devices/{id}` (`data.js:110`) |
| 4 | Teachers can read the push private key | **Confirmed** | P4: a teacher reads `config/vapid` and gets `privateKey`. The server stores the private key there (`index.js:176`) |
| 5 | The 11 Dec plan's own teacher queries are refused by its own rules | **Confirmed** | P5: `teacherIds array-contains` without `orgId` is refused; with `orgId` it works |
| 6 | Owner of another org can reach this org's users and notifications | **Confirmed** | P6: the owner of org B can move a teacher of org A to org B, create a `tutor` user in org A, and create and delete org A users' notifications |
| 7 | Teacher can change lesson status directly, skipping the server | **Confirmed** | P7: a teacher writes `status: "done"` and even `status: "anything"`. The server's done path also lowers lessons left, writes history and notifies the student (`markLessonDone`, `index.js:1309–1332`); a direct write does none of that |
| 8 | 11 Dec claim: `get()` in rules fails for queries over ~10 documents | **Confirmed false** | P8: with the new rules (which use `get()`), a teacher query and an owner query each return 150 documents |
| 9 | Groups store member ids, not objects | **Confirmed** | `array-contains student.id` at `index.js:665, 1226, 1241, 2365`; `members.concat([student.id])` at `:2042` |
| 10 | Teacher-editable fields `notes`, `scheduleNote`, `attended`, `feedback` don't exist | **Confirmed** | No occurrence in `functions/` or `public/js/` (only an unrelated local variable `notes`) |
| 11 | With claims, a removed teacher keeps access until the token expires | **Not verified** | Based on my understanding of Firebase; needs the docs (section C). It doesn't affect the new plan, which does not use claims |

## B. Risks listed in the new plan

| # | Risk | Verdict | Evidence |
|---|---|---|---|
| 12 | The staff screen sends the device time zone on every start, and it sets the school-wide time zone | **Confirmed** | `sendTimezone()` is called on every staff start (`views_tutor.js:111`); the server overwrites `config/app.timezone` with no condition (`index.js:951–962`) |
| 13 | Teacher on an old cached app sees an empty screen, not data | **Confirmed** | Routing sends non-`tutor` users to the student screen (`app.js:107`), which shows "No lessons linked yet" when there is no student record (`views_student.js:407–410`) |
| 14 | `unpaid`, `phone`, `inviteEmail`, `inviteToken` visible to the student's teacher | **Confirmed, but the invite-token risk was overstated** | Fields are on the student document (`index.js:1127–1152, 1282, 336`). The token is cleared at registration (`index.js:1042`), so it exists only for students who have not registered yet. Impact: the teacher could create that student's login and act as them; the real student would see "already used". Downgraded to low; moving tokens is now optional |
| 15 | `watchLessonsByStatus("done")` reads every done lesson ever | **Confirmed** | `data.js:41` has no date limit; the tutor screen subscribes at start (`views_tutor.js:84`) |
| 16 | Duplicate routes `/my/referral`, `/referrals` | **Confirmed, but harmless** | The two copies are identical; Express uses the first. Dead code, not a bug |
| 17 | `notifyTutors` sends to every tutor | **Confirmed** | `index.js:236–244` |
| 18 | "The owner already has a digest" (written in PLAN §9) | **Wrong; corrected in PLAN §9** | `tutorSummary` is an "N lessons coming up" heads-up before lessons, not a digest. And the owner never receives per-lesson-done messages today (`markLessonDone` notifies only the student), so the 11 Dec digest rationale did not apply |
| 19 | Every `requireTutor` route is covered by the §8.2 tables | **Confirmed** | 65 routes: 49 `requireTutor`, 10 `requireUser`, 6 without a guard |

## C. Still not verified (Firebase documentation unavailable here)

| Claim | Where it matters | How to check |
|---|---|---|
| Reads made by `get()` in rules are billed as document reads | Cost estimate, PLAN §3 | Firestore usage in the console for one day after Phase 1 |
| Rules limit document-access calls per request (10 for queries) and count repeated `get()` of the same document once | Background only; P8 shows the practical case works | Firebase docs: "Security rules conditions → access call limits" |
| Firestore rules don't reject an unexpired ID token after the user is removed | Only relevant if custom claims are adopted (SaaS phase) | Firebase docs: "Manage user sessions → detect ID token revocation in rules" |
| The 6 teacher indexes are correct | Phase 3 | Run each teacher query once in production (the emulator ignores indexes) |

To clear the first three: allow `firebase.google.com` in this session's network settings, or sign in to
the Firebase CLI so the Firebase docs tool works.
