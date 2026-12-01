import { describe, expect, it } from "vitest";
import { oomCounterFiles, parseOomKills, readOomKills, watchOomKills } from "./oom-kill.js";

// What /proc/<pid>/cgroup said in the container where #97938's 16.3.0 server
// was killed on Node 22: v1 controllers, with the unified hierarchy beside them.
const HYBRID = `9:name=systemd:/
8:pids:/process_api/cc-shell
4:memory:/process_api/abc/claude-code-bash
1:cpu:/
0::/
`;
const V1_FILE = "/sys/fs/cgroup/memory/process_api/abc/claude-code-bash/memory.oom_control";

describe("parseOomKills", () => {
  it("reads the count from v2 memory.events and v1 memory.oom_control", () => {
    expect(parseOomKills("low 0\nhigh 0\nmax 12\noom 1\noom_kill 3\n")).toBe(3);
    expect(parseOomKills("oom_kill_disable 0\nunder_oom 0\noom_kill 1\n")).toBe(1);
  });

  it("has nothing to say without the line", () => {
    expect(parseOomKills("oom_kill_disable 0\nunder_oom 0\n")).toBeNull();
    expect(parseOomKills("")).toBeNull();
  });
});

describe("oomCounterFiles", () => {
  it("finds the v1 memory controller's file and the v2 one at the root or under unified/", () => {
    expect(oomCounterFiles(HYBRID)).toEqual([
      V1_FILE,
      "/sys/fs/cgroup/memory.events",
      "/sys/fs/cgroup/unified/memory.events",
    ]);
    expect(oomCounterFiles("0::/user.slice/app.scope\n")).toEqual([
      "/sys/fs/cgroup/user.slice/app.scope/memory.events",
      "/sys/fs/cgroup/unified/user.slice/app.scope/memory.events",
    ]);
  });

  it("keeps a path that contains colons whole", () => {
    expect(oomCounterFiles("4:memory:/a:b\n")).toEqual(["/sys/fs/cgroup/memory/a:b/memory.oom_control"]);
  });
});

describe("readOomKills and watchOomKills", () => {
  const files = (counts: Record<string, string>) => {
    const read = (file: string): string => {
      const text = counts[file];
      if (text === undefined) throw new Error(`ENOENT: ${file}`);
      return text;
    };
    return read;
  };

  it("takes the first file that holds a count", () => {
    const read = files({ "/proc/7/cgroup": HYBRID, [V1_FILE]: "oom_kill 1\n" });
    expect(readOomKills(7, read)).toEqual({ file: V1_FILE, count: 1 });
    expect(readOomKills(8, read)).toBeNull();
  });

  it("calls a SIGKILL an OOM kill only when the count rose", () => {
    const counts: Record<string, string> = { "/proc/7/cgroup": HYBRID, [V1_FILE]: "oom_kill 1\n" };
    const killed = watchOomKills(7, files(counts));
    expect(killed("SIGKILL")).toBe(false);
    counts[V1_FILE] = "oom_kill 2\n";
    expect(killed("SIGKILL")).toBe(true);
    expect(killed("SIGTERM")).toBe(false);
    expect(killed(null)).toBe(false);
  });

  it("finds no evidence without a readable cgroup", () => {
    expect(watchOomKills(7, files({}))("SIGKILL")).toBe(false);
    const counts: Record<string, string> = { "/proc/7/cgroup": HYBRID, [V1_FILE]: "oom_kill 1\n" };
    const killed = watchOomKills(7, files(counts));
    delete counts[V1_FILE];
    expect(killed("SIGKILL")).toBe(false);
  });
});
