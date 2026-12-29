#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
  addOwnerDesignPreference,
  getMemoryPaths,
  getMemoryStats,
  markLessonPromoted,
  pruneStaleLessons,
  recordLesson,
  recordOwnerRanking,
  setLessonStatus,
  snapshotMemories,
} from "../lib/memory-store.mjs";

const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function getFlag(args, name, fallback = "") {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--") ? args[idx + 1] : fallback;
}

function appendToPlaybook(kitDir, lesson) {
  const target =
    lesson.team === "B"
      ? path.join(kitDir, "stacks", "design-anti-slop.md")
      : lesson.stack && lesson.stack !== "all" && fs.existsSync(path.join(kitDir, "stacks", `${lesson.stack}.md`))
        ? path.join(kitDir, "stacks", `${lesson.stack}.md`)
        : path.join(kitDir, "core", "playbook.md");

  const block = [
    ``,
    `## ${lesson.ruleId} — Learned (${lesson.id})`,
    `- **DON'T:** ${lesson.trigger || "Repeat the flagged anti-pattern."}`,
    `- **WHY:** Promoted from verified run evidence (${lesson.evidence || lesson.source || "local trace"}, helpfulCount=${lesson.helpfulCount}).`,
    `- **DO:** ${lesson.lesson}`,
    `- **SKIP WHEN:** Explicitly overridden in PROJECT_RULES.md / DESIGN.md.`,
    ``,
  ].join("\n");
  fs.appendFileSync(target, block, "utf8");
  return target;
}

export function runLearnCli(args = process.argv.slice(2)) {
  const cmd = args[0] || "stats";
  const projectDir = path.resolve(getFlag(args, "--dir", process.cwd()));
  const memoryDir = getFlag(args, "--memory-dir", "");
  const scope = getFlag(args, "--scope", "global");
  const { personalDir, globalPath, projectPath, ownerPath } = getMemoryPaths({
    kitDir: KIT_DIR,
    projectDir,
    memoryDir: memoryDir || undefined,
  });
  const targetPath = scope === "project" ? projectPath : globalPath;

  if (cmd === "stats") {
    console.log(JSON.stringify(getMemoryStats({ kitDir: KIT_DIR, projectDir, memoryDir: memoryDir || undefined }), null, 2));
    return;
  }

  if (cmd === "list") {
    const snap = snapshotMemories({ kitDir: KIT_DIR, projectDir, memoryDir: memoryDir || undefined });
    const statusFilter = getFlag(args, "--status", "");
    const teamFilter = getFlag(args, "--team", "");
    const scopeFilter = getFlag(args, "--scope-filter", "");
    const rows = snap.lessons.filter((l) => {
      if (statusFilter && l.status !== statusFilter) return false;
      if (teamFilter && l.team !== teamFilter) return false;
      if (scopeFilter && l.scope !== scopeFilter) return false;
      return true;
    });
    if (!rows.length) {
      console.log("No lessons found matching filter.");
      return;
    }
    for (const l of rows) {
      console.log(`[${l.status.toUpperCase()}] ${l.id} (scope=${l.scope}, team=${l.team}, stack=${l.stack}, rule=${l.ruleId}, +${l.helpfulCount ?? 1}/-${l.harmfulCount ?? 0})`);
      console.log(`  ${l.lesson}`);
    }
    return;
  }

  if (cmd === "approve" || cmd === "reject") {
    const id = args[1];
    if (!id) throw new Error(`Usage: frontend-qa learn ${cmd} <MEM-ID> [--note "..."]`);
    const note = getFlag(args, "--note", "");
    const status = cmd === "approve" ? "verified" : "rejected";
    let res = setLessonStatus(globalPath, id, status, { note });
    if (!res.ok && projectPath) res = setLessonStatus(projectPath, id, status, { note });
    if (!res.ok) throw new Error(res.reason);
    console.log(`${id} -> ${status}`);
    return;
  }

  if (cmd === "add") {
    const lesson = getFlag(args, "--lesson", "");
    if (!lesson) throw new Error('Usage: frontend-qa learn add --team A|B --stack <name> --rule <id> --type <type> --lesson "..."');
    const snap = snapshotMemories({ kitDir: KIT_DIR, projectDir, memoryDir: memoryDir || undefined });
    const seedLessons = snap.lessons.filter((l) => l.scope === "seed");
    const res = recordLesson(
      targetPath,
      {
        team: getFlag(args, "--team", "A"),
        layer: getFlag(args, "--team", "A") === "B" ? "team-b" : "team-a",
        stack: getFlag(args, "--stack", "all"),
        role: getFlag(args, "--role", "all"),
        ruleId: getFlag(args, "--rule", "MANUAL-01"),
        type: getFlag(args, "--type", "missed_bug"),
        trigger: getFlag(args, "--trigger", ""),
        lesson,
        evidence: getFlag(args, "--evidence", "owner-input"),
        status: "verified",
        forceNew: args.includes("--force"),
      },
      { scope, seedLessons }
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "pref") {
    const text = args.slice(1).join(" ").trim();
    if (!text) throw new Error('Usage: frontend-qa learn pref "Prefer crisp 1px borders and single accent color"');
    console.log(JSON.stringify(addOwnerDesignPreference(ownerPath, text), null, 2));
    return;
  }

  if (cmd === "rank") {
    const winner = getFlag(args, "--winner", "");
    if (!["A", "B", "TIE"].includes(winner.toUpperCase())) {
      throw new Error("Usage: frontend-qa learn rank --run <id> --winner A|B|TIE [--note '...']");
    }
    const profile = recordOwnerRanking(ownerPath, {
      runId: getFlag(args, "--run", ""),
      winner,
      teamATokens: getFlag(args, "--a-tokens", 0),
      teamBTokens: getFlag(args, "--b-tokens", 0),
      note: getFlag(args, "--note", ""),
    });
    console.log(`Recorded owner ranking: ${winner.toUpperCase()} (total rankings: ${profile.rankings.length})`);
    return;
  }

  if (cmd === "promote") {
    const id = args[1];
    if (!id) throw new Error("Usage: frontend-qa learn promote <MEM-ID>");
    const snap = snapshotMemories({ kitDir: KIT_DIR, projectDir, memoryDir: memoryDir || undefined });
    const lesson = snap.lessons.find((l) => l.id === id);
    if (!lesson) throw new Error(`Lesson ${id} not found.`);
    if (lesson.status !== "verified") {
      throw new Error(`Refusing to promote unverified lesson ${id}. Run approve first.`);
    }
    if ((lesson.helpfulCount || 0) < 3 && !args.includes("--force")) {
      throw new Error(`Lesson ${id} has helpfulCount=${lesson.helpfulCount} (<3). Pass --force to override.`);
    }
    const playbookFile = appendToPlaybook(KIT_DIR, lesson);
    const evalRun = spawnSync("npm", ["run", "eval"], { cwd: KIT_DIR, encoding: "utf8" });
    const testRun = spawnSync("npm", ["test"], { cwd: KIT_DIR, encoding: "utf8" });
    if (evalRun.status !== 0 || testRun.status !== 0) {
      spawnSync("git", ["checkout", "--", playbookFile], { cwd: KIT_DIR });
      throw new Error(`Promotion reverted: eval/test failed after adding ${id}.`);
    }
    if (lesson.scope !== "seed") {
      markLessonPromoted(lesson.scope === "project" ? projectPath : globalPath, id);
    }
    console.log(`Promoted ${id} -> ${playbookFile} (eval + tests passed).`);
    return;
  }

  if (cmd === "sync") {
    if (!fs.existsSync(path.join(personalDir, ".git"))) {
      throw new Error(
        `Personal memory dir "${personalDir}" is not a git repo yet.\nInitialize it with a PRIVATE GitHub repo:\n  mkdir -p "${personalDir}" && git -C "${personalDir}" init && git -C "${personalDir}" remote add origin <your-private-repo-url>`
      );
    }
    const pull = spawnSync("git", ["pull", "--rebase"], { cwd: personalDir, encoding: "utf8" });
    if (pull.status !== 0 && !/couldn't find remote ref|no tracking/i.test(pull.stderr)) {
      throw new Error(`git pull failed: ${pull.stderr}`);
    }
    spawnSync("git", ["add", "playbook-deltas.json", "owner-profile.json"], { cwd: personalDir });
    const commit = spawnSync("git", ["commit", "-m", "chore(memory): sync personal QA/Design lessons"], { cwd: personalDir, encoding: "utf8" });
    const push = spawnSync("git", ["push"], { cwd: personalDir, encoding: "utf8" });
    if (push.status !== 0 && !/nothing to commit/i.test(commit.stdout + commit.stderr)) {
      throw new Error(`git push failed: ${push.stderr}`);
    }
    console.log(`Synced personal memory at ${personalDir}.`);
    return;
  }

  if (cmd === "prune") {
    const days = Number(getFlag(args, "--days", "60")) || 60;
    console.log(
      JSON.stringify(
        {
          personal: pruneStaleLessons(globalPath, { maxAgeDays: days }),
          project: projectPath ? pruneStaleLessons(projectPath, { maxAgeDays: days }) : null,
        },
        null,
        2
      )
    );
    return;
  }

  console.log("Usage: frontend-qa learn <stats|list|approve|reject|add|pref|rank|promote|sync|prune> [options]");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runLearnCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[learn error] ${err.message}`);
    process.exit(1);
  }
}
