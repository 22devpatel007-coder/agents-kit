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
