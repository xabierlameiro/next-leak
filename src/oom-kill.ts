import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Whether the kernel's out-of-memory killer ended a process.
 *
 * A route whose memory grows outside the V8 heap (Buffers, native caches) is
 * not bounded by --max-old-space-size: it grows until the machine or the
 * container's memory cgroup runs out, and the kernel kills it with SIGKILL.
 * vercel/next.js#97938 on 16.3.0 with Node 22 reached 13.7 GB that way. The
 * process leaves no message; what it leaves is its cgroup's `oom_kill`
 * counter, one higher than when it started.
 *
 * Linux only. Elsewhere, or without a readable cgroup, there is no evidence
 * and the death stays a failure: a SIGKILL alone could be anyone's.
 */

export type ReadText = (file: string) => string;

const readText: ReadText = (file) => readFileSync(file, "utf8");

/** The `oom_kill` count in cgroup v2 `memory.events` or v1 `memory.oom_control`. */
export function parseOomKills(text: string): number | null {
  for (const line of text.split("\n")) {
    const [key, value] = line.trim().split(" ");
    if (key === "oom_kill" && value !== undefined && /^\d+$/.test(value)) {
      return Number(value);
    }
  }
  return null;
}

/**
 * The files that may hold a process's OOM-kill count, from its
 * `/proc/<pid>/cgroup`: the v2 unified hierarchy's `memory.events`, then the
 * v1 memory controller's `memory.oom_control`.
 */
export function oomCounterFiles(procCgroup: string, root = "/sys/fs/cgroup"): string[] {
  const files: string[] = [];
  for (const line of procCgroup.split("\n")) {
    // hierarchy-id:controllers:path — the path may itself contain colons.
    const first = line.indexOf(":");
    const second = line.indexOf(":", first + 1);
    if (first === -1 || second === -1) {
      continue;
    }
    const controllers = line.slice(first + 1, second);
    const cgroupPath = line.slice(second + 1).trim();
    if (controllers === "") {
      // Unified at the root, or beside v1 controllers under `unified/`.
      files.push(
        path.posix.join(root, cgroupPath, "memory.events"),
        path.posix.join(root, "unified", cgroupPath, "memory.events")
      );
    } else if (controllers.split(",").includes("memory")) {
      files.push(path.posix.join(root, "memory", cgroupPath, "memory.oom_control"));
    }
  }
  return files;
}

/** Reads one count for a live process: which file it came from, and its value. */
export function readOomKills(pid: number, read: ReadText = readText): { file: string; count: number } | null {
  let procCgroup: string;
  try {
    procCgroup = read(`/proc/${pid}/cgroup`);
  } catch {
    return null;
  }
  for (const file of oomCounterFiles(procCgroup)) {
    try {
      const count = parseOomKills(read(file));
      if (count !== null) {
        return { file, count };
      }
    } catch {
      // Not mounted, or not readable from inside this container: try the next.
    }
  }
  return null;
}

/**
 * Watches one process: the count is taken at start, and its death is an OOM
 * kill when it died of SIGKILL and its cgroup's count rose in the meantime.
 *
 * The cgroup can hold other processes, so a rise is evidence, not proof; it
 * is only consulted for a SIGKILL nobody in this tool sent.
 */
export function watchOomKills(pid: number, read: ReadText = readText): (signal: NodeJS.Signals | null) => boolean {
  const before = readOomKills(pid, read);
  return (signal) => {
    if (signal !== "SIGKILL" || before === null) {
      return false;
    }
    try {
      const after = parseOomKills(read(before.file));
      return after !== null && after > before.count;
    } catch {
      return false;
    }
  };
}
