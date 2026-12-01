#!/usr/bin/env node
// Local control commands for the slack bridge state.
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STATE = join(homedir(), ".pi", "slack-sessions.json");
const s = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};

const cmd = process.argv[2];
if (cmd === "list" || !cmd) {
  const keys = Object.keys(s);
  if (!keys.length) { console.log("no sessions"); process.exit(0); }
  for (const k of keys) console.log(`${k}\n  cwd: ${s[k].cwd}\n  started: ${s[k].started}`);
} else if (cmd === "forget") {
  const k = process.argv[3];
  if (!k || !s[k]) { console.error("usage: node cli.mjs forget <thread-ts>"); process.exit(1); }
  delete s[k]; writeFileSync(STATE, JSON.stringify(s, null, 2));
  console.log(`forgot ${k}`);
} else {
  console.error("usage: node cli.mjs [list|forget <thread-ts>]");
  process.exit(1);
}
