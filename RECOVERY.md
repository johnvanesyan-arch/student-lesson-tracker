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
