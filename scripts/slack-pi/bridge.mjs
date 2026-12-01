#!/usr/bin/env node
// Slack -> pi RPC bridge (persistent, serialized).
// - Every thread corresponds to one pi session saved under ~/.pi/slack-sessions/
// - Only one pi session is live at a time; later messages are queued on disk
//   and processed in order when the active session settles.
import "dotenv/config";
import { App, SocketModeReceiver } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import { PiRpc } from "./pi-rpc.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";

const BOT = process.env.SLACK_BOT_TOKEN;
const APP = process.env.SLACK_APP_TOKEN;
const CHANNEL_NAME = process.env.SLACK_CHANNEL;
let CHANNEL = process.env.SLACK_CHANNEL;
let CWD = process.env.PI_CWD || process.cwd();
const STORED_DIR = join(process.cwd(), "slack-sessions"); // HOME/.pi is not writable in this environment
const MAPPING = join(STORED_DIR, "mapping.json");
const QUEUE = join(STORED_DIR, "queue.json");
const CWD_FILE = join(STORED_DIR, "cwd.json");
const THREAD_CWD_FILE = join(STORED_DIR, "thread-cwd.json");
function loadThreadCwds() {
  try { const s = JSON.parse(readFileSync(THREAD_CWD_FILE, "utf8")); return s && typeof s === "object" ? s : {}; } catch { return {}; }
}
function saveThreadCwds(m) {
  mkdirSync(STORED_DIR, { recursive: true });
  writeFileSync(THREAD_CWD_FILE, JSON.stringify(m, null, 2));
}
function getThreadCwd(thread) {
  const m = loadThreadCwds();
  const c = m[thread];
  if (c && existsSync(c)) return c;
  return CWD; // default
}

const web = new WebClient(BOT);
let pi = null;
let activeThread = null;
let busy = false;
let processing = false;
let intentionalClose = false;
function currentActiveThread() { return activeThread; }

// ---------- command parsing ----------
function parseCommand(text) {
  // Slack treats messages starting with "/" as slash-command invocations,
  // so commands use the "pi " prefix instead.
  const m = text.match(/^pi\s+(\S+)(?:\s+(.*))?$/);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (!["cwd", "abort", "new"].includes(name)) return null;
  return { name, arg: (m[2] || "").trim() };
}

// ---------- persistence: cwd ----------
function loadStoredCwd() {
  try {
    const s = JSON.parse(readFileSync(CWD_FILE, "utf8"));
    if (s?.cwd && existsSync(s.cwd)) CWD = s.cwd;
  } catch {}
}
function saveStoredCwd(p) {
  mkdirSync(STORED_DIR, { recursive: true });
  writeFileSync(CWD_FILE, JSON.stringify({ cwd: p }));
}
loadStoredCwd();

// ---------- persistence ----------
function loadMapping() {
  try { return JSON.parse(readFileSync(MAPPING, "utf8")); } catch { return {}; }
}
function saveMapping(m) {
  mkdirSync(STORED_DIR, { recursive: true });
  writeFileSync(MAPPING, JSON.stringify(m, null, 2));
}
function loadQueue() {
  try { return JSON.parse(readFileSync(QUEUE, "utf8")); } catch { return []; }
}
function saveQueue(q) {
  mkdirSync(STORED_DIR, { recursive: true });
  writeFileSync(QUEUE, JSON.stringify(q, null, 2));
}

async function recordFile(thread) {
  try {
    const stats = await pi.getSessionStats();
    const file = stats?.sessionFile;
    if (!file) return;
    const m = loadMapping();
    m[thread] = file;
    saveMapping(m);
    console.log(`[${thread}] session file: ${file}`);
  } catch (e) { console.error(`[${thread}] get_session_stats failed: ${e.message}`); }
}

// ---------- pi lifecycle ----------
async function ensurePi() {
  if (pi && pi.proc !== undefined) return pi;
  pi = new PiRpc({ cwd: CWD, sessionDir: STORED_DIR });
  pi.on("agent_settled", async (rec) => {
    busy = false;
    console.log(`agent_settled (aborted=${rec?.aborted})`);
    if (activeThread) await recordFile(activeThread);
    await processQueue();
  });
  pi.on("exit", (code) => {
    if (intentionalClose) { console.log(`pi shut down (intentional, code=${code})`); intentionalClose = false; }
    else console.error(`pi exited unexpectedly (code=${code})`);
    pi = null; activeThread = null; busy = false;
  });
  return pi;
}

async function activateThread(thread) {
  if (activeThread === thread && !busy && pi) return;
  const tCwd = getThreadCwd(thread);
  if (tCwd !== CWD && pi) {
    console.log(`[${thread}] switching cwd: ${CWD} -> ${tCwd}`);
    intentionalClose = true; try { await pi.close(); } catch {} intentionalClose = false;
    pi = null; activeThread = null;
  }
  CWD = tCwd;
  await ensurePi();
  const m = loadMapping();
  const file = m[thread];
  if (file && activeThread !== thread) {
    console.log(`[${thread}] switching to saved session ${file}`);
    try {
      await pi.switchSession(file);
    } catch (e) {
      console.error(`[${thread}] switch failed, falling back to new session: ${e.message}`);
      const m2 = loadMapping(); delete m2[thread]; saveMapping(m2);
      await pi.newSession();
    }
  } else if (activeThread !== thread) {
    console.log(`[${thread}] creating new session`);
    await pi.newSession();
  }
  activeThread = thread;
  await recordFile(thread);
}

async function processQueue() {
  if (processing) return;
  processing = true;
  try {
    while (true) {
      const queue = loadQueue();
      if (!queue.length || busy) return;
      const item = queue.shift();
      saveQueue(queue);
      console.log(`[${item.thread}] dequeuing: ${item.text.slice(0, 120)}`);
      if (activeThread !== item.thread) await activateThread(item.thread);
      await runOnce(item.thread, item.text);
    }
  } catch (e) { console.error("processQueue:", e.message); }
  finally { processing = false; }
}

async function runOnce(thread, text) {
  await ensurePi();
  busy = true;
  try {
    const cmd = parseCommand(text);
    if (cmd?.name === "cwd") {
    const arg = cmd.arg;
    if (!arg) {
      await post(thread, "usage: pi cwd <path>").catch(() => {});
      return;
    }
    const target = resolve(getThreadCwd(thread), arg);
    let st; try { st = statSync(target); } catch { st = null; }
    if (!st || !st.isDirectory()) {
      await post(thread, `not a directory: ${arg}`).catch(() => {});
      return;
    }
    {
      const m = loadThreadCwds(); m[thread] = target; saveThreadCwds(m);
      CWD = target; // current thread is the cwd being changed
    }
    console.log(`[${thread}] cwd set to ${target}`);
    if (pi) { intentionalClose = true; try { await pi.close(); } catch {} intentionalClose = false; }
    pi = null; activeThread = null; busy = false;
    await post(thread, `working directory set to ${target}`).catch(() => {});
    await processQueue().catch((e) => console.error(e.message));
    return;
  }
  if (cmd?.name === "abort") {
      console.log(`[${thread}] pi abort`);
      await pi.abort();
      await post(thread, "aborted.").catch(() => {});
      busy = false;
      await processQueue();
      return;
    }
    if (cmd?.name === "new") {
      console.log(`[${thread}] pi new`);
      try {
        await pi.newSession();
        await recordFile(thread);
      } catch (e) { console.error(e.message); }
      await post(thread, "new session started.").catch(() => {});
      busy = false;
      await processQueue();
      return;
    }
    if (currentActiveThread() !== thread) await activateThread(thread);
    const reply = await pi.prompt(text);
    busy = false;
    if (reply) await post(thread, reply).catch((e) => console.error(`[${thread}] post failed: ${e.message}`));
    else console.error(`[${thread}] no assistant text returned`);
    await processQueue();
  } catch (e) {
    console.error(`[${thread}] prompt error: ${e.message}`);
    busy = false;
    await processQueue();
  }
}

// ---------- Slack ----------
async function post(thread, text) {
  await web.chat.postMessage({ channel: CHANNEL, thread_ts: thread, text });
}

async function handleMessage(event) {
  if (event.bot_id) return;
  if (event.subtype === "message_changed" || event.subtype === "message_deleted") return;
  const channel = event.channel;
  const thread = event.thread_ts ?? event.ts;
  const text = (event.text || "").trim();
  console.log(`event ts=${event.ts} channel=${channel} subtype=${event.subtype ?? "-"} thread=${thread} user=${event.user ?? "-"} text=${text.slice(0, 120)}`);

  if (channel !== CHANNEL) return console.log(`[${thread}] ignored: channel ${channel} != ${CHANNEL}`);
  if (!text) return;
  if (event.user && process.env.SLACK_ALLOWED_USERS) {
    const allowed = process.env.SLACK_ALLOWED_USERS.split(",").map(s => s.trim());
    if (!allowed.includes(event.user)) {
      console.log(`[${thread}] ignored: user ${event.user} not in allowlist`);
      return;
    }
  }

  const cmd = parseCommand(text);
  if (cmd?.name === "abort") {
    if (pi && activeThread) {
      console.log(`[${thread}] pi abort NOW`);
      try { await pi.abort(); } catch (e) { console.error(e.message); }
      await post(thread, "aborted.").catch(() => {});
    } else console.log(`[${thread}] pi abort: no live session`);
    return;
  }
  // any other command or message: queue it
  const queue = loadQueue();
  queue.push({ thread, text, ts: Date.now() });
  saveQueue(queue);
  console.log(`[${thread}] queued message (queue size: ${queue.length})`);
  if (busy) {
    await post(thread, "queued — will run after the current thread finishes.").catch(() => {});
  } else {
    await processQueue().catch((e) => console.error(e.message));
  }
}

// ---------- bootstrap ----------
async function resolveChannelId() {
  if (/^[A-Z0-9]/.test(CHANNEL)) return CHANNEL;
  const r = await web.conversations.list({ types: "public_channel,private_channel", limit: 200 });
  const c = (r.channels || []).find((ch) => ch.name === CHANNEL);
  if (!c) throw new Error(`channel "${CHANNEL}" not found (is the bot a member?)`);
  return c.id;
}

const receiver = new SocketModeReceiver({ appToken: APP }); // owned by the App
process.on("exit", () => { receiver.stop().catch(() => {}); });
const app = new App({
  token: BOT,
  receiver,
  autoAcknowledge: true,
  ignoreSelf: true,
  logLevel: "warn",
});

app.event("message", async ({ event }) => {
  try { await handleMessage(event); }
  catch (e) { console.error("handler error:", e); }
});

app.error(async (e) => console.error("app error:", e));

resolveChannelId().then((id) => {
  CHANNEL = id;
  app.start().then(() => {
    console.log(`connected. Channel=${CHANNEL} cwd=${CWD} stored=${STORED_DIR}`);
    processQueue().catch(() => {}); // process any messages queued from previous run
  });
}).catch((e) => { console.error(e.message); process.exit(1); });
