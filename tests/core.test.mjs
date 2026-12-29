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

test("detectSecretsInText catches multi-line PEM private key blocks with accurate line number", () => {
  const pem = [
    "const header = 'ok';",
    "const comment = 'line2';",
    "const key = `-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEA1234567890",
    "-----END RSA PRIVATE KEY-----`;",
  ].join("\n");
  const hits = detectSecretsInText(pem);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].kind, "private-key-block");
  assert.equal(hits[0].line, 3);

  const redacted = redactSecrets(pem);
  assert.equal(detectSecretsInText(redacted).length, 0);
});

test("evaluateScopeGuard scans newly created untracked files for forbidden suppressions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-untracked-"));
  try {
    fs.writeFileSync(path.join(tmp, "new-helper.ts"), "// @ts-ignore\nexport const x = 1;\n", "utf8");
    const res = evaluateScopeGuard(
      { files: [], untrackedFiles: ["new-helper.ts"], filesChanged: 1, totalLines: 2, rawDiff: "" },
      { cwd: tmp, maxDiffLines: 300, maxFilesChanged: 8 }
    );
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.includes("new-helper.ts") && v.includes("ts-ignore")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("audit.mjs catches broader innerHTML/outerHTML/insertAdjacentHTML and balanced JSX hydration risk", async () => {
  const { runStaticScan } = await import("../scripts/audit.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-audit-fixes-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "app.js"),
      [
        'el.innerHTML = "<div>" + userName;',
        "el.innerHTML = userHtml;",
        "el.outerHTML = dynamicCard;",
        'el.insertAdjacentHTML("beforeend", userRow);',
        'el.innerHTML = "<p>static</p>";', // must NOT flag pure static literal
      ].join("\n"),
      "utf8"
    );
    const vanillaHits = runStaticScan(tmp, ["vanilla-web"]).filter((f) => f.ruleId === "VANILLA-01-INNER-HTML");
    assert.equal(vanillaHits.length, 4);

    const tmpNext = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-next-hyd-"));
    try {
      fs.writeFileSync(path.join(tmpNext, "package.json"), JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }));
      fs.mkdirSync(path.join(tmpNext, "app"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpNext, "app/Widget.tsx"),
        [
          "export function Widget() {",
          "  const items = [1, 2].map((n) => (n + 1));",
          "  return (",
          "    <div>",
          "      <span>{items.join(',')}</span>",
          "      <button onClick={() => localStorage.setItem('k', 'v')}>Save</button>",
          "      <time>{Date.now()}</time>",
          "    </div>",
          "  );",
          "}",
        ].join("\n"),
        "utf8"
      );
      const hydHits = runStaticScan(tmpNext, ["nextjs", "react-mern"]).filter((f) => f.ruleId === "NEXT-02-HYDRATION-RISK");
      assert.equal(hydHits.length, 1);
      assert.equal(hydHits[0].line, 7);
    } finally {
      fs.rmSync(tmpNext, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("custom CLI adapter shell-quotes model and role placeholders safely", async () => {
  const { runAdapterWithMeta } = await import("../adapters/cli-runner.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-shell-"));
  const marker = path.join(tmp, "injected");
  try {
    const res = await runAdapterWithMeta({
      adapter: "custom",
      prompt: "hello",
      cwd: tmp,
      mode: "read",
      role: "hunter",
      model: `safe; touch ${marker}`,
      customCmd: "node -e \"console.log(process.argv[1])\" {{model}}",
    });
    assert.equal(fs.existsSync(marker), false, "shell injection marker must NOT be created");
    assert.match(res.raw, /safe; touch/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
