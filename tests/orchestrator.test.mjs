import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { runQaTeam } from "../bin/qa-team.mjs";
import { runEvals } from "../scripts/run-evals.mjs";

function initTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-orch-"));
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

const BUGGY_HTML = `<!DOCTYPE html>
<html lang="en">
<head></head>
<body>
  <a href="https://example.com" target="_blank">Open</a>
  <div id="out"></div>
  <script src="app.js"></script>
</body>
</html>
`;

const CLEAN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Fixed App</title>
</head>
<body>
  <a href="https://example.com" target="_blank" rel="noopener noreferrer">Open</a>
  <div id="out"></div>
  <script src="app.js" defer></script>
</body>
</html>
`;

test("orchestrator completes full PASS flow with isolated branch, schema retry, and report", async () => {
  const dir = initTempRepo({
    "index.html": BUGGY_HTML,
    "app.js": 'const out = document.getElementById("out"); if (out) out.textContent = "ok";\n',
  });
  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-mem-"));
  let hunterTries = 0;

  try {
    const res = await runQaTeam({
      dir,
      memoryKitDir: memDir,
      cli: "mock",
      skipScripts: true,
      maxLoops: 2,
      mockHandler: ({ role, cwd }) => {
        if (role === "hunter") {
          hunterTries++;
          if (hunterTries === 1) return "not json at all!"; // forces 1 schema retry
          return JSON.stringify({
            agent: "hunter",
            summary: "Found missing viewport/title and noopener.",
            tickets: [
              {
                id: "BUG-001",
                severity: "major",
                ruleId: "CORE-07-HTML-VIEWPORT",
                file: "index.html",
                line: 2,
                title: "Missing viewport/title and rel=noopener",
                evidence: "index.html lacks meta viewport, title, and rel=noopener",
              },
              {
                id: "BUG-FAKE",
                severity: "major",
                ruleId: "CORE-01",
                file: "nonexistent.js",
                line: 1,
                title: "Hallucinated file",
                evidence: "fake",
              },
            ],
          });
        }
        if (role === "lead-filter") {
          return JSON.stringify({
            agent: "lead-filter",
            summary: "Approved BUG-001.",
            approvedTickets: [
              {
                id: "BUG-001",
                severity: "major",
                ruleId: "CORE-07-HTML-VIEWPORT",
                file: "index.html",
                line: 2,
                title: "Missing viewport/title and rel=noopener",
                evidence: "index.html lacks meta viewport, title, and rel=noopener",
              },
            ],
            droppedTickets: [],
          });
        }
        if (role === "fixer") {
          fs.writeFileSync(path.join(cwd, "index.html"), CLEAN_HTML, "utf8");
          return JSON.stringify({
            agent: "fixer",
            summary: "Added viewport, title, noopener, and defer.",
            fixedTicketIds: ["BUG-001"],
            skippedTickets: [],
          });
        }
        if (role === "lead-verify") {
          return JSON.stringify({
            agent: "lead-verify",
            status: "PASS",
            summary: "Verified clean.",
            verifiedTicketIds: ["BUG-001"],
            remainingTickets: [],
          });
        }
        throw new Error(`Unexpected role ${role}`);
      },
    });

    assert.equal(hunterTries, 2); // confirms schema retry worked
    assert.equal(res.verdict, "PASS");
    assert.ok(res.branch?.startsWith("qa/auto-fix-"));
    assert.equal(res.finalAudit.passed, true);
    assert.ok(res.droppedTickets.some((d) => d.id === "BUG-FAKE")); // confirms grounding dropped hallucinated file
    assert.ok(fs.existsSync(res.reportPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(memDir, { recursive: true, force: true });
  }
});

test("orchestrator rolls back automatically when fixer causes a regression", async () => {
  const dir = initTempRepo({
    "index.html": CLEAN_HTML,
    "app.js": 'const out = document.getElementById("out"); if (out) out.textContent = "ok";\n',
  });

  try {
    const res = await runQaTeam({
      dir,
      cli: "mock",
      skipScripts: true,
      maxLoops: 1,
      mockHandler: ({ role, cwd }) => {
        if (role === "hunter") {
          return JSON.stringify({
            agent: "hunter",
            summary: "check",
            tickets: [
              { id: "BUG-1", severity: "polish", ruleId: "CORE-01", file: "app.js", line: 1, title: "Polish", evidence: "x" },
            ],
          });
        }
        if (role === "lead-filter") {
          return JSON.stringify({
            agent: "lead-filter",
            summary: "approve",
            approvedTickets: [
              { id: "BUG-1", severity: "polish", ruleId: "CORE-01", file: "app.js", line: 1, title: "Polish", evidence: "x" },
            ],
            droppedTickets: [],
          });
        }
        if (role === "fixer") {
          // Introduce XSS regression!
          fs.writeFileSync(path.join(cwd, "app.js"), "out.innerHTML = `<b>${userInput}</b>`;\n", "utf8");
          return JSON.stringify({ agent: "fixer", summary: "bad fix", fixedTicketIds: ["BUG-1"] });
        }
        throw new Error(`Unexpected role ${role}`);
      },
    });

    assert.equal(res.verdict, "NEEDS_HUMAN");
    assert.match(res.notes, /rolled back/i);
    // Confirm file was actually restored!
    const restored = fs.readFileSync(path.join(dir, "app.js"), "utf8");
    assert.equal(restored.includes("innerHTML"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("eval bench hits 100% recall and 0 false positives across all 5 stacks", async () => {
  const res = await runEvals();
  assert.equal(res.ok, true, JSON.stringify(res.details, null, 2));
  assert.equal(res.recall, 1);
  assert.equal(res.falsePositives, 0);
  assert.equal(res.stackMismatches, 0);
});
