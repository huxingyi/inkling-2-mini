import { spawn } from "node:child_process";
import { join } from "node:path";

import { fileURLToPath } from "node:url";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export class PiRpc {
  constructor({ cwd, sessionDir } = {}) {
    const args = ["--mode", "rpc"];
    if (sessionDir) args.push("--session-dir", sessionDir);
    const env = { ...process.env, WORKDIR: cwd || ROOT, PI_CODING_AGENT_DIR: join(ROOT, "pi", "agent") };
    env.SANDBOX = ""; // repo default is unsandboxed; let the user opt in
    this.proc = spawn("node", [join(ROOT, "pi", "node", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js"), ...args], {
      cwd: cwd || ROOT,
      stdio: ["pipe", "pipe", "inherit"],
      env,
    });
    this.pending = new Map();
    this.eventHandlers = new Map(); // type -> Set<fn>
    this.buf = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => this._feed(chunk));
    this.proc.on("exit", (code) => {
      for (const [, v] of this.pending) v.reject(new Error(`pi exited (${code})`));
      this.pending.clear();
      this.emit("exit", code);
    });
    this.reqId = 0;
  }

  _feed(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf("\n")) !== -1) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      if (line.startsWith("\r")) line = line.slice(1);
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      this._handle(rec);
    }
  }

  _handle(rec) {
    if (rec.type === "response") {
      const v = this.pending.get(rec.id);
      if (v) {
        this.pending.delete(rec.id);
        v.resolve(rec);
      }
    } else {
      this.emit(rec.type, rec);
    }
  }

  emit(type, rec) {
    const set = this.eventHandlers.get(type);
    if (set) for (const fn of set) try { fn(rec); } catch {}
    // pass through to any generic listeners
    const all = this.eventHandlers.get("*");
    if (all) for (const fn of all) try { fn(rec); } catch {}
  }

  on(type, fn) {
    if (!this.eventHandlers.has(type)) this.eventHandlers.set(type, new Set());
    this.eventHandlers.get(type).add(fn);
    return () => this.eventHandlers.get(type).delete(fn);
  }

  request(obj, timeoutMs = 120_000) {
    const id = obj.id ?? `req-${++this.reqId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout waiting for ${obj.type}`));
        }
      }, timeoutMs);
      this.proc.stdin.write(JSON.stringify({ ...obj, id }) + "\n");
      // resolve/reject clears timer
      const v = this.pending.get(id);
      const origResolve = v.resolve;
      v.resolve = (r) => { clearTimeout(timer); origResolve(r); };
      const origReject = v.reject;
      v.reject = (e) => { clearTimeout(timer); origReject(e); };
    });
  }

  async prompt(message, { timeoutMs = 15 * 60_000 } = {}) {
    await this.request({ type: "prompt", message });
    const settled = new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error("prompt timed out")), timeoutMs);
      this.on("agent_settled", (rec) => { clearTimeout(to); res(rec); });
    });
    await settled;
    const r = await this.request({ type: "get_last_assistant_text" });
    return r.data?.text ?? null;
  }

  async getState() { return (await this.request({ type: "get_state" })).data; }

  async abort() { return (await this.request({ type: "abort" })).success; }

  async newSession() { return (await this.request({ type: "new_session" })).success; }

  async switchSession(session) { return (await this.request({ type: "switch_session", session })).success; }

  async getSessionStats() { return (await this.request({ type: "get_session_stats" })).data; }

  async close() {
    try { this.proc.stdin.end(); } catch {}
    for (const [, v] of this.pending) v.reject(new Error("closed"));
    this.pending.clear();
    if (this.proc.exitCode === null) this.proc.kill();
    return new Promise((res) => {
      this.proc.on("exit", () => res());
      if (this.proc.exitCode !== null) res();
    });
  }
}
