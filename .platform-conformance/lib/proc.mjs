// Manifest commands (contract §2, §3): `bash -c` in the manifest's directory. Output is forwarded to the kit's stderr,
// one line at a time, redacted (stdout belongs to the case lines). start.command runs detached in its own process group.
import { spawn } from "node:child_process";
import { redact, sleep } from "./util.mjs";

function forward(stream, label, secrets) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) process.stderr.write(`[${label}] ${redact(line, secrets)}\n`);
    }
  });
  stream.on("end", () => {
    if (buf.trim()) process.stderr.write(`[${label}] ${redact(buf, secrets)}\n`);
  });
}

/** Runs a command to completion; resolves its exit code (signals count as 128+n style non-zero). */
export function runCommand(command, { cwd, env, label, secrets = [] }) {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    forward(child.stdout, label, secrets);
    forward(child.stderr, label, secrets);
    child.on("error", () => resolve(127));
    child.on("close", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

/** Spawns start.command detached in its own process group; `.exit` is {code} once it has exited. */
export function spawnService(command, { cwd, env, secrets = [] }) {
  const child = spawn("bash", ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const state = { child, exit: null, exited: null };
  state.exited = new Promise((resolve) => {
    child.on("error", () => {
      state.exit = { code: 127 };
      resolve();
    });
    child.on("exit", (code, signal) => {
      state.exit = { code: code ?? (signal ? 128 : 1), signal };
      resolve();
    });
  });
  forward(child.stdout, "service", secrets);
  forward(child.stderr, "service", secrets);
  return state;
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Terminates the start process group: SIGTERM, then SIGKILL after 5 s. */
export async function stopServiceGroup(state) {
  const pid = state?.child?.pid;
  if (!pid) return;
  if (!killGroup(pid, "SIGTERM")) return;
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (!killGroup(pid, 0)) return;
    await sleep(100);
  }
  killGroup(pid, "SIGKILL");
}
