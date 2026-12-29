import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const IGNORED_QA_EXCLUDES = [":!.qa-runs", ":!qa-report", ":!.qa-memory"];

function runGit(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

export function isGitRepo(cwd) {
  return runGit(["rev-parse", "--is-inside-work-tree"], cwd).ok;
}

export function isWorkingTreeClean(cwd) {
  const status = runGit(["status", "--porcelain", "--", ".", ...IGNORED_QA_EXCLUDES], cwd);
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
 * Snapshots existing untracked files so rollbacks never delete user-owned files
 * even when --allow-dirty is used.
 */
export function snapshotUntracked(cwd) {
  const res = runGit(["ls-files", "--others", "--exclude-standard", "--", ".", ...IGNORED_QA_EXCLUDES], cwd);
  if (!res.ok || !res.stdout) return [];
  return res.stdout.split(/\r?\n/).filter(Boolean);
}

/**
 * Creates a safe isolated QA branch before Agent 2 edits any file.
 */
export function prepareSafetyBranch(cwd, { allowDirty = false, prefix = "qa/auto-fix" } = {}) {
  if (!isGitRepo(cwd)) {
    return { active: false, reason: "Not a git repository; rollback protection disabled." };
  }
  const startCommit = getHeadCommit(cwd);
  if (!startCommit) {
    return { active: false, reason: "Repository has no commits yet." };
  }
  const protectedUntracked = snapshotUntracked(cwd);
  if (!isWorkingTreeClean(cwd) && !allowDirty) {
    return {
      active: false,
      blocked: true,
      reason: "Working tree has uncommitted changes. Commit/stash first (or pass --allow-dirty / --audit-only).",
    };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const branchName = `${prefix}-${stamp}`;
  const created = runGit(["checkout", "-b", branchName], cwd);
  if (!created.ok) {
    return { active: false, reason: `Could not create branch ${branchName}: ${created.stderr}` };
  }
  return { active: true, branchName, baseCommit: startCommit, protectedUntracked };
}

/**
 * Creates an isolated git worktree on a brand-new branch so parallel teams
 * never collide with each other or mutate the owner's main working tree.
 */
export function createIsolatedWorktree(repoDir, { label = "team-a", baseRef = "HEAD" } = {}) {
  if (!isGitRepo(repoDir)) {
    return { active: false, worktreePath: repoDir, reason: "Not a git repository; worktree isolation disabled." };
  }
  const baseCommit = runGit(["rev-parse", baseRef], repoDir).stdout || getHeadCommit(repoDir);
  if (!baseCommit) {
    return { active: false, worktreePath: repoDir, reason: "Repository has no commits yet." };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const nonce = crypto.randomBytes(2).toString("hex");
  const branchName = `qa/${label}-${stamp}-${nonce}`;
  const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), `fqa-wt-${label}-`));

  const add = runGit(["worktree", "add", "-b", branchName, worktreePath, baseCommit], repoDir);
  if (!add.ok) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
    return { active: false, worktreePath: repoDir, reason: `Could not create worktree: ${add.stderr}` };
  }
  return {
    active: true,
    isWorktree: true,
    repoDir,
    worktreePath,
    branchName,
    baseCommit,
    protectedUntracked: [],
  };
}

/**
 * Removes a temporary git worktree cleanly while preserving its branch so the
 * owner can inspect or merge commits afterwards.
 */
export function cleanupWorktree(repoDir, worktreePath) {
  if (!worktreePath || worktreePath === repoDir) return { ok: true };
  const res = runGit(["worktree", "remove", "--force", worktreePath], repoDir);
  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }
  runGit(["worktree", "prune"], repoDir);
  return { ok: res.ok, error: res.stderr };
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

  const untracked = runGit(["ls-files", "--others", "--exclude-standard", "--", ".", ...IGNORED_QA_EXCLUDES], cwd);
  const untrackedFiles = untracked.ok && untracked.stdout ? untracked.stdout.split(/\r?\n/).filter(Boolean) : [];

  const rawDiff = runGit(["diff", baseRef], cwd).stdout;
  const diffHash = crypto
    .createHash("sha256")
    .update(rawDiff + "\n" + untrackedFiles.join("\n"))
    .digest("hex")
    .slice(0, 12);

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

/**
 * Safely rolls back tracked changes and removes ONLY untracked files that were
 * not already present before the run (protects user files under --allow-dirty).
 */
export function rollbackTo(cwd, ref, protectedUntracked = []) {
  const reset = runGit(["reset", "--hard", ref], cwd);
  const currentUntracked = snapshotUntracked(cwd);
  const protectedSet = new Set(protectedUntracked.map((f) => f.replace(/\\/g, "/")));

  const errors = [];
  if (!reset.ok && reset.stderr) errors.push(reset.stderr);

  for (const rel of currentUntracked) {
    const normalized = rel.replace(/\\/g, "/");
    if (protectedSet.has(normalized)) continue;
    const target = path.join(cwd, normalized);
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (err) {
      errors.push(`Failed removing ${normalized}: ${err.message}`);
    }
  }

  return { ok: errors.length === 0, error: errors.join("; ") };
}

export function commitSnapshot(cwd, message) {
  const add = runGit(["add", "-A", "--", ".", ...IGNORED_QA_EXCLUDES], cwd);
  if (!add.ok) return { ok: false, error: add.stderr };
  const commit = runGit(["commit", "-m", message, "--no-verify"], cwd);
  if (!commit.ok) {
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

  if (cwd && Array.isArray(diffStats.untrackedFiles)) {
    for (const relFile of diffStats.untrackedFiles) {
      const absFile = path.join(cwd, relFile);
      let content = "";
      try {
        const stat = fs.statSync(absFile);
        if (!stat.isFile() || stat.size > 512 * 1024) continue;
        content = fs.readFileSync(absFile, "utf8");
      } catch {
        continue;
      }
      if (content.includes("\0")) continue;
      for (const line of content.split(/\r?\n/)) {
        for (const { name, regex } of FORBIDDEN_ADDED_PATTERNS) {
          if (regex.test(line)) {
            violations.push(`Introduced forbidden suppression (${name}) in new file "${relFile}": ${line.trim().slice(0, 120)}`);
          }
        }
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
