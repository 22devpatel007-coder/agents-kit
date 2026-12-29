#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAudit } from "../scripts/audit.mjs";
import { runDesignAudit } from "../scripts/design-audit.mjs";
import { runAdapterWithMeta, listSupportedClis } from "../adapters/cli-runner.mjs";
import { buildAgentPrompt, parseProjectRules } from "../lib/context-builder.mjs";
import {
  cleanupWorktree,
  commitSnapshot,
  createIsolatedWorktree,
  evaluateScopeGuard,
  getDiffStats,
  getHeadCommit,
  prepareSafetyBranch,
  rollbackTo,
} from "../lib/git-safety.mjs";
import { getMemoryPaths, recordLesson, snapshotMemories } from "../lib/memory-store.mjs";
import {
  buildManualCommands,
  buildTeamComparison,
  formatManualCommandsText,
  writeDesignReport,
  writeOwnerDecisionDocs,
} from "../lib/scoreboard.mjs";
import { createTokenLedger, extractUsageFromOutput } from "../lib/token-tracker.mjs";
import { createTracer, writeQaReport } from "../lib/tracer.mjs";
import { getJsonSchemaForRole } from "../schemas/json-schemas.mjs";
import {
  validateB1SlopOutput,
  validateB2DesignFixerOutput,
  validateB3DirectorOutput,
  validateFixerOutput,
  validateHunterOutput,
  validateLeadFilterOutput,
  validateLeadVerifyOutput,
  validateSuperAgentOutput,
} from "../schemas/contracts.mjs";

const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function scoreAudit(audit) {
  return (audit?.score?.blockerCount ?? 0) * 10 + (audit?.score?.majorCount ?? 0) * 3 + (audit?.score?.polishCount ?? 0);
}

/**
 * Calls an adapter + tracks exact/estimated tokens + checks --max-tokens budget
 * + validates strict JSON schema with 1 automatic formatting retry.
 */
async function callValidated({
  team,
  adapter,
  role,
  mode,
  prompt,
  cwd,
  attempt,
  validator,
  customCmd,
  timeoutMs,
  mockHandler,
  model,
  effort,
  tracer,
  ledger,
}) {
  tracer.writeFile(`prompts/${role}-attempt-${attempt}.md`, prompt);
  const jsonSchema = getJsonSchemaForRole(role);
  let lastErr;

  for (let tryNum = 1; tryNum <= 2; tryNum++) {
    const budget = ledger.checkBudget();
    if (!budget.ok) {
      throw new Error(`TOKEN_BUDGET_EXCEEDED: used ${budget.used} / limit ${budget.limit}`);
    }

    const activePrompt =
      tryNum === 1
        ? prompt
        : `${prompt}\n\n## FORMAT ERROR RETRY\nYour previous output failed JSON/schema validation: ${lastErr.message}\nReturn ONLY the valid JSON object with no extra prose.`;

    const started = Date.now();
    const meta = await runAdapterWithMeta({
      adapter,
      prompt: activePrompt,
      cwd,
      mode,
      role,
      attempt,
      customCmd,
      timeoutMs,
      mockHandler,
      jsonSchema,
      model,
      effort,
    });
    const durationMs = Date.now() - started;

    const usage = extractUsageFromOutput({
      adapter,
      raw: meta.raw,
      promptText: activePrompt,
      apiUsage: meta.apiUsage,
      mockUsage: meta.mockUsage,
    });
    ledger.record({ team, role, adapter, attempt, durationMs, usage });

    tracer.writeFile(`raw/${role}-attempt-${attempt}-try-${tryNum}.txt`, typeof meta.raw === "string" ? meta.raw : JSON.stringify(meta.raw, null, 2));
    if (meta.softDenied) {
      tracer.record("soft-denied", { team, role, attempt, stderr: String(meta.stderr || "").slice(0, 300) });
    }

    try {
      const parsed = validator(meta.raw, cwd);
      tracer.writeFile(`parsed/${role}-attempt-${attempt}.json`, parsed);
      return parsed;
    } catch (err) {
      lastErr = err;
      tracer.record("schema-retry", { team, role, attempt, tryNum, error: err.message });
    }
  }

  throw new Error(`STUCK_SCHEMA: Agent "${role}" failed schema validation after 2 tries: ${lastErr.message}`);
}

async function runTeamA({
  projectDir,
  workDir,
  safety,
  url,
  initialAudit,
  rules,
  adapters,
  models,
  customCmd,
  timeoutMs,
  maxLoops,
  skipScripts,
  mockHandler,
  memorySnapshot,
  tracer,
  ledger,
}) {
  const result = {
    team: "A",
    verdict: "NEEDS_HUMAN",
    branch: safety.branchName ?? null,
    attempts: 0,
    approvedTickets: [],
    droppedTickets: [],
    remainingTickets: [],
    fixesApplied: 0,
    rollbacks: 0,
    finalAudit: initialAudit,
    notes: "",
    stuck: false,
    stuckReason: "",
    error: null,
    candidateLessons: [],
  };

  try {
    // A1: Bug Hunter (RO)
    const hunterPrompt = buildAgentPrompt("hunter", {
      kitDir: KIT_DIR,
      projectDir: workDir,
      stackInfo: initialAudit.stackInfo,
      rules,
      audit: initialAudit,
      attempt: 1,
      memorySnapshot,
    });
    const hunterOut = await callValidated({
      team: "A",
      adapter: adapters.hunter,
      role: "hunter",
      mode: "read",
      prompt: hunterPrompt,
      cwd: workDir,
      attempt: 1,
      validator: validateHunterOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      model: models.auditor,
      effort: "medium",
      tracer,
      ledger,
    });
    tracer.record("a1-hunter-done", { tickets: hunterOut.tickets.length, dropped: hunterOut.dropped.length });

    // A3: Review Lead — Filter (RO)
    const filterPrompt = buildAgentPrompt("lead-filter", {
      kitDir: KIT_DIR,
      projectDir: workDir,
      stackInfo: initialAudit.stackInfo,
      rules,
      audit: initialAudit,
      rawTickets: hunterOut.tickets,
      attempt: 1,
      memorySnapshot,
    });
    const filterOut = await callValidated({
      team: "A",
      adapter: adapters.lead,
      role: "lead-filter",
      mode: "read",
      prompt: filterPrompt,
      cwd: workDir,
      attempt: 1,
      validator: validateLeadFilterOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      model: models.auditor,
      effort: "medium",
      tracer,
      ledger,
    });
    tracer.record("a3-filter-done", { approved: filterOut.approvedTickets.length, dropped: filterOut.droppedTickets.length });

    // Queue ACE false-positive candidate lessons from Review Lead drops
    for (const d of filterOut.droppedTickets) {
      if (d.reason && !/hallucinated|duplicate|unsafe|line \d+ exceeds/i.test(d.reason)) {
        result.candidateLessons.push({
          scope: "project",
          team: "A",
          layer: "team-a",
          stack: initialAudit.stacks[0] || "all",
          role: "hunter",
          type: "false_positive",
          ruleId: String(d.id || "FILTER"),
          trigger: String(d.id || ""),
          lesson: `Skip false positive: ${d.reason}`,
          status: "candidate",
        });
      }
    }

    result.approvedTickets = filterOut.approvedTickets;
    result.droppedTickets = [...hunterOut.dropped, ...filterOut.droppedTickets];

    let remainingTickets = filterOut.approvedTickets;
    let currentAudit = initialAudit;
    const initialScore = scoreAudit(initialAudit);
    let bestScore = initialScore;
    let bestCommit = safety.active ? getHeadCommit(workDir) : null;
    let failureMemory = "";
    let prevDiffHash = null;

    // Short-circuit clean runs (saves tokens!)
    if (remainingTickets.length === 0) {
      result.verdict = initialAudit.passed ? "PASS" : "NEEDS_HUMAN";
      result.stuck = !initialAudit.passed;
      result.stuckReason = !initialAudit.passed ? "Layer 0 failed but Lead filtered out all candidate tickets." : "";
      result.notes = initialAudit.passed ? "Clean run — Fixer/Verify skipped to save tokens." : result.stuckReason;
      return result;
    }

    // Bounded Fix -> Gate -> Verify loop
    for (let attempt = 1; attempt <= maxLoops && remainingTickets.length > 0; attempt++) {
      result.attempts = attempt;
      const preAttemptCommit = safety.active ? getHeadCommit(workDir) : null;

      const fixerPrompt = buildAgentPrompt("fixer", {
        kitDir: KIT_DIR,
        projectDir: workDir,
        stackInfo: initialAudit.stackInfo,
        rules,
        audit: currentAudit,
        tickets: remainingTickets,
        failureMemory,
        attempt,
        memorySnapshot,
      });
      const fixerOut = await callValidated({
        team: "A",
        adapter: adapters.fixer,
        role: "fixer",
        mode: "write",
        prompt: fixerPrompt,
        cwd: workDir,
        attempt,
        validator: validateFixerOutput,
        customCmd,
        timeoutMs,
        mockHandler,
        model: models.writer,
        tracer,
        ledger,
      });

      const diffBase = preAttemptCommit || "HEAD";
      const diffStats = safety.active
        ? getDiffStats(workDir, diffBase)
        : { files: [], untrackedFiles: [], filesChanged: 0, linesAdded: 0, linesRemoved: 0, totalLines: 0, rawDiff: "", diffHash: `nogit-${attempt}` };
      tracer.writeFile(`diffs/team-a-attempt-${attempt}.patch`, diffStats.rawDiff);

      if (safety.active) {
        const scope = evaluateScopeGuard(diffStats, {
          doNotTouch: rules.doNotTouch,
          maxDiffLines: rules.maxDiffLines,
          maxFilesChanged: rules.maxFilesChanged,
          cwd: workDir,
          baseRef: diffBase,
        });
        if (!scope.ok) {
          result.rollbacks++;
          tracer.record("a2-scope-violation", { attempt, violations: scope.violations });
          rollbackTo(workDir, preAttemptCommit, safety.protectedUntracked);
          failureMemory = `Attempt ${attempt} rolled back due to scope guard:\n- ${scope.violations.join("\n- ")}`;
          result.candidateLessons.push({
            scope: "project",
            team: "A",
            layer: "team-a",
            stack: initialAudit.stacks[0] || "all",
            role: "fixer",
            type: "failed_approach",
            ruleId: "SCOPE-GUARD",
            trigger: scope.violations[0] || "scope violation",
            lesson: `Avoid approach that triggered rollback: ${scope.violations[0]}`,
            status: "candidate",
          });
          result.notes = failureMemory;
          result.stuck = true;
          result.stuckReason = failureMemory;
          continue;
        }

        if (prevDiffHash && diffStats.diffHash === prevDiffHash) {
          tracer.record("a2-no-progress-stop", { attempt, diffHash: diffStats.diffHash });
          rollbackTo(workDir, preAttemptCommit, safety.protectedUntracked);
          result.stuck = true;
          result.stuckReason = `No progress: identical diffHash (${diffStats.diffHash}) across attempts.`;
          result.notes = result.stuckReason;
          break;
        }
        prevDiffHash = diffStats.diffHash;
      }

      const postAudit = await runAudit({
        dir: workDir,
        url,
        skipScripts,
        screenshotDir: url ? path.join(tracer.runDir, `screenshots-a-attempt-${attempt}`) : null,
      });
      tracer.writeFile(`audit-attempt-${attempt}.json`, postAudit);
      const postScore = scoreAudit(postAudit);

      if (safety.active && postScore > bestScore) {
        result.rollbacks++;
        tracer.record("a2-regression-rollback", { attempt, bestScore, postScore });
        rollbackTo(workDir, bestCommit, safety.protectedUntracked);
        failureMemory = `Attempt ${attempt} rolled back because audit score regressed (${bestScore} -> ${postScore}).`;
        result.candidateLessons.push({
          scope: "project",
          team: "A",
          layer: "team-a",
          stack: initialAudit.stacks[0] || "all",
          role: "fixer",
          type: "failed_approach",
          ruleId: remainingTickets[0]?.ruleId || "REGRESSION",
          trigger: remainingTickets[0]?.title || "score regression",
          lesson: `Rollback recorded (${bestScore} -> ${postScore}) while fixing ${remainingTickets[0]?.ruleId || "issue"}.`,
          status: "candidate",
        });
        result.notes = failureMemory;
        result.stuck = true;
        result.stuckReason = failureMemory;
        continue;
      }

      const verifyPrompt = buildAgentPrompt("lead-verify", {
        kitDir: KIT_DIR,
        projectDir: workDir,
        stackInfo: initialAudit.stackInfo,
        rules,
        audit: postAudit,
        tickets: remainingTickets,
        fixerResult: fixerOut,
        diff: diffStats.rawDiff,
        attempt,
        memorySnapshot,
      });
      const verifyOut = await callValidated({
        team: "A",
        adapter: adapters.lead,
        role: "lead-verify",
        mode: "read",
        prompt: verifyPrompt,
        cwd: workDir,
        attempt,
        validator: validateLeadVerifyOutput,
        customCmd,
        timeoutMs,
        mockHandler,
        model: models.auditor,
        effort: "medium",
        tracer,
        ledger,
      });
      tracer.record("a3-verify-done", { attempt, status: verifyOut.status, remaining: verifyOut.remainingTickets.length });

      currentAudit = postAudit;
      result.finalAudit = postAudit;
      result.fixesApplied += fixerOut.fixedTicketIds.length;

      // Fixed bug: only commit when score STRICTLY improved OR Lead verified PASS
      if (safety.active && (postScore < bestScore || verifyOut.status === "PASS")) {
        const snap = commitSnapshot(workDir, `qa(team-a): attempt ${attempt} verified fixes (${verifyOut.status})`);
        if (snap.ok && snap.commit) {
          bestCommit = snap.commit;
          bestScore = Math.min(bestScore, postScore);
        }
      }

      if (verifyOut.status === "PASS" && postAudit.passed) {
        result.verdict = "PASS";
        result.remainingTickets = [];
        result.stuck = false;
        result.stuckReason = "";
        result.notes = verifyOut.summary;
        if (postScore < initialScore) {
          result.candidateLessons.push({
            scope: "global",
            team: "A",
            layer: "team-a",
            stack: initialAudit.stacks[0] || "all",
            role: "fixer",
            type: "fix_recipe",
            ruleId: result.approvedTickets[0]?.ruleId || "FIX",
            trigger: result.approvedTickets[0]?.title || "verified fix",
            lesson: fixerOut.summary || verifyOut.summary,
            status: "candidate",
          });
        }
        break;
      }

      if (verifyOut.status === "NEEDS_HUMAN") {
        result.verdict = "NEEDS_HUMAN";
        result.stuck = true;
        result.stuckReason = verifyOut.summary || verifyOut.failureMemory;
        result.notes = result.stuckReason;
        result.remainingTickets = verifyOut.remainingTickets;
        break;
      }

      remainingTickets = verifyOut.remainingTickets;
      result.remainingTickets = remainingTickets;
      failureMemory = verifyOut.failureMemory || verifyOut.summary;
      result.stuck = attempt === maxLoops && remainingTickets.length > 0;
      result.stuckReason = result.stuck ? `Max loops (${maxLoops}) reached with ${remainingTickets.length} ticket(s) remaining.` : "";
      result.notes = result.stuckReason || failureMemory;
    }
  } catch (err) {
    result.error = err.message;
    result.stuck = true;
    result.stuckReason = err.message;
    result.verdict = "ERROR";
    result.notes = err.message;
  }

  return result;
}

async function runTeamB({
  projectDir,
  workDir,
  safety,
  applyEdits,
  designAudit,
  stackInfo,
  rules,
  adapters,
  models,
  customCmd,
  timeoutMs,
  mockHandler,
  memorySnapshot,
  tracer,
  ledger,
}) {
  const result = {
    team: "B",
    mode: applyEdits ? "applied" : "proposal",
    verdict: "NEEDS_HUMAN",
    branch: safety?.branchName ?? null,
    initialSlopScore: designAudit.slopScore,
    approvedFindings: [],
    droppedFindings: [],
    proposals: [],
    designTokens: {},
    actionPlan: [],
    appliedCount: 0,
    stuck: false,
    stuckReason: "",
    error: null,
    candidateLessons: [],
  };

  try {
    // B1: Slop & Hierarchy Auditor (RO)
    const b1Prompt = buildAgentPrompt("b1-slop-auditor", {
      kitDir: KIT_DIR,
      projectDir: workDir,
      stackInfo,
      rules,
      designAudit,
      memorySnapshot,
    });
    const b1Out = await callValidated({
      team: "B",
      adapter: adapters.b1,
      role: "b1-slop-auditor",
      mode: "read",
      prompt: b1Prompt,
      cwd: workDir,
      attempt: 1,
      validator: validateB1SlopOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      model: models.auditor,
      effort: "medium",
      tracer,
      ledger,
    });
    tracer.record("b1-slop-done", { findings: b1Out.findings.length, slopScore: b1Out.slopScore });

    // B3: Design Director — Filter (RO)
    const b3FilterPrompt = buildAgentPrompt("b3-filter", {
      kitDir: KIT_DIR,
      projectDir: workDir,
      stackInfo,
      rules,
      rawFindings: b1Out.findings,
      memorySnapshot,
    });
    const b3Filter = await callValidated({
      team: "B",
      adapter: adapters.b3,
      role: "b3-filter",
      mode: "read",
      prompt: b3FilterPrompt,
      cwd: workDir,
      attempt: 1,
      validator: validateB3DirectorOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      model: models.auditor,
      effort: "medium",
      tracer,
      ledger,
    });
    tracer.record("b3-filter-done", { approved: b3Filter.approvedFindings.length, dropped: b3Filter.droppedFindings.length });

    result.approvedFindings = b3Filter.approvedFindings;
    result.droppedFindings = [...b1Out.dropped, ...b3Filter.droppedFindings];

    for (const d of b3Filter.droppedFindings) {
      if (d.reason && !/hallucinated|duplicate|unsafe|line \d+ exceeds/i.test(d.reason)) {
        result.candidateLessons.push({
          scope: "project",
          team: "B",
          layer: "team-b",
          stack: stackInfo.stacks[0] || "all",
          role: "b1",
          type: "false_positive",
          ruleId: String(d.id || "DESIGN-FILTER"),
          trigger: String(d.id || ""),
          lesson: `Skip design finding: ${d.reason}`,
          status: "candidate",
        });
      }
    }

    // Short-circuit clean design runs
    if (b3Filter.approvedFindings.length === 0) {
      result.verdict = "PASS";
      return result;
    }

    // B2: Design Fixer & Token Architect (proposal by default; isolated worktree edits if --design-fix)
    const preCommit = applyEdits && safety?.active ? getHeadCommit(workDir) : null;
    const b2Prompt = buildAgentPrompt("b2-design-fixer", {
      kitDir: KIT_DIR,
      projectDir: workDir,
      stackInfo,
      rules,
      findings: b3Filter.approvedFindings,
      applyEdits,
      attempt: 1,
      memorySnapshot,
    });
    const b2Out = await callValidated({
      team: "B",
      adapter: adapters.b2,
      role: "b2-design-fixer",
      mode: applyEdits ? "write" : "read",
      prompt: b2Prompt,
      cwd: workDir,
      attempt: 1,
      validator: validateB2DesignFixerOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      model: models.writer,
      tracer,
      ledger,
    });
    result.proposals = b2Out.proposals;
    result.designTokens = b2Out.designTokens;
    result.appliedCount = b2Out.appliedFindingIds.length;

    let diffText = "";
    if (applyEdits && safety?.active) {
      const diffStats = getDiffStats(workDir, preCommit || "HEAD");
      diffText = diffStats.rawDiff;
      tracer.writeFile("diffs/team-b-attempt-1.patch", diffText);
    }

    // B3: Design Director — Verify (RO)
    const b3VerifyPrompt = buildAgentPrompt("b3-verify", {
      kitDir: KIT_DIR,
      projectDir: workDir,
      stackInfo,
      rules,
      findings: b3Filter.approvedFindings,
      proposalResult: b2Out,
      diff: diffText,
      memorySnapshot,
    });
    const b3Verify = await callValidated({
      team: "B",
      adapter: adapters.b3,
      role: "b3-verify",
      mode: "read",
      prompt: b3VerifyPrompt,
      cwd: workDir,
      attempt: 1,
      validator: validateB3DirectorOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      model: models.auditor,
      effort: "medium",
      tracer,
      ledger,
    });
    tracer.record("b3-verify-done", { status: b3Verify.status, actionItems: b3Verify.actionPlan.length });

    result.actionPlan = b3Verify.actionPlan;
    result.verdict = b3Verify.status;

    for (const tl of b3Verify.tasteLessons) {
      result.candidateLessons.push({
        scope: "global",
        team: "B",
        layer: "team-b",
        stack: "all",
        role: "all",
        type: "design_taste",
        ruleId: "TASTE-01",
        trigger: tl.slice(0, 60),
        lesson: tl,
        status: "candidate",
      });
    }

    if (applyEdits && safety?.active && b3Verify.status === "PASS") {
      commitSnapshot(workDir, "design(team-b): verified anti-slop & hierarchy updates");
    }
    if (b3Verify.status !== "PASS") {
      result.stuck = true;
      result.stuckReason = b3Verify.summary || `Design Director returned ${b3Verify.status}`;
    }
  } catch (err) {
    result.error = err.message;
    result.stuck = true;
    result.stuckReason = err.message;
    result.verdict = "ERROR";
  }

  return result;
}

/**
 * Full v2 parallel orchestrator:
 * - Single shared Layer 0 (code + WCAG 2.2 + CWV + 0-token Design AI-slop audit)
 * - Immutable ACE memory snapshot at run start (isolated across teams & layers)
 * - Team A (3 QA agents) + optional Team B (3 Design agents) running in parallel
 * - Isolated git worktrees so neither team collides or mutates the owner's working tree
 * - Dormant Super Agent escalation (0 tokens unless stuck; hard stop if BOTH stuck!)
 * - Token Rank #1/#2 scoreboard + OWNER_DECISION.md/html + ACE candidate writes
 */
export async function runQaTeam(options = {}) {
  const projectDir = path.resolve(options.dir || process.cwd());
  const url = options.url || "";
  const cli = options.cli || "prompt";
  const preset = options.preset || "";
  const enableTeamB = Boolean(options.teamB || preset === "delivery" || preset === "full");
  const designFix = Boolean(options.designFix || preset === "full");
  const useWorktree = Boolean(options.useWorktree || (enableTeamB && !options.noBranch));
  const useSuper = options.noSuper ? false : true;
  const maxLoops = Number.isInteger(options.maxLoops) ? options.maxLoops : 2;
  const skipScripts = Boolean(options.skipScripts);
  const allowDirty = Boolean(options.allowDirty);
  const noBranch = Boolean(options.noBranch || preset === "audit");
  const auditOnly = Boolean(options.auditOnly || preset === "audit");
  const timeoutMs = options.timeoutMs ?? 180_000;
  const mockHandler = options.mockHandler ?? null;
  const customCmd = options.cmd || "";

  const adapters = {
    hunter: options.hunter || cli,
    fixer: options.fixer || cli,
    lead: options.lead || cli,
    b1: options.b1 || cli,
    b2: options.b2 || cli,
    b3: options.b3 || cli,
    super: options.super || cli,
  };
  const models = {
    auditor: options.auditorModel || "",
    writer: options.writerModel || "",
    super: options.superModel || "",
  };

  const memoryKitDir = options.memoryKitDir ? path.resolve(options.memoryKitDir) : KIT_DIR;
  const memoryDir = options.memoryDir || undefined;
  const rules = parseProjectRules(projectDir);
  if (Number.isFinite(options.maxDiffLines)) rules.maxDiffLines = options.maxDiffLines;
  const maxTokens = Number.isFinite(options.maxTokens) ? options.maxTokens : rules.maxTokens;

  const tracer = createTracer(projectDir, { label: auditOnly ? "audit" : cli });
  const runId = path.basename(tracer.runDir);
  const ledger = createTokenLedger({ maxTokens });
  const memorySnapshot = snapshotMemories({ kitDir: memoryKitDir, projectDir, memoryDir });

  tracer.record("start", {
    projectDir,
    url,
    cli,
    enableTeamB,
    designFix,
    maxLoops,
    maxTokens,
    memoriesLoaded: memorySnapshot.lessons.length,
  });

  // 1) Shared Layer 0 (0 LLM tokens, runs ONCE!)
  const [initialAudit, designAudit] = await Promise.all([
    runAudit({
      dir: projectDir,
      url,
      skipScripts,
      screenshotDir: url ? path.join(tracer.runDir, "screenshots-initial") : null,
    }),
    enableTeamB || auditOnly
      ? runDesignAudit({ dir: projectDir, url, routes: rules.targetRoutes })
      : Promise.resolve(null),
  ]);
  tracer.writeFile("audit-initial.json", initialAudit);
  if (designAudit) tracer.writeFile("design-audit-initial.json", designAudit);
  tracer.record("layer0-done", { passed: initialAudit.passed, score: initialAudit.score, slopScore: designAudit?.slopScore ?? null });

  if (auditOnly) {
    const reportPath = writeQaReport(tracer, {
      verdict: initialAudit.passed ? "PASS" : "AUDIT_ONLY",
      projectDir,
      stacks: initialAudit.stacks,
      cliLabel: "audit-only",
      finalAudit: initialAudit,
      durationMs: tracer.elapsedMs(),
    });
    const designReportPath = designAudit ? writeDesignReport(tracer, { designAudit }) : null;
    return {
      verdict: initialAudit.passed ? "PASS" : "AUDIT_ONLY",
      initialAudit,
      finalAudit: initialAudit,
      designAudit,
      runDir: tracer.runDir,
      reportPath,
      designReportPath,
    };
  }

  // 2) Zero-CLI Full Handoff Prompt Pack Mode (all roles!)
  if (adapters.hunter === "prompt" && adapters.fixer === "prompt" && adapters.lead === "prompt") {
    const promptPath = tracer.writeFile(
      "runner-prompt.md",
      buildAgentPrompt("hunter", { kitDir: KIT_DIR, projectDir, stackInfo: initialAudit.stackInfo, rules, audit: initialAudit, attempt: 1, memorySnapshot })
    );
    tracer.writeFile(
      "prompts/lead-filter.md",
      buildAgentPrompt("lead-filter", { kitDir: KIT_DIR, projectDir, stackInfo: initialAudit.stackInfo, rules, audit: initialAudit, rawTickets: [], attempt: 1, memorySnapshot })
    );
    if (designAudit) {
      tracer.writeFile(
        "prompts/b1-slop-auditor.md",
        buildAgentPrompt("b1-slop-auditor", { kitDir: KIT_DIR, projectDir, stackInfo: initialAudit.stackInfo, rules, designAudit, memorySnapshot })
      );
    }
    const reportPath = writeQaReport(tracer, {
      verdict: "AUDIT_ONLY",
      projectDir,
      stacks: initialAudit.stacks,
      cliLabel: "prompt-pack",
      finalAudit: initialAudit,
      durationMs: tracer.elapsedMs(),
      notes: `Prompt pack generated at \`${promptPath}\` (includes Team A + Team B handoff prompts).`,
    });
    return { verdict: "PROMPT_READY", initialAudit, finalAudit: initialAudit, designAudit, promptPath, reportPath, runDir: tracer.runDir };
  }

  // 3) Safety branch or isolated git worktrees (Team A & Team B never collide!)
  let safetyA = { active: false, worktreePath: projectDir, branchName: null, baseCommit: null, protectedUntracked: [] };
  let safetyB = { active: false, worktreePath: projectDir, branchName: null, baseCommit: null, protectedUntracked: [] };

  if (!noBranch) {
    if (useWorktree) {
      safetyA = createIsolatedWorktree(projectDir, { label: "auto-fix" });
      if (!safetyA.active) {
        safetyA = { ...prepareSafetyBranch(projectDir, { allowDirty }), worktreePath: projectDir };
      }
      if (designFix) {
        safetyB = createIsolatedWorktree(projectDir, { label: "team-b-design" });
      }
    } else {
      const s = prepareSafetyBranch(projectDir, { allowDirty });
      safetyA = { ...s, worktreePath: projectDir };
    }
    tracer.record("git-safety", { teamA: safetyA.branchName, teamB: safetyB.branchName, worktree: useWorktree });
    if (safetyA.blocked) throw new Error(safetyA.reason);
  }

  let teamARes;
  let teamBRes = null;
  const escalations = [];
  let bothStuck = false;

  try {
    // 4) Execute Team A (and Team B if enabled) in PARALLEL!
    const tasks = [
      runTeamA({
        projectDir,
        workDir: safetyA.worktreePath,
        safety: safetyA,
        url,
        initialAudit,
        rules,
        adapters,
        models,
        customCmd,
        timeoutMs,
        maxLoops,
        skipScripts,
        mockHandler,
        memorySnapshot,
        tracer,
        ledger,
      }),
    ];
    if (enableTeamB && designAudit) {
      tasks.push(
        runTeamB({
          projectDir,
          workDir: safetyB.worktreePath,
          safety: safetyB,
          applyEdits: designFix,
          designAudit,
          stackInfo: initialAudit.stackInfo,
          rules,
          adapters,
          models,
          customCmd,
          timeoutMs,
          mockHandler,
          memorySnapshot,
          tracer,
          ledger,
        })
      );
    }

    const settled = await Promise.all(tasks);
    teamARes = settled[0];
    teamBRes = settled[1] ?? null;

    // 5) Dormant Super Agent Escalation (0 tokens unless a team gets stuck!)
    bothStuck = Boolean(teamARes.stuck && teamBRes?.stuck);
    if (bothStuck) {
      tracer.record("hard-stop-both-stuck", { teamA: teamARes.stuckReason, teamB: teamBRes.stuckReason });
      escalations.push(
        { team: "A", decision: "ESCALATE_OWNER", trigger: teamARes.stuckReason, diagnosis: "Team A stuck while Team B is also stuck — halted to protect tokens.", confidence: 1, ownerOptions: [] },
        { team: "B", decision: "ESCALATE_OWNER", trigger: teamBRes.stuckReason, diagnosis: "Team B stuck while Team A is also stuck — halted to protect tokens.", confidence: 1, ownerOptions: [] }
      );
    } else if (useSuper) {
      const stuckTeam = teamARes.stuck ? teamARes : teamBRes?.stuck ? teamBRes : null;
      if (stuckTeam && !/TOKEN_BUDGET_EXCEEDED/.test(stuckTeam.stuckReason || "")) {
        const digest = {
          team: stuckTeam.team,
          verdict: stuckTeam.verdict,
          stuckReason: stuckTeam.stuckReason,
          remainingCount: stuckTeam.team === "A" ? stuckTeam.remainingTickets.length : stuckTeam.approvedFindings.length,
        };
        try {
          const superPrompt = buildAgentPrompt("super-agent", { kitDir: KIT_DIR, escalation: digest });
          const decision = await callValidated({
            team: "super",
            adapter: adapters.super,
            role: "super-agent",
            mode: "read",
            prompt: superPrompt,
            cwd: projectDir,
            attempt: 1,
            validator: validateSuperAgentOutput,
            customCmd,
            timeoutMs,
            mockHandler,
            model: models.super,
            tracer,
            ledger,
          });
          tracer.record("super-agent-decision", { team: stuckTeam.team, decision: decision.decision, confidence: decision.confidence });
          escalations.push({ team: stuckTeam.team, trigger: stuckTeam.stuckReason, ...decision });
        } catch (err) {
          tracer.record("super-agent-error", { error: err.message });
          escalations.push({
            team: stuckTeam.team,
            decision: "ESCALATE_OWNER",
            trigger: stuckTeam.stuckReason,
            diagnosis: `Super Agent could not resolve (${err.message}).`,
            confidence: 0,
            ownerOptions: [],
          });
        }
      }
    }
  } finally {
    // Keep branches for owner review/merge, remove temporary worktree folders cleanly
    if (safetyA.isWorktree) cleanupWorktree(projectDir, safetyA.worktreePath);
    if (safetyB.isWorktree) cleanupWorktree(projectDir, safetyB.worktreePath);
  }

  // 6) ACE Curator: Persist strictly-scoped candidate lessons AFTER run finishes (never mid-run!)
  // Reuses existing seed/personal lessons automatically when similar knowledge already exists.
  const { globalPath, projectPath } = getMemoryPaths({ kitDir: memoryKitDir, projectDir, memoryDir });
  const seedLessons = memorySnapshot.lessons.filter((l) => l.scope === "seed");
  const allCandidates = [...(teamARes.candidateLessons ?? []), ...(teamBRes?.candidateLessons ?? [])];
  const savedCandidates = [];
  for (const c of allCandidates) {
    const dest = c.scope === "global" ? globalPath : projectPath;
    if (dest) {
      const saved = recordLesson(dest, { ...c, evidence: `.qa-runs/${runId}/trace.json` }, { scope: c.scope, seedLessons });
      if (saved?.lesson && (saved.added || (saved.updated && saved.lesson.status === "candidate"))) {
        savedCandidates.push(saved.lesson);
      }
    }
  }

  const promotableLessons = memorySnapshot.lessons.filter(
    (l) => l.scope === "global" && l.status === "verified" && !l.promoted && (l.helpfulCount || 0) >= 3
  );

  // 7) Token Ledger, Team Ranking & Reports
  const ledgerSnapshot = ledger.snapshot();
  tracer.writeFile("tokens.json", ledgerSnapshot);

  const comparison = buildTeamComparison({
    teamA: { ...teamARes, tokens: ledgerSnapshot.byTeam.A },
    teamB: teamBRes ? { ...teamBRes, tokens: ledgerSnapshot.byTeam.B } : null,
    ledgerSnapshot,
  });
  tracer.writeFile("comparison.json", comparison);

  const manualCommands = buildManualCommands({
    runId,
    projectDir,
    savedCandidates,
    promotableLessons,
    teamATokens: ledgerSnapshot.byTeam.A.totalTokens,
    teamBTokens: ledgerSnapshot.byTeam.B.totalTokens,
    hasTeamB: Boolean(teamBRes),
  });

  const finalVerdict = bothStuck
    ? "ESCALATE_OWNER"
    : escalations.some((e) => e.decision === "ESCALATE_OWNER") && !teamARes.stuck && teamBRes
      ? teamARes.verdict
      : teamARes.verdict;

  const reportPath = writeQaReport(tracer, {
    verdict: finalVerdict,
    projectDir,
    stacks: initialAudit.stacks,
    branch: teamARes.branch,
    cliLabel: cli,
    attempts: teamARes.attempts,
    maxLoops,
    durationMs: tracer.elapsedMs(),
    finalAudit: teamARes.finalAudit,
    approvedTickets: teamARes.approvedTickets,
    droppedTickets: teamARes.droppedTickets,
    notes: teamARes.notes,
    manualCommands,
  });

  const designReportPath = teamBRes ? writeDesignReport(tracer, { designAudit, teamB: teamBRes }) : null;
  const ownerDocs = enableTeamB || escalations.length > 0
    ? writeOwnerDecisionDocs(tracer, {
        runId,
        comparison,
        escalations,
        bothStuck,
        teamA: { ...teamARes, tokens: ledgerSnapshot.byTeam.A },
        teamB: teamBRes ? { ...teamBRes, tokens: ledgerSnapshot.byTeam.B } : null,
        manualCommands,
      })
    : null;

  tracer.record("done", { verdict: finalVerdict, totalTokens: ledgerSnapshot.totals.totalTokens, bothStuck });

  return {
    runId,
    verdict: finalVerdict,
    branch: teamARes.branch,
    teamBBranch: teamBRes?.branch ?? null,
    attempts: teamARes.attempts,
    initialAudit,
    finalAudit: teamARes.finalAudit,
    designAudit,
    approvedTickets: teamARes.approvedTickets,
    droppedTickets: teamARes.droppedTickets,
    remainingTickets: teamARes.remainingTickets,
    teamA: teamARes,
    teamB: teamBRes,
    escalations,
    bothStuck,
    tokens: ledgerSnapshot,
    comparison,
    manualCommands,
    savedCandidates,
    notes: teamARes.notes,
    runDir: tracer.runDir,
    reportPath,
    designReportPath,
    ownerDecisionPath: ownerDocs?.mdPath ?? null,
    ownerDashboardPath: ownerDocs?.htmlPath ?? null,
  };
}

function parseCliArgs(argv) {
  const getFlag = (name, fallback = undefined) => {
    const idx = argv.indexOf(name);
    return idx !== -1 && argv[idx + 1] && !argv[idx + 1].startsWith("--") ? argv[idx + 1] : fallback;
  };
  return {
    help: argv.includes("--help") || argv.includes("-h"),
    dir: getFlag("--dir", process.cwd()),
    url: getFlag("--url", ""),
    cli: getFlag("--cli", "prompt"),
    preset: getFlag("--preset", ""),
    teamB: argv.includes("--team-b") || !argv.includes("--team-a-only"),
    designFix: argv.includes("--design-fix"),
    hunter: getFlag("--hunter"),
    fixer: getFlag("--fixer"),
    lead: getFlag("--lead"),
    b1: getFlag("--b1"),
    b2: getFlag("--b2"),
    b3: getFlag("--b3"),
    super: getFlag("--super"),
    auditorModel: getFlag("--auditor-model", ""),
    writerModel: getFlag("--writer-model", ""),
    superModel: getFlag("--super-model", ""),
    cmd: getFlag("--cmd", ""),
    maxLoops: getFlag("--max-loops") ? Number(getFlag("--max-loops")) : 2,
    maxDiffLines: getFlag("--max-diff-lines") ? Number(getFlag("--max-diff-lines")) : undefined,
    maxTokens: getFlag("--max-tokens") ? Number(getFlag("--max-tokens")) : undefined,
    memoryDir: getFlag("--memory-dir", ""),
    auditOnly: argv.includes("--audit-only"),
    skipScripts: argv.includes("--skip-scripts"),
    allowDirty: argv.includes("--allow-dirty"),
    noBranch: argv.includes("--no-branch"),
    noSuper: argv.includes("--no-super"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rawArgv = process.argv.slice(2);
  const sub = rawArgv[0];
  if (sub === "learn") {
    const { runLearnCli } = await import("../scripts/learn.mjs");
    try {
      runLearnCli(rawArgv.slice(1));
      process.exit(0);
    } catch (err) {
      console.error(`[learn error] ${err.message}`);
      process.exit(1);
    }
  }
  if (sub === "audit" || sub === "design-audit") {
    const targetScript = sub === "audit" ? "audit.mjs" : "design-audit.mjs";
    const { spawnSync } = await import("node:child_process");
    const run = spawnSync(process.execPath, [path.join(KIT_DIR, "scripts", targetScript), ...rawArgv.slice(1)], { stdio: "inherit" });
    process.exit(run.status ?? 1);
  }

  const opts = parseCliArgs(rawArgv);
  if (opts.help) {
    console.log(`
frontend-qa v2 — Parallel Team A (QA) + Team B (Anti-AI-Slop) + Super Agent + ACE Self-Learning

Usage:
  frontend-qa --dir . [options]
  frontend-qa audit --dir . [--url <url>]
  frontend-qa design-audit --dir . [--url <url>]
  frontend-qa learn <stats|list|approve|reject|add|pref|rank|promote|sync|prune>

Options:
  --dir <path>            Project folder (default: cwd)
  --url <url>             Running dev server URL for live Playwright / WCAG 2.2 / CWV audit
  --cli <name>            CLI adapter: ${listSupportedClis().join(" | ")} (default: prompt)
  --preset <name>         audit | delivery (default: parallel A+B proposal) | full (A+B worktrees)
  --team-a-only           Run Team A (QA) only
  --design-fix            Allow Team B2 to apply edits in its own isolated git worktree
  --memory-dir <path>     Override personal memory directory (default: QA_MEMORY_DIR or ~/.frontend-qa)
  --hunter/--fixer/--lead Override CLI for Team A agents
  --b1/--b2/--b3/--super  Override CLI for Team B / Super Agent
  --auditor-model <slug>  Model for read/filter/audit roles (cost saving)
  --writer-model <slug>   Model for writer roles (A2/B2)
  --super-model <slug>    Model for dormant Super Agent escalation
  --max-tokens <n>        Hard token ceiling across run
  --max-loops <n>         Max Team A fix/verify retries (default: 2)
  --max-diff-lines <n>    Max changed lines per attempt (default: 300)
  --no-super              Disable dormant Super Agent escalation
  --audit-only            Run Layer 0 QA + Design audits only (0 tokens)
  --skip-scripts          Skip package.json scripts
  --allow-dirty           Allow uncommitted changes (existing untracked files stay protected)
  --no-branch             Skip creating git branches/worktrees
`);
    process.exit(0);
  }

  try {
    const result = await runQaTeam(opts);
    console.log(`\nFrontend QA Kit v2 — ${result.verdict}`);
    console.log(`Stacks:     ${result.finalAudit.stacks.join(", ")}`);
    console.log(`Tokens:     ${result.tokens?.totals?.totalTokens ?? 0} (${result.tokens?.totals?.source ?? "none"})`);
    if (result.branch) console.log(`Team A br:  ${result.branch}`);
    if (result.teamBBranch) console.log(`Team B br:  ${result.teamBBranch}`);
    console.log(`QA Report:  ${result.reportPath}`);
    if (result.designReportPath) console.log(`Design Rpt: ${result.designReportPath}`);
    if (result.ownerDashboardPath) console.log(`Dashboard:  ${result.ownerDashboardPath}`);
    if (result.comparison?.teams?.length) {
      console.log("\nToken Rank (Owner Decides Final Winner):");
      for (const t of result.comparison.teams) {
        console.log(`  ${t.tokenRank ? `#${t.tokenRank}` : "DQ"} ${t.name} — ${t.totalTokens} tokens (${t.verdict}, ${t.verifiedFindings} verified)`);
      }
    }
    if (result.manualCommands?.length) {
      console.log(formatManualCommandsText(result.manualCommands));
    }
    process.exit(result.verdict === "PASS" || result.verdict === "PROMPT_READY" ? 0 : 1);
  } catch (err) {
    console.error(`\n[frontend-qa error] ${err.message}`);
    process.exit(2);
  }
}
