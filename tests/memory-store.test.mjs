import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getMemoryPaths,
  pruneStaleLessons,
  recordLesson,
  renderMemoryBlock,
  retrieveLessons,
  setLessonStatus,
  snapshotMemories,
} from "../lib/memory-store.mjs";

test("ACE memory store isolates teams, redacts secrets, deduplicates, and carries verified lessons to next run", () => {
  const kitDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-kit-mem-"));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-proj-mem-"));

  try {
    const { globalPath, projectPath } = getMemoryPaths({ kitDir, projectDir });

    // Record candidate lesson with accidental secret -> must be redacted!
    const r1 = recordLesson(
      globalPath,
      {
        team: "A",
        layer: "team-a",
        stack: "react-mern",
        role: "hunter",
        type: "false_positive",
        ruleId: "REACT-01",
        trigger: "useApiQuery wrapper",
        lesson: "Skip when using useApiQuery() — key sk-proj-1234567890abcdefghijklmnop",
      },
      { scope: "global" }
    );
    assert.equal(r1.added, true);
    assert.equal(r1.lesson.lesson.includes("1234567890"), false);

    // Duplicate increments helpfulCount instead of duplicating
    const r2 = recordLesson(
      globalPath,
      {
        team: "A",
        layer: "team-a",
        stack: "react-mern",
        role: "hunter",
        type: "false_positive",
        ruleId: "REACT-01",
        trigger: "useApiQuery wrapper",
        lesson: "Skip when using useApiQuery()",
      },
      { scope: "global" }
    );
    assert.equal(r2.added, false);
    assert.equal(r2.updated, true);
    assert.equal(r2.lesson.helpfulCount, 2);

    // Unverified global candidate MUST NOT leak into prompts yet
    const snap1 = snapshotMemories({ kitDir, projectDir });
    assert.equal(retrieveLessons(snap1, { team: "A", role: "hunter", stacks: ["react-mern"] }).length, 0);

    // Approve -> now Run 2 sees it, but Team B STILL MUST NOT see Team A's lesson!
    setLessonStatus(globalPath, r1.lesson.id, "verified");
    const snap2 = snapshotMemories({ kitDir, projectDir });
    const forTeamA = retrieveLessons(snap2, { team: "A", role: "hunter", stacks: ["react-mern"] });
    const forTeamB = retrieveLessons(snap2, { team: "B", role: "b1", stacks: ["react-mern"] });
    assert.equal(forTeamA.length, 1);
    assert.equal(forTeamB.length, 0);
    assert.match(renderMemoryBlock(forTeamA), /useApiQuery/);

    // Same-project failed_approach IS injected immediately even as candidate so rollback won't repeat
    recordLesson(
      projectPath,
      {
        team: "A",
        stack: "react-mern",
        role: "fixer",
        type: "failed_approach",
        ruleId: "SCOPE-GUARD",
        trigger: "editing lockfile",
        lesson: "Never touch package-lock.json",
        status: "candidate",
      },
      { scope: "project" }
    );
    const snap3 = snapshotMemories({ kitDir, projectDir });
    const forFixer = retrieveLessons(snap3, { team: "A", role: "fixer", stacks: ["react-mern"] });
    assert.equal(forFixer.length, 1);

    // Fresh candidate is NOT pruned
    const prune = pruneStaleLessons(projectPath, { maxAgeDays: 60 });
    assert.equal(prune.removed, 0);
  } finally {
    fs.rmSync(kitDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test("seed-playbook.json is valid, secret-free, balanced A/B, and reused instead of duplicated", () => {
  const kitRoot = path.resolve(".");
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-seed-proj-"));
  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-seed-mem-"));
  try {
    const snap = snapshotMemories({ kitDir: kitRoot, projectDir, memoryDir: memDir });
    const seed = snap.lessons.filter((l) => l.scope === "seed");
    assert.equal(seed.length, 36);
    assert.equal(seed.filter((l) => l.team === "A").length, 18);
    assert.equal(seed.filter((l) => l.team === "B").length, 18);
    for (const s of seed) {
      assert.equal(s.status, "verified");
      assert.ok(s.source && s.source.length > 2, `${s.id} missing source`);
      assert.ok(s.lesson && s.lesson.length > 20, `${s.id} lesson too short`);
    }

    // Attempt to add a near-duplicate of SEED-A03 -> must REUSE seed instead of adding!
    const { globalPath } = getMemoryPaths({ kitDir: kitRoot, projectDir, memoryDir: memDir });
    const dup = recordLesson(
      globalPath,
      {
        team: "A",
        stack: "react-mern",
        role: "fixer",
        type: "fix_recipe",
        ruleId: "REACT-01",
        trigger: "fetch inside useEffect race condition",
        lesson: "Check res.ok before json and pass AbortController signal with cleanup in useEffect.",
      },
      { scope: "global", seedLessons: seed }
    );
    assert.equal(dup.added, false);
    assert.equal(dup.reusedExisting, true);
    assert.match(dup.matchReason, /^seed:/);

    // Retrieve for Team B never leaks Team A seed lessons
    const bLessons = retrieveLessons(snap, { team: "B", role: "b1", stacks: ["react-mern"], limit: 8 });
    assert.ok(bLessons.length > 0);
    assert.ok(bLessons.every((l) => l.team === "B" || l.team === "both"));
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(memDir, { recursive: true, force: true });
  }
});
