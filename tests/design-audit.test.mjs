import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { contrastRatio, runDesignAudit } from "../scripts/design-audit.mjs";

test("contrastRatio matches exact W3C WCAG 2.2 luminance math", () => {
  assert.equal(contrastRatio("#000000", "#ffffff"), 21);
  assert.equal(contrastRatio("#ffffff", "#ffffff"), 1);
  // #9ca3af (Tailwind gray-400) on white fails 4.5:1 AA
  assert.ok(contrastRatio("#9ca3af", "#ffffff") < 3);
  // #334155 (Tailwind slate-700) on white passes 7:1 AAA
  assert.ok(contrastRatio("#334155", "#ffffff") > 9);
});

test("design-audit catches AI-slop buggy fixture and passes clean fixture with 0 findings", async () => {
  const buggy = await runDesignAudit({ dir: path.resolve("evals/fixtures/design-slop-buggy") });
  assert.equal(buggy.passed, false);
  assert.ok(buggy.slopScore >= 50);
  const rules = new Set(buggy.findings.map((f) => f.ruleId));
  assert.ok(rules.has("SLOP-COLOR-01"));
  assert.ok(rules.has("SLOP-TYPE-02"));
  assert.ok(rules.has("SLOP-COPY-01"));
  assert.ok(rules.has("SLOP-A11Y-01"));

  const clean = await runDesignAudit({ dir: path.resolve("evals/fixtures/design-clean") });
  assert.equal(clean.passed, true);
  assert.equal(clean.slopScore, 0);
  assert.equal(clean.findings.length, 0);
});

test("SLOP-VISUAL-02 does not double-count -webkit-backdrop-filter vendor prefix pairs", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { runStaticDesignScan } = await import("../scripts/design-audit.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-glass-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "styles.css"),
      [
        ".nav { -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); }",
        ".modal { -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); }",
      ].join("\n"),
      "utf8"
    );
    const res = runStaticDesignScan(tmp);
    assert.equal(res.fingerprint.backdropBlurCount, 2);
    assert.equal(res.findings.some((f) => f.ruleId === "SLOP-VISUAL-02"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkRootTokenContrast catches failing :root tokens (like --ink-3 on --bg) and resolves var() aliases", async () => {
  const { checkRootTokenContrast } = await import("../scripts/design-audit.mjs");
  const css = `
    :root {
      --bg: #08080A;
      --surface: #121216;
      --ink: #f8fafc;
      --ink-3: #64646D;
      --muted: var(--ink-3);
    }
  `;
  const hits = checkRootTokenContrast(css, "src/index.css");
  assert.equal(hits.length, 2); // --ink-3 and --muted alias both fail 4.5:1 on #08080A
  assert.ok(hits.every((h) => h.ruleId === "SLOP-A11Y-01"));
  assert.ok(hits.some((h) => h.message.includes("--ink-3") && h.message.includes("#64646D")));
});

test("SLOP-TYPE-01 allows Inter when paired with a distinct display font", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const { runStaticDesignScan } = await import("../scripts/design-audit.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fqa-font-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "theme.css"),
      "h1 { font-family: 'Space Grotesk', sans-serif; }\nbody { font-family: 'Inter', sans-serif; }\n",
      "utf8"
    );
    const res = runStaticDesignScan(tmp);
    assert.equal(res.findings.some((f) => f.ruleId === "SLOP-TYPE-01"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
