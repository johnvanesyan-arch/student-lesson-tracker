# Rules tests

- `rules.test.mjs` checks `../firestore.rules.proposed` against the Firestore emulator (17 checks).
- `old-proposal.test.mjs` re-checks the problems found in the 11 Dec proposal
  (`fixtures/old-proposal-2026-12-11.rules`) with sign-in claims set as that plan intended (8 checks).
  Each passes when the problem is real. See `../VERIFICATION.md`.

Both load their rules themselves, so the emulator only has to be running.

Needs Node 20+ and Java 11+ (checked with Node 22, Java 21, firebase-tools 15).

```bash
cd docs/multi-teacher/tests && npm install
```

Start the emulator, run the tests and stop it again, all in one command (same folder):

```bash
npx -y firebase-tools@15 emulators:exec --only firestore --project demo-multiteacher "npm test"
```

Expected: `# tests 25`, `# pass 25`, `# fail 0`. The PERMISSION_DENIED lines in the output are the
refusals the tests expect; only `not ok` lines are failures.

`firebase.json` here names no rules file on purpose: the tests load their own, and firebase-tools 15
refuses to start when the rules file lies outside this folder.

To run the same checks against the live rules (`firestore.rules` at the repository root):

```bash
npx -y firebase-tools@15 emulators:exec --only firestore --project demo-multiteacher "RULES_FILE=../../../firestore.rules node --test rules.test.mjs"
```

Expected: `# tests 17`, `# pass 17`. The live rules are the proposal adopted on 17 Dec 2026 (the same
text apart from the header), so every check passes. Before that date, checks B1, B2, B3, B4 and B7
failed against the live rules because there was no teacher role yet.
