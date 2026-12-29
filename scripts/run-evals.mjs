#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAudit } from "./audit.mjs";
import { runDesignAudit } from "./design-audit.mjs";

const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function runEvals({ kitDir = KIT_DIR } = {}) {
  const manifestPath = path.join(kitDir, "evals", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  let expectedTotal = 0;
  let caughtTotal = 0;
  let falsePositives = 0;
  let stackMismatches = 0;
  const details = [];

  for (const fx of manifest.fixtures) {
    const absDir = path.join(kitDir, fx.dir);
    const audit = await runAudit({ dir: absDir, skipScripts: true });
    const foundRuleIds = new Set(audit.staticFindings.map((f) => f.ruleId));

    const missingRules = fx.mustDetectRuleIds.filter((id) => !foundRuleIds.has(id));
    const missingStacks = fx.expectedStacks.filter((s) => !audit.stacks.includes(s));

    expectedTotal += fx.mustDetectRuleIds.length;
    caughtTotal += fx.mustDetectRuleIds.length - missingRules.length;
    stackMismatches += missingStacks.length;

    if (fx.expectPass && !audit.passed) {
      falsePositives += audit.score.blockerCount + audit.score.majorCount;
    }

    const ok = missingRules.length === 0 && missingStacks.length === 0 && audit.passed === fx.expectPass;
    details.push({
      suite: "qa",
      name: fx.name,
      ok,
      stacks: audit.stacks,
      missingStacks,
      missingRules,
      foundRuleIds: Array.from(foundRuleIds),
      expectPass: fx.expectPass,
      actualPass: audit.passed,
    });
  }

  for (const fx of manifest.designFixtures ?? []) {
    const absDir = path.join(kitDir, fx.dir);
    const dAudit = await runDesignAudit({ dir: absDir });
    const foundRuleIds = new Set(dAudit.findings.map((f) => f.ruleId));
    const missingRules = fx.mustDetectRuleIds.filter((id) => !foundRuleIds.has(id));

    expectedTotal += fx.mustDetectRuleIds.length;
    caughtTotal += fx.mustDetectRuleIds.length - missingRules.length;

    if (fx.expectPass && !dAudit.passed) {
      falsePositives += dAudit.findings.length;
    }

    const ok = missingRules.length === 0 && dAudit.passed === fx.expectPass;
    details.push({
      suite: "design",
      name: fx.name,
      ok,
      stacks: ["design"],
      missingStacks: [],
      missingRules,
      foundRuleIds: Array.from(foundRuleIds),
      expectPass: fx.expectPass,
      actualPass: dAudit.passed,
      slopScore: dAudit.slopScore,
    });
  }

  const recall = expectedTotal === 0 ? 1 : caughtTotal / expectedTotal;
  const allOk = details.every((d) => d.ok);

  return { ok: allOk, recall, expectedTotal, caughtTotal, falsePositives, stackMismatches, details };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = await runEvals();
  console.log(`\nFrontend QA & Design Eval Bench v2 — ${res.ok ? "ALL PASS" : "FAIL"}`);
  console.log(
    `Recall: ${(res.recall * 100).toFixed(1)}% (${res.caughtTotal}/${res.expectedTotal}) | False positives on clean fixtures: ${res.falsePositives} | Stack misses: ${res.stackMismatches}\n`
  );
  for (const d of res.details) {
    const tag = d.ok ? "PASS" : "FAIL";
    const extra = d.suite === "design" ? `slopScore=${d.slopScore}` : `stacks: ${d.stacks.join(", ")}`;
    console.log(`  [${tag}] (${d.suite}) ${d.name} (${extra})`);
    if (d.missingStacks.length) console.log(`         missing stacks: ${d.missingStacks.join(", ")}`);
    if (d.missingRules.length) console.log(`         missing rules:  ${d.missingRules.join(", ")}`);
    if (d.expectPass !== d.actualPass) {
      console.log(`         expected pass=${d.expectPass}, got pass=${d.actualPass} (found: ${d.foundRuleIds.join(", ")})`);
    }
  }
  process.exit(res.ok ? 0 : 1);
}
