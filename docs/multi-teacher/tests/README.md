# Rules tests

`rules.test.mjs` checks `../firestore.rules.proposed` against the Firestore emulator (16 checks).
It loads the rules itself, so the emulator only has to be running.

Needs Node 20+ and Java 11+ (checked with Node 22, Java 21, firebase-tools 13.35).

```bash
cd docs/multi-teacher/tests && npm install
```

```bash
npx firebase emulators:start --only firestore --project demo-multiteacher
```

In a second terminal, same folder:

```bash
npm test
```

Expected: `# pass 16`, `# fail 0`. The PERMISSION_DENIED lines in the output are the refusals
the tests expect; only `not ok` lines are failures.

To run the same checks against another rules file, for example the live one:

```bash
RULES_FILE=../../../firestore.rules npm test
```

With the live rules, checks B1, B2, B3, B4 and B7 fail (there is no teacher role yet) and everything
else passes. That is the evidence that the proposal adds the teacher path and changes nothing else that
the client uses.
