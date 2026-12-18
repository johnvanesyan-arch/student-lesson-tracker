#!/usr/bin/env node
// Compares the files in public/ with the files of the release that is live on Firebase Hosting.
// Read-only: it only lists and reads, and never deploys. Run it before and after every hosting deploy
// (see "Deploy checklist" in RECOVERY.md).
//
//   GOOGLE_OAUTH_ACCESS_TOKEN=$(gcloud auth print-access-token) node scripts/compare-hosting.js
//
// Optional: SITE (default student-lesson-tracker-e42f5), PUBLIC_DIR (default ./public).
//
// A file counts as equal when its SHA-256 of the level-9 gzip matches the hash Hosting stores for it.
// Exit code 0: only the reserved files differ. 1: something else differs. 2: the check itself failed.
"use strict";

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

const SITE = process.env.SITE || "student-lesson-tracker-e42f5";
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, "..", "public"));
const TOKEN = process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
const API = "https://firebasehosting.googleapis.com/v1beta1";
// Hosting adds these two itself; they are not in the repo and a deploy keeps them.
const RESERVED = new Set(["/__/firebase/init.js", "/__/firebase/init.json"]);

function fail(message) {
  console.error("ERROR: " + message);
  process.exit(2);
}

async function get(url) {
  const res = await fetch(url, { headers: { Authorization: "Bearer " + TOKEN } });
  const text = await res.text();
  if (!res.ok) fail("GET " + url.replace(API, "") + " answered " + res.status + ": " + text.slice(0, 200));
  try {
    return JSON.parse(text);
  } catch (e) {
    return fail("GET " + url.replace(API, "") + " did not return JSON");
  }
}

function localFiles(dir) {
  const out = {};
  (function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!entry.name.startsWith(".")) {
        const key = "/" + path.relative(dir, full).split(path.sep).join("/");
        out[key] = crypto.createHash("sha256").update(zlib.gzipSync(fs.readFileSync(full), { level: 9 })).digest("hex");
      }
    }
  })(dir);
  return out;
}

async function main() {
  if (!TOKEN) fail("set GOOGLE_OAUTH_ACCESS_TOKEN, for example from `gcloud auth print-access-token`.");
  if (!fs.existsSync(PUBLIC_DIR)) fail("folder not found: " + PUBLIC_DIR);

  const releases = (await get(API + "/sites/" + SITE + "/releases?pageSize=1")).releases;
  if (!releases || !releases.length) fail("no release found for site " + SITE);
  const live = releases[0];
  const versionName = live.version.name;
  if (live.version.status && live.version.status !== "FINALIZED") fail("the newest version is " + live.version.status + ", not FINALIZED");

  const remote = {};
  let token = "";
  do {
    const page = await get(API + "/" + versionName + "/files?pageSize=200" + (token ? "&pageToken=" + encodeURIComponent(token) : ""));
    for (const f of page.files || []) remote[f.path] = f.hash;
    token = page.nextPageToken || "";
  } while (token);
  const remoteCount = Object.keys(remote).length;
  if (!remoteCount) fail("the live version lists no files; refusing to report a result");
  if (live.version.fileCount && Number(live.version.fileCount) !== remoteCount) {
    fail("the version says " + live.version.fileCount + " files but " + remoteCount + " were listed");
  }

  const local = localFiles(PUBLIC_DIR);
  const paths = Array.from(new Set(Object.keys(remote).concat(Object.keys(local)))).sort();
  const differ = paths.filter((p) => remote[p] !== local[p]);
  const real = differ.filter((p) => !RESERVED.has(p));

  console.log("Live release: " + versionName.split("/").pop() + " (" + live.type + ", " + live.releaseTime + ")");
  console.log("Files: " + remoteCount + " live, " + Object.keys(local).length + " local, " + differ.length + " differ");
  for (const p of differ) {
    const kind = !local[p] ? "only live" : !remote[p] ? "only local" : "changed";
    console.log("  " + p + "  (" + kind + (RESERVED.has(p) ? ", reserved: ignored" : "") + ")");
  }
  const config = (await get(API + "/" + versionName)).config;
  console.log("Live hosting config (compare with firebase.json by eye):");
  console.log(JSON.stringify(config, null, 2));
  console.log(real.length ? "RESULT: " + real.length + " file(s) differ from the live release." : "RESULT: no differences apart from the reserved files.");
  process.exit(real.length ? 1 : 0);
}

main().catch((e) => fail(e && e.message ? e.message : String(e)));
