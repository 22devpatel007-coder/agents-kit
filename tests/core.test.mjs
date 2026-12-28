import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractJson, groundTickets, validateHunterOutput } from "../schemas/contracts.mjs";
import { redactSecrets, isSensitiveFile, detectSecretsInText } from "../lib/secret-guard.mjs";
import { evaluateScopeGuard } from "../lib/git-safety.mjs";
import { detectStack } from "../lib/detect-stack.mjs";

test("extractJson unwraps markdown fences and CLI envelopes", () => {
  const fenced = 'Here is my analysis:\n```json\n{"agent":"hunter","summary":"ok","tickets":[]}\n```';
  assert.equal(extractJson(fenced).agent, "hunter");

  const envelope = JSON.stringify({
    type: "result",
    result: '```json\n{"agent":"lead-verify","status":"PASS","summary":"clean","remainingTickets":[]}\n```',
  });
  assert.equal(extractJson(envelope).status, "PASS");
});

test("groundTickets drops hallucinated files, path traversal, out-of-range lines, and duplicates", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-ground-"));
  try {
    fs.writeFileSync(path.join(tmp, "app.js"), "line1\nline2\nline3\n", "utf8");
    const raw = [
      { id: "T1", severity: "blocker", file: "app.js", line: 2, title: "Real bug", evidence: "x" },
      { id: "T2", severity: "blocker", file: "app.js", line: 2, title: "Real bug", evidence: "x" }, // duplicate
      { id: "T3", severity: "major", file: "ghost.js", line: 1, title: "Ghost", evidence: "x" }, // missing file
      { id: "T4", severity: "major", file: "../etc/passwd", line: 1, title: "Traversal", evidence: "x" }, // traversal
      { id: "T5", severity: "polish", file: "app.js", line: 99, title: "Bad line", evidence: "x" }, // out of range
    ];
    const { valid, dropped } = groundTickets(raw, tmp);
    assert.equal(valid.length, 1);
    assert.equal(valid[0].id, "T1");
    assert.equal(dropped.length, 4);

    const hunter = validateHunterOutput(JSON.stringify({ agent: "hunter", summary: "s", tickets: raw }), tmp);
    assert.equal(hunter.tickets.length, 1);
    assert.equal(hunter.dropped.length, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("secret-guard excludes sensitive files and redacts credentials", () => {
  assert.equal(isSensitiveFile(".env"), true);
  assert.equal(isSensitiveFile(".env.local"), true);
  assert.equal(isSensitiveFile(".env.example"), false);
  assert.equal(isSensitiveFile("certs/prod.pem"), true);
  assert.equal(isSensitiveFile("src/App.jsx"), false);

  const sample = 'const uri = "mongodb+srv://admin:supersecret@cluster0.example.net/app";\nconst k = "sk-proj-1234567890abcdefghij";';
  const redacted = redactSecrets(sample);
  assert.equal(redacted.includes("supersecret"), false);
  assert.equal(redacted.includes("1234567890abcdefghij"), false);
  assert.ok(detectSecretsInText(sample).length >= 2);
});

test("evaluateScopeGuard catches doNotTouch, diff budget, and forbidden suppressions", () => {
  const res = evaluateScopeGuard(
    {
      files: [{ file: "src/legacy/old.js", added: 4, removed: 1 }],
      untrackedFiles: [],
      filesChanged: 1,
      totalLines: 5,
      rawDiff: "+// eslint-disable-next-line react-hooks/exhaustive-deps\n+const x = 1;",
    },
    { doNotTouch: ["src/legacy/**"], maxDiffLines: 300, maxFilesChanged: 8 }
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.includes("doNotTouch")));
  assert.ok(res.violations.some((v) => v.includes("eslint-disable")));

  const overBudget = evaluateScopeGuard(
    { files: [{ file: "a.js", added: 400, removed: 0 }], untrackedFiles: [], filesChanged: 1, totalLines: 400, rawDiff: "" },
    { maxDiffLines: 100, maxFilesChanged: 5 }
  );
  assert.equal(overBudget.ok, false);
  assert.ok(overBudget.violations.some((v) => v.includes("Diff budget")));
});

test("detectStack identifies MERN monorepo and vanilla projects accurately", () => {
  const tmpMern = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-mern-"));
  const tmpVanilla = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-van-"));
  try {
    fs.mkdirSync(path.join(tmpMern, "client"), { recursive: true });
    fs.mkdirSync(path.join(tmpMern, "server"), { recursive: true });
    fs.writeFileSync(path.join(tmpMern, "client/package.json"), JSON.stringify({ dependencies: { react: "19.0.0", tailwindcss: "4.0.0" } }));
    fs.writeFileSync(path.join(tmpMern, "server/package.json"), JSON.stringify({ dependencies: { express: "5.0.0", mongoose: "8.0.0" } }));
    const mern = detectStack(tmpMern);
    assert.ok(mern.stacks.includes("react-mern"));
    assert.ok(mern.stacks.includes("tailwind"));
    assert.equal(mern.hasBackend, true);

    fs.writeFileSync(path.join(tmpVanilla, "index.html"), "<!doctype html><html><head><title>Hi</title></head><body></body></html>");
    const van = detectStack(tmpVanilla);
    assert.deepEqual(van.stacks, ["vanilla-web"]);
  } finally {
    fs.rmSync(tmpMern, { recursive: true, force: true });
    fs.rmSync(tmpVanilla, { recursive: true, force: true });
  }
});
