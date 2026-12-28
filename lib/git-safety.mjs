import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

function runGit(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { ok: res.status === 0, stdout: (res.stdout ?? "").trim(), stderr: (res.stderr ?? "").trim() };
}

export function isGitRepo(cwd) {
  return runGit(["rev-parse", "--is-inside-work-tree"], cwd).ok;
}

export function isWorkingTreeClean(cwd) {
  const status = runGit(["status", "--porcelain", "--", ".", ":!.qa-runs", ":!qa-report"], cwd);
  return status.ok && status.stdout.length === 0;
}

export function getHeadCommit(cwd) {
  const res = runGit(["rev-parse", "HEAD"], cwd);
  return res.ok ? res.stdout : null;
}

export function getCurrentBranch(cwd) {
  const res = runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  return res.ok ? res.stdout : null;
}

/**
 * Creates a safe isolated QA branch before Agent 2 edits any file.
 * If working tree is dirty or not a git repo, returns a safe no-op marker with warning.
 */
export function prepareSafetyBranch(cwd, { allowDirty = false } = {}) {
  if (!isGitRepo(cwd)) {
    return { active: false, reason: "Not a git repository; rollback protection disabled." };
  }
  const startCommit = getHeadCommit(cwd);
  if (!startCommit) {
    return { active: false, reason: "Repository has no commits yet." };
  }
  if (!isWorkingTreeClean(cwd) && !allowDirty) {
    return {
      active: false,
      blocked: true,
      reason: "Working tree has uncommitted changes. Commit/stash first (or pass --allow-dirty / --audit-only).",
    };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const branchName = `qa/auto-fix-${stamp}`;
  const created = runGit(["checkout", "-b", branchName], cwd);
  if (!created.ok) {
    return { active: false, reason: `Could not create branch ${branchName}: ${created.stderr}` };
  }
  return { active: true, branchName, baseCommit: startCommit };
}

export function getDiffStats(cwd, baseRef = "HEAD") {
  const numstat = runGit(["diff", "--numstat", baseRef], cwd);
  const files = [];
  let added = 0;
  let removed = 0;

  if (numstat.ok && numstat.stdout) {
    for (const line of numstat.stdout.split(/\r?\n/)) {
      const [a, r, filePath] = line.split("\t");
      if (!filePath) continue;
      const aNum = a === "-" ? 0 : Number(a) || 0;
      const rNum = r === "-" ? 0 : Number(r) || 0;
      added += aNum;
      removed += rNum;
      files.push({ file: filePath.replace(/\\/g, "/"), added: aNum, removed: rNum });
    }
  }

  // Also detect untracked files created by fixer (excluding internal QA trace folders)
  const untracked = runGit(["ls-files", "--others", "--exclude-standard", "--", ".", ":!.qa-runs", ":!qa-report"], cwd);
  const untrackedFiles = untracked.ok && untracked.stdout ? untracked.stdout.split(/\r?\n/).filter(Boolean) : [];

  const rawDiff = runGit(["diff", baseRef], cwd).stdout;
  const diffHash = crypto.createHash("sha256").update(rawDiff + "\n" + untrackedFiles.join("\n")).digest("hex").slice(0, 12);

  return {
    files,
    untrackedFiles,
    filesChanged: files.length + untrackedFiles.length,
    linesAdded: added,
    linesRemoved: removed,
    totalLines: added + removed,
    rawDiff,
    diffHash,
  };
}

export function rollbackTo(cwd, ref) {
  const reset = runGit(["reset", "--hard", ref], cwd);
  const clean = runGit(["clean", "-fd", "-e", ".qa-runs", "-e", "qa-report"], cwd);
  return { ok: reset.ok && clean.ok, error: reset.stderr || clean.stderr };
}

export function commitSnapshot(cwd, message) {
  const add = runGit(["add", "-A", "--", ".", ":!.qa-runs", ":!qa-report"], cwd);
  if (!add.ok) return { ok: false, error: add.stderr };
  const commit = runGit(["commit", "-m", message, "--no-verify"], cwd);
  if (!commit.ok) {
    // Nothing to commit is fine
    if (/nothing to commit/i.test(commit.stdout + commit.stderr)) {
      return { ok: true, commit: getHeadCommit(cwd), empty: true };
    }
    return { ok: false, error: commit.stderr || commit.stdout };
  }
  return { ok: true, commit: getHeadCommit(cwd), empty: false };
}

function globToRegex(pattern) {
  const escaped = pattern
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`);
}

const FORBIDDEN_ADDED_PATTERNS = [
  { name: "eslint-disable", regex: /eslint-disable(?:-next-line|-line)?\s+(?:react-hooks\/|@typescript-eslint\/)/ },
  { name: "ts-ignore", regex: /@ts-(?:ignore|nocheck)\b/ },
];

/**
 * Checks a proposed diff against strict engineering guardrails:
 * - doNotTouch glob paths
 * - maxDiffLines & maxFilesChanged budget
 * - newly introduced lint/type suppression hacks
 * - deleted test files
 */
export function evaluateScopeGuard(
  diffStats,
  { doNotTouch = [], maxDiffLines = 300, maxFilesChanged = 8, cwd = null, baseRef = "HEAD" } = {}
) {
  const violations = [];
  const allTouchedFiles = [...diffStats.files.map((f) => f.file), ...diffStats.untrackedFiles];

  if (diffStats.totalLines > maxDiffLines) {
    violations.push(`Diff budget exceeded: ${diffStats.totalLines} lines changed (max ${maxDiffLines}).`);
  }
  if (diffStats.filesChanged > maxFilesChanged) {
    violations.push(`File budget exceeded: ${diffStats.filesChanged} files changed (max ${maxFilesChanged}).`);
  }

  for (const file of allTouchedFiles) {
    if (/(^|\/)\.env($|\.)/i.test(file) && !/\.env\.example$/i.test(file)) {
      violations.push(`Forbidden edit to secret file: ${file}`);
    }
    for (const pattern of doNotTouch) {
      if (globToRegex(pattern).test(file)) {
        violations.push(`Touched protected file "${file}" matching doNotTouch rule "${pattern}".`);
      }
    }
  }

  // Detect newly added suppressions in added diff lines only
  const addedLines = diffStats.rawDiff
    .split(/\r?\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"));
  for (const line of addedLines) {
    for (const { name, regex } of FORBIDDEN_ADDED_PATTERNS) {
      if (regex.test(line)) {
        violations.push(`Introduced forbidden suppression (${name}): ${line.slice(1).trim().slice(0, 120)}`);
      }
    }
  }

  if (cwd) {
    const deletedTests = getDiffExcludingTestsDeletionCheck(cwd, baseRef);
    for (const testFile of deletedTests) {
      violations.push(`Deleted existing test file: ${testFile}`);
    }
  }

  return { ok: violations.length === 0, violations };
}

export function getDiffExcludingTestsDeletionCheck(cwd, baseRef = "HEAD") {
  const res = runGit(["diff", "--name-only", "--diff-filter=D", baseRef], cwd);
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter((f) => /\.(test|spec)\.[jt]sx?$/i.test(f));
}
