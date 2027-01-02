// Questions about a repository that can be answered without running git,
// which would take a worker to wait for.

import type { MemoryVolume } from "../memory-volume.js";
import type { ShellResult } from "../shell/shell-types.js";

interface Repository {
  gitDir: string;
  workDir: string;
}

function findRepository(volume: MemoryVolume, cwd: string): Repository | null {
  for (let dir = cwd; ; dir = dir.slice(0, dir.lastIndexOf("/")) || "/") {
    const gitDir = `${dir === "/" ? "" : dir}/.git`;
    if (volume.kindSync(gitDir) === "directory") return { gitDir, workDir: dir };
    if (dir === "/") return null;
  }
}

const read = (volume: MemoryVolume, path: string): string | null => {
  try {
    return volume.readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
};

const BRANCH = "ref: refs/heads/";

/** A value of the repository's own configuration. */
function readConfig(volume: MemoryVolume, gitDir: string, key: string): string | null {
  const [, section, subsection, name] = /^([^.]+)(?:\.(.+))?\.([^.]+)$/.exec(key) ?? [];
  if (!section) return null;
  const header = subsection === undefined ? `[${section}]` : `[${section} "${subsection}"]`;
  let isInside = false;
  let value: string | null = null;
  for (const line of (read(volume, `${gitDir}/config`) ?? "").split("\n").map((text) => text.trim())) {
    if (line.startsWith("[")) isInside = line === header;
    const setting = isInside && /^([\w-]+)\s*=\s*([^#;"\\]*)$/.exec(line);
    if (setting && setting[1].toLowerCase() === name.toLowerCase()) value = setting[2].trim();
  }
  return value;
}

/** What git prints for a question, or null if it has to run for it. */
export function answerGitQuery(volume: MemoryVolume, cwd: string, args: string[]): ShellResult | null {
  const question = args.join(" ");
  const setting = /^config (?:--get )?([\w-]+\.\S+)$/.exec(question)?.[1];
  if (!setting && !/^(?:rev-parse |branch --show-current$)/.test(question)) return null;
  const repository = findRepository(volume, cwd);
  // (what it says about that is up to git)
  if (!repository) return null;
  const { gitDir, workDir } = repository;
  const say = (stdout: string): ShellResult => ({ stdout: `${stdout}\n`, stderr: "", exitCode: 0 });
  if (setting) {
    const value = readConfig(volume, gitDir, setting);
    return value === null ? null : say(value);
  }
  const head = read(volume, `${gitDir}/HEAD`);
  if (head === null) return null;
  const branch = head.startsWith(BRANCH) ? head.slice(BRANCH.length) : null;
  const commit = head.startsWith("ref: ") ? read(volume, `${gitDir}/${head.slice(5)}`) : head;
  switch (question) {
    case "rev-parse --show-toplevel":
      return say(workDir);
    case "rev-parse --is-inside-work-tree":
      return say("true");
    case "rev-parse --git-dir":
      return say(cwd === workDir ? ".git" : gitDir);
    case "rev-parse HEAD":
    case "rev-parse --verify HEAD":
      return commit ? say(commit) : null;
    case "rev-parse --short HEAD":
      return commit ? say(commit.slice(0, 7)) : null;
    case "rev-parse --abbrev-ref HEAD":
      return commit ? say(branch ?? "HEAD") : null;
    case "branch --show-current":
      return { stdout: branch === null ? "" : `${branch}\n`, stderr: "", exitCode: 0 };
    default:
      return null;
  }
}
