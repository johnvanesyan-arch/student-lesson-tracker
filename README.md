# student-lesson-tracker
Student Lesson Tracker web app on Firebase (project `student-lesson-tracker-e42f5`):
`public/` is the website, `functions/` the server code (`api`, `scheduler`), `firestore.rules` the database rules.
How this copy was recovered from the live project: see `RECOVERY.md`.

## Checking changes locally

`tests/emulator-check.js` runs the server code against the local Firestore and Auth emulators
(project `demo-lesson-app`, never the live one). It checks that students cannot read the
tutor-only fields and that lesson counts stay right when requests arrive at the same moment.
Needs Java 11+.

```bash
(cd functions && npm ci)
npx firebase-tools@15 emulators:exec --config firebase.test.json --only firestore,auth --project demo-lesson-app "node tests/emulator-check.js"
```

The unit tests in `functions/test` (78 tests) need the emulators under the project `demo-phase0`.
Another project name makes every sign-in fail with `EMAIL_NOT_FOUND`:

```bash
npx firebase-tools@15 emulators:exec --config firebase.test.json --only firestore,auth --project demo-phase0 "cd functions && npm test"
```

The database rules tests (25 tests, plus a run against the live `firestore.rules`) are in
`docs/multi-teacher/tests`; see the README there.
