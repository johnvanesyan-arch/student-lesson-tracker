# How this copy was made (16 Dec 2026)

No source copy existed. Everything here was taken from the live Firebase project `student-lesson-tracker-e42f5`:

| Part | Source | Exact? |
|---|---|---|
| `functions/` (api, scheduler) | the source zip Google kept from the 12 Dec 2026 deploy | Yes, the deployed files |
| `public/` (25 files) | downloaded from the live site, release of 12 Dec 2026 14:29 UTC | Yes, as served |
| `firestore.rules` | live rules for database `default` | Yes |
| `firestore.indexes.json` | 6 live composite indexes | Rebuilt from the API |
| `firebase.json`, `.firebaserc` | written from the live hosting and functions settings | Rebuilt, not the original file |

Not recovered: anything that never went online (tests, notes, unpublished changes, local build tools).
Database data (Firestore, in me-central1) was not copied; it stays in the project.
Before the first deploy from this copy, compare a dry run with the live site.

# Deploy checklist

Added after a deploy on 17 Dec 2026 replaced newer live code with an older branch. The live site was restored about 6 minutes later. Follow these steps in order.

1. **Start from the live code.** The branch you deploy from must contain what is live. Check that `git merge-base --is-ancestor <live-branch-or-main> HEAD` succeeds. Do not deploy from a branch that was cut from an old copy.
2. **Compare with the live release before deploying.** Run `GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) node scripts/compare-hosting.js`. It is read-only. It hashes each file in `public/` (SHA-256 of the level-9 gzip) and compares it with the files of the newest live release. Only the files you meant to change may be listed as different. The script ignores `/__/firebase/init.js` and `/__/firebase/init.json`, which Firebase adds itself. Exit code 0 means no differences, 1 means some files differ, 2 means the check itself failed (treat that as "not checked", never as "fine").
3. **Compare the hosting config.** The script prints the live config at the end. Headers and rewrites in `firebase.json` must match the live version config, except for changes you made on purpose. The `/api/**` rewrite must name the function's real region (`me-central1`), and `firebase.json` needs `"site": "student-lesson-tracker-e42f5"`.
4. **Deploy only what changed.** Hosting only for changes in `public/`. Use `functions` or `firestore` only when `functions/`, `firestore.rules` or `firestore.indexes.json` changed. Run `npm ci` in `functions/` first, because the deploy needs the installed packages.
5. **Check the release afterwards.** Run the script again. It must exit with 0.
6. **Open the site as the owner and as a teacher.** Hard-refresh first. Check that lists load and that a teacher sees no owner-only buttons. If something is wrong, roll back at once.

## Rolling back hosting

Hosting keeps old versions. To go back, create a new release from the previous version (Hosting API: `POST /sites/student-lesson-tracker-e42f5/releases?versionName=<previous version>`). Note the version id of the live release before every deploy so you know where to go back to. Functions and rules have no one-step rollback: redeploy them from the last known good commit.
