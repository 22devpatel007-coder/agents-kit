import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runQaTeam } from "../bin/qa-team.mjs";
import { rollbackTo, snapshotUntracked } from "../lib/git-safety.mjs";

function initTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-par-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  spawnSync("git", ["init", "-b", "main"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "qa-test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "QA Test"], { cwd: dir });
  spawnSync("git", ["add", "-A"], { cwd: dir });
  spawnSync("git", ["commit", "-m", "initial"], { cwd: dir });
  return dir;
}

const SLOP_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Slop</title></head>
<body>
  <h1 class="bg-clip-text text-transparent">Supercharge your workflow</h1>
  <a href="https://example.com" target="_blank">Go</a>
</body>
</html>
`;

test("parallel Team A + Team B run in isolated worktree, rank fewest tokens #1, keep Super Agent dormant, and write dashboard", async () => {
  const dir = initTempRepo({ "index.html": SLOP_HTML });
  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-pmem-"));
  const rolesSeen = [];

  try {
    const res = await runQaTeam({
      dir,
      memoryKitDir: memDir,
      cli: "mock",
      preset: "delivery",
      skipScripts: true,
      maxLoops: 1,
      mockHandler: ({ role, cwd }) => {
        rolesSeen.push(role);
        if (role === "hunter") {
          return {
            raw: JSON.stringify({
              agent: "hunter",
              summary: "Found missing rel=noopener.",
              tickets: [{ id: "BUG-1", severity: "major", ruleId: "CORE-05", file: "index.html", line: 6, title: "Missing noopener", evidence: "target=_blank" }],
            }),
            usage: { inputTokens: 800, outputTokens: 200, totalTokens: 1000 },
          };
        }
        if (role === "lead-filter") {
          return {
            raw: JSON.stringify({
              agent: "lead-filter",
              summary: "Approved BUG-1.",
              approvedTickets: [{ id: "BUG-1", severity: "major", ruleId: "CORE-05", file: "index.html", line: 6, title: "Missing noopener", evidence: "target=_blank" }],
              droppedTickets: [],
            }),
            usage: { inputTokens: 500, outputTokens: 100, totalTokens: 600 },
          };
        }
        if (role === "fixer") {
          // Edits worktree, NOT owner's main checkout!
          fs.writeFileSync(path.join(cwd, "index.html"), SLOP_HTML.replace('target="_blank"', 'target="_blank" rel="noopener noreferrer"'), "utf8");
          return {
            raw: JSON.stringify({ agent: "fixer", summary: "Added noopener.", fixedTicketIds: ["BUG-1"], skippedTickets: [] }),
            usage: { inputTokens: 700, outputTokens: 150, totalTokens: 850 },
          };
        }
        if (role === "lead-verify") {
          return {
            raw: JSON.stringify({ agent: "lead-verify", status: "PASS", summary: "Clean.", verifiedTicketIds: ["BUG-1"], remainingTickets: [] }),
            usage: { inputTokens: 400, outputTokens: 80, totalTokens: 480 },
          };
        }
        if (role === "b1-slop-auditor") {
          return {
            raw: JSON.stringify({
              agent: "b1-slop-auditor",
              summary: "Detected gradient text + AI copy.",
              slopScore: 55,
              findings: [{ id: "SLOP-1", severity: "major", area: "hero", ruleId: "SLOP-COLOR-02", file: "index.html", line: 5, title: "Gradient text H1", evidence: "bg-clip-text" }],
            }),
            usage: { inputTokens: 300, outputTokens: 90, totalTokens: 390 },
          };
        }
        if (role === "b3-filter") {
          return {
            raw: JSON.stringify({
              agent: "b3-design-director",
              mode: "filter",
              status: "PASS",
              summary: "Approved SLOP-1.",
              approvedFindings: [{ id: "SLOP-1", severity: "major", area: "hero", ruleId: "SLOP-COLOR-02", file: "index.html", line: 5, title: "Gradient text H1", evidence: "bg-clip-text" }],
              droppedFindings: [],
            }),
            usage: { inputTokens: 250, outputTokens: 60, totalTokens: 310 },
          };
        }
        if (role === "b2-design-fixer") {
          return {
            raw: JSON.stringify({
              agent: "b2-design-fixer",
              summary: "Solid dark heading + tokens.",
              mode: "proposal",
              proposals: [{ findingId: "SLOP-1", file: "index.html", before: "bg-clip-text text-transparent", after: "text-[#0f172a]", rationale: "Contrast + clarity" }],
              designTokens: { cssRoot: ":root { --ink: #0f172a; --accent: #0f766e; }", fontPairing: "Space Grotesk + Plus Jakarta Sans", paletteSummary: "Neutral + teal" },
            }),
            usage: { inputTokens: 320, outputTokens: 110, totalTokens: 430 },
          };
        }
        if (role === "b3-verify") {
          return {
            raw: JSON.stringify({
              agent: "b3-design-director",
              mode: "verify",
              status: "PASS",
              summary: "Verified clean design plan.",
              actionPlan: ["Apply :root tokens", "Replace gradient H1"],
              tasteLessons: ["Prefer solid high-contrast headings over gradient clipping."],
            }),
            usage: { inputTokens: 200, outputTokens: 60, totalTokens: 260 },
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    });

    assert.equal(res.verdict, "PASS");
    assert.equal(res.teamB.verdict, "PASS");
    assert.equal(rolesSeen.includes("super-agent"), false); // Dormant! 0 tokens spent
    assert.equal(res.tokens.byTeam.super.totalTokens, 0);
    // Team B used fewer tokens (1390 vs 2930) -> Rank #1
    assert.equal(res.comparison.teams[0].team, "B");
    assert.equal(res.comparison.teams[0].tokenRank, 1);
    assert.equal(res.comparison.ownerStatus, "PENDING_OWNER_DECISION");
    assert.ok(fs.existsSync(res.designReportPath));
    assert.ok(fs.existsSync(res.ownerDecisionPath));
    assert.ok(fs.existsSync(res.ownerDashboardPath));
    // Verify copy-paste manual commands include exact candidate IDs + rank token counts
    assert.ok(res.savedCandidates.length >= 1);
    assert.ok(res.manualCommands.some((m) => m.cmd.includes(`frontend-qa learn approve ${res.savedCandidates[0].id}`)));
    assert.ok(res.manualCommands.some((m) => m.cmd.includes("--a-tokens 2930 --b-tokens 1390")));
    assert.match(fs.readFileSync(res.reportPath, "utf8"), /Manual Next Steps \(Copy & Paste\)/);
    assert.match(fs.readFileSync(res.ownerDecisionPath, "utf8"), /Manual Next Steps \(Copy & Paste\)/);
    // Owner's main working tree was NOT mutated (Team A edited isolated worktree!)
    const mainHtml = fs.readFileSync(path.join(dir, "index.html"), "utf8");
    assert.equal(mainHtml.includes("noopener"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(memDir, { recursive: true, force: true });
  }
});

test("both teams stuck triggers immediate HARD STOP and disqualifies stuck teams without waking Super Agent", async () => {
  const dir = initTempRepo({ "index.html": SLOP_HTML });
  let superCalled = false;

  try {
    const res = await runQaTeam({
      dir,
      cli: "mock",
      preset: "delivery",
      skipScripts: true,
      maxLoops: 1,
      mockHandler: ({ role }) => {
        if (role === "super-agent") {
          superCalled = true;
          throw new Error("Super agent must NOT run when both teams are stuck!");
        }
        if (role === "hunter" || role === "b1-slop-auditor") return "INVALID JSON!!!";
        throw new Error(`Unexpected role ${role}`);
      },
    });

    assert.equal(res.bothStuck, true);
    assert.equal(res.verdict, "ESCALATE_OWNER");
    assert.equal(superCalled, false);
    assert.equal(res.comparison.teams.every((t) => t.tokenRank === null), true); // both DQ
    const doc = fs.readFileSync(res.ownerDecisionPath, "utf8");
    assert.match(doc, /HARD STOP/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("single team stuck invokes dormant Super Agent once with UNBLOCK/ESCALATE_OWNER", async () => {
  const dir = initTempRepo({ "index.html": SLOP_HTML });
  let superCalls = 0;

  try {
    const res = await runQaTeam({
      dir,
      cli: "mock",
      preset: "delivery",
      skipScripts: true,
      maxLoops: 1,
      mockHandler: ({ role }) => {
        if (role === "hunter") return "BAD JSON"; // Team A gets stuck
        if (role === "b1-slop-auditor") {
          return JSON.stringify({ agent: "b1-slop-auditor", summary: "ok", slopScore: 5, findings: [] });
        }
        if (role === "b3-filter") {
          return JSON.stringify({ agent: "b3-design-director", mode: "filter", status: "PASS", summary: "clean", approvedFindings: [], droppedFindings: [] });
        }
        if (role === "super-agent") {
          superCalls++;
          return JSON.stringify({
            agent: "super-agent",
            decision: "ESCALATE_OWNER",
            diagnosis: "Team A failed JSON output twice.",
            instruction: "Retry with a different CLI adapter.",
            confidence: 0.9,
            ownerOptions: [{ id: "A", label: "Switch hunter CLI", impact: "Fixes schema failure" }],
          });
        }
        throw new Error(`Unexpected role ${role}`);
      },
    });

    assert.equal(res.bothStuck, false);
    assert.equal(superCalls, 1);
    assert.equal(res.escalations[0].decision, "ESCALATE_OWNER");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rollbackTo preserves pre-existing untracked user files under --allow-dirty", () => {
  const dir = initTempRepo({ "tracked.txt": "v1\n" });
  try {
    fs.writeFileSync(path.join(dir, "user-notes.txt"), "keep me!", "utf8");
    const protectedFiles = snapshotUntracked(dir);
    fs.writeFileSync(path.join(dir, "tracked.txt"), "v2\n", "utf8");
    fs.writeFileSync(path.join(dir, "agent-junk.txt"), "remove me!", "utf8");

    rollbackTo(dir, "HEAD", protectedFiles);
    assert.equal(fs.readFileSync(path.join(dir, "tracked.txt"), "utf8"), "v1\n");
    assert.equal(fs.existsSync(path.join(dir, "user-notes.txt")), true);
    assert.equal(fs.existsSync(path.join(dir, "agent-junk.txt")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
