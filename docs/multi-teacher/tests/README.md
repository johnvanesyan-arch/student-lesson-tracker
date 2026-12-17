# Rules tests

- `rules.test.mjs` checks `../firestore.rules.proposed` against the Firestore emulator (16 checks).
- `old-proposal.test.mjs` re-checks the problems found in the 11 Dec proposal
  (`fixtures/old-proposal-2026-12-11.rules`) with sign-in claims set as that plan intended (8 checks).
  Each passes when the problem is real. See `../VERIFICATION.md`.

Both load their rules themselves, so the emulator only has to be running.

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

Expected: `# pass 24`, `# fail 0`. The PERMISSION_DENIED lines in the output are the refusals
the tests expect; only `not ok` lines are failures.

To run the same checks against another rules file, for example the live one:

```bash
RULES_FILE=../../../firestore.rules node --test rules.test.mjs
```

With the live rules, checks B1, B2, B3, B4 and B7 fail (there is no teacher role yet) and everything
else passes. That is the evidence that the proposal adds the teacher path and changes nothing else that
the client uses.
