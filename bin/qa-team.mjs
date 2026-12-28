#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAudit } from "../scripts/audit.mjs";
import { runWithAdapter, listSupportedClis } from "../adapters/cli-runner.mjs";
import { buildAgentPrompt, parseProjectRules } from "../lib/context-builder.mjs";
import {
  commitSnapshot,
  evaluateScopeGuard,
  getDiffStats,
  getHeadCommit,
  prepareSafetyBranch,
  rollbackTo,
} from "../lib/git-safety.mjs";
import { createTracer, writeQaReport } from "../lib/tracer.mjs";
import {
  validateFixerOutput,
  validateHunterOutput,
  validateLeadFilterOutput,
  validateLeadVerifyOutput,
} from "../schemas/contracts.mjs";

const KIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function scoreAudit(audit) {
  return (audit?.score?.blockerCount ?? 0) * 10 + (audit?.score?.majorCount ?? 0) * 3 + (audit?.score?.polishCount ?? 0);
}

/**
 * Calls an adapter + validates schema with 1 automatic formatting retry.
 */
async function callValidated({ adapter, role, mode, prompt, cwd, attempt, validator, customCmd, timeoutMs, mockHandler, tracer }) {
  tracer.writeFile(`prompts/${role}-attempt-${attempt}.md`, prompt);
  let lastErr;

  for (let tryNum = 1; tryNum <= 2; tryNum++) {
    const activePrompt =
      tryNum === 1
        ? prompt
        : `${prompt}\n\n## FORMAT ERROR RETRY\nYour previous output failed JSON/schema validation: ${lastErr.message}\nReturn ONLY the valid JSON object with no extra prose.`;

    const raw = await runWithAdapter({
      adapter,
      prompt: activePrompt,
      cwd,
      mode,
      role,
      attempt,
      customCmd,
      timeoutMs,
      mockHandler,
    });

    tracer.writeFile(`raw/${role}-attempt-${attempt}-try-${tryNum}.txt`, typeof raw === "string" ? raw : JSON.stringify(raw, null, 2));

    try {
      const parsed = validator(raw, cwd);
      tracer.writeFile(`parsed/${role}-attempt-${attempt}.json`, parsed);
      return parsed;
    } catch (err) {
      lastErr = err;
      tracer.record("schema-retry", { role, attempt, tryNum, error: err.message });
    }
  }

  throw new Error(`Agent "${role}" failed schema validation after 2 tries: ${lastErr.message}`);
}

/**
 * Core 3-agent orchestration loop with:
 * - Deterministic Layer 0 gate
 * - Fresh context for Hunter & Review Lead
 * - Single writer Fixer on isolated git branch
 * - Schema + disk grounding validation (1 retry)
 * - Scope guard & diff budget enforcement
 * - Best-state rollback on regression
 * - No-progress diff hash detection
 * - Hard loop cap & full run tracing
 */
export async function runQaTeam(options = {}) {
  const projectDir = path.resolve(options.dir || process.cwd());
  const url = options.url || "";
  const cli = options.cli || "prompt";
  const hunterCli = options.hunter || cli;
  const fixerCli = options.fixer || cli;
  const leadCli = options.lead || cli;
  const customCmd = options.cmd || "";
  const maxLoops = Number.isInteger(options.maxLoops) ? options.maxLoops : 2;
  const skipScripts = Boolean(options.skipScripts);
  const allowDirty = Boolean(options.allowDirty);
  const noBranch = Boolean(options.noBranch);
  const auditOnly = Boolean(options.auditOnly);
  const timeoutMs = options.timeoutMs ?? 180_000;
  const mockHandler = options.mockHandler ?? null;

  const rules = parseProjectRules(projectDir);
  if (Number.isFinite(options.maxDiffLines)) rules.maxDiffLines = options.maxDiffLines;

  const tracer = createTracer(projectDir, { label: auditOnly ? "audit" : cli });
  tracer.record("start", { projectDir, url, cli, hunterCli, fixerCli, leadCli, maxLoops, auditOnly });

  // 1) Layer 0 Deterministic Audit
  const initialAudit = await runAudit({
    dir: projectDir,
    url,
    skipScripts,
    screenshotDir: url ? path.join(tracer.runDir, "screenshots-initial") : null,
  });
  tracer.writeFile("audit-initial.json", initialAudit);
  tracer.record("audit-initial", { passed: initialAudit.passed, score: initialAudit.score, stacks: initialAudit.stacks });

  if (auditOnly) {
    const reportPath = writeQaReport(tracer, {
      verdict: initialAudit.passed ? "PASS" : "AUDIT_ONLY",
      projectDir,
      stacks: initialAudit.stacks,
      cliLabel: "audit-only",
      finalAudit: initialAudit,
      durationMs: tracer.elapsedMs(),
    });
    return { verdict: initialAudit.passed ? "PASS" : "AUDIT_ONLY", initialAudit, finalAudit: initialAudit, runDir: tracer.runDir, reportPath };
  }

  // 2) Zero-CLI Prompt Pack Mode (works in Cursor, Copilot, Aider, Antigravity, any editor!)
  if (hunterCli === "prompt" && fixerCli === "prompt" && leadCli === "prompt") {
    const hunterPrompt = buildAgentPrompt("hunter", {
      kitDir: KIT_DIR,
      projectDir,
      stackInfo: initialAudit.stackInfo,
      rules,
      audit: initialAudit,
      attempt: 1,
    });
    const promptPath = tracer.writeFile("runner-prompt.md", hunterPrompt);
    const reportPath = writeQaReport(tracer, {
      verdict: "AUDIT_ONLY",
      projectDir,
      stacks: initialAudit.stacks,
      cliLabel: "prompt-pack",
      finalAudit: initialAudit,
      durationMs: tracer.elapsedMs(),
      notes: `Prompt pack generated at \`${promptPath}\`. Run Agent 1 (Bug Hunter), then Agent 3 (Review Lead filter), Agent 2 (Production Fixer on a git branch), and Agent 3 (verify).`,
    });
    return { verdict: "PROMPT_READY", initialAudit, finalAudit: initialAudit, promptPath, reportPath, runDir: tracer.runDir };
  }

  // 3) Safety branch checkpoint before any write agent runs
  let safety = { active: false, branchName: null, baseCommit: null };
  if (!noBranch) {
    safety = prepareSafetyBranch(projectDir, { allowDirty });
    tracer.record("git-safety", safety);
    if (safety.blocked) {
      throw new Error(safety.reason);
    }
  }

  // 4) Agent 1: Bug Hunter (READ-ONLY, fresh context)
  const hunterPrompt = buildAgentPrompt("hunter", {
    kitDir: KIT_DIR,
    projectDir,
    stackInfo: initialAudit.stackInfo,
    rules,
    audit: initialAudit,
    attempt: 1,
  });
  const hunterOut = await callValidated({
    adapter: hunterCli,
    role: "hunter",
    mode: "read",
    prompt: hunterPrompt,
    cwd: projectDir,
    attempt: 1,
    validator: validateHunterOutput,
    customCmd,
    timeoutMs,
    mockHandler,
    tracer,
  });
  tracer.record("hunter-done", { tickets: hunterOut.tickets.length, dropped: hunterOut.dropped.length });

  // 5) Agent 3: Review Lead — Filter false positives (READ-ONLY, fresh context)
  const filterPrompt = buildAgentPrompt("lead-filter", {
    kitDir: KIT_DIR,
    projectDir,
    stackInfo: initialAudit.stackInfo,
    rules,
    audit: initialAudit,
    rawTickets: hunterOut.tickets,
    attempt: 1,
  });
  const filterOut = await callValidated({
    adapter: leadCli,
    role: "lead-filter",
    mode: "read",
    prompt: filterPrompt,
    cwd: projectDir,
    attempt: 1,
    validator: validateLeadFilterOutput,
    customCmd,
    timeoutMs,
    mockHandler,
    tracer,
  });
  tracer.record("lead-filter-done", {
    approved: filterOut.approvedTickets.length,
    dropped: filterOut.droppedTickets.length,
  });

  const allDropped = [...hunterOut.dropped, ...filterOut.droppedTickets];
  let remainingTickets = filterOut.approvedTickets;
  let currentAudit = initialAudit;
  let bestScore = scoreAudit(initialAudit);
  let bestCommit = safety.active ? getHeadCommit(projectDir) : null;
  let failureMemory = "";
  let prevDiffHash = null;
  let attempts = 0;
  let verdict = remainingTickets.length === 0 && initialAudit.passed ? "PASS" : "NEEDS_HUMAN";
  let notes = "";

  // 6) Bounded Fix → Deterministic Gate → Re-Review Loop
  for (let attempt = 1; attempt <= maxLoops && remainingTickets.length > 0; attempt++) {
    attempts = attempt;
    const preAttemptCommit = safety.active ? getHeadCommit(projectDir) : null;

    const fixerPrompt = buildAgentPrompt("fixer", {
      kitDir: KIT_DIR,
      projectDir,
      stackInfo: initialAudit.stackInfo,
      rules,
      audit: currentAudit,
      tickets: remainingTickets,
      failureMemory,
      attempt,
    });
    const fixerOut = await callValidated({
      adapter: fixerCli,
      role: "fixer",
      mode: "write",
      prompt: fixerPrompt,
      cwd: projectDir,
      attempt,
      validator: validateFixerOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      tracer,
    });

    // Capture diff & enforce Scope Guard
    const diffBase = preAttemptCommit || "HEAD";
    const diffStats = safety.active
      ? getDiffStats(projectDir, diffBase)
      : { files: [], untrackedFiles: [], filesChanged: 0, linesAdded: 0, linesRemoved: 0, totalLines: 0, rawDiff: "", diffHash: `nogit-${attempt}` };
    tracer.writeFile(`diffs/attempt-${attempt}.patch`, diffStats.rawDiff);

    if (safety.active) {
      const scope = evaluateScopeGuard(diffStats, {
        doNotTouch: rules.doNotTouch,
        maxDiffLines: rules.maxDiffLines,
        maxFilesChanged: rules.maxFilesChanged,
        cwd: projectDir,
        baseRef: diffBase,
      });
      if (!scope.ok) {
        tracer.record("scope-violation", { attempt, violations: scope.violations });
        rollbackTo(projectDir, preAttemptCommit);
        failureMemory = `Attempt ${attempt} was rolled back due to scope guard violations:\n- ${scope.violations.join("\n- ")}`;
        verdict = "NEEDS_HUMAN";
        notes = failureMemory;
        continue;
      }

      // No-progress detector
      if (prevDiffHash && diffStats.diffHash === prevDiffHash) {
        tracer.record("no-progress-stop", { attempt, diffHash: diffStats.diffHash });
        rollbackTo(projectDir, preAttemptCommit);
        verdict = "NEEDS_HUMAN";
        notes = `Stopped: Attempt ${attempt} produced identical diff hash (${diffStats.diffHash}) as previous attempt.`;
        break;
      }
      prevDiffHash = diffStats.diffHash;
    }

    // Re-run Layer 0 deterministic gate
    const postAudit = await runAudit({
      dir: projectDir,
      url,
      skipScripts,
      screenshotDir: url ? path.join(tracer.runDir, `screenshots-attempt-${attempt}`) : null,
    });
    tracer.writeFile(`audit-attempt-${attempt}.json`, postAudit);
    const postScore = scoreAudit(postAudit);

    // Best-state rollback if fixer made objective audit score WORSE
    if (safety.active && postScore > bestScore) {
      tracer.record("regression-rollback", { attempt, bestScore, postScore, rollbackTo: bestCommit });
      rollbackTo(projectDir, bestCommit);
      failureMemory = `Attempt ${attempt} was rolled back because it worsened objective audit score (${bestScore} -> ${postScore}).`;
      verdict = "NEEDS_HUMAN";
      notes = failureMemory;
      continue;
    }

    // Agent 3: Verify fixes (READ-ONLY, fresh context)
    const verifyPrompt = buildAgentPrompt("lead-verify", {
      kitDir: KIT_DIR,
      projectDir,
      stackInfo: initialAudit.stackInfo,
      rules,
      audit: postAudit,
      tickets: remainingTickets,
      fixerResult: fixerOut,
      diff: diffStats.rawDiff,
      attempt,
    });
    const verifyOut = await callValidated({
      adapter: leadCli,
      role: "lead-verify",
      mode: "read",
      prompt: verifyPrompt,
      cwd: projectDir,
      attempt,
      validator: validateLeadVerifyOutput,
      customCmd,
      timeoutMs,
      mockHandler,
      tracer,
    });
    tracer.record("lead-verify-done", { attempt, status: verifyOut.status, remaining: verifyOut.remainingTickets.length });

    currentAudit = postAudit;

    if (safety.active && postScore <= bestScore) {
      const snap = commitSnapshot(projectDir, `qa: attempt ${attempt} verified fixes (${verifyOut.status})`);
      if (snap.ok && snap.commit) {
        bestCommit = snap.commit;
        bestScore = postScore;
      }
    }

    if (verifyOut.status === "PASS" && postAudit.passed) {
      verdict = "PASS";
      remainingTickets = [];
      notes = verifyOut.summary;
      break;
    }

    if (verifyOut.status === "NEEDS_HUMAN") {
      verdict = "NEEDS_HUMAN";
      notes = verifyOut.summary || verifyOut.failureMemory;
      break;
    }

    remainingTickets = verifyOut.remainingTickets;
    failureMemory = verifyOut.failureMemory || verifyOut.summary;
    verdict = "NEEDS_HUMAN";
    notes = `Max loops (${maxLoops}) reached with ${remainingTickets.length} ticket(s) remaining.`;
  }

  const reportPath = writeQaReport(tracer, {
    verdict,
    projectDir,
    stacks: initialAudit.stacks,
    branch: safety.branchName,
    cliLabel: hunterCli === fixerCli && fixerCli === leadCli ? hunterCli : `h:${hunterCli}/f:${fixerCli}/l:${leadCli}`,
    attempts,
    maxLoops,
    durationMs: tracer.elapsedMs(),
    finalAudit: currentAudit,
    approvedTickets: filterOut.approvedTickets,
    droppedTickets: allDropped,
    notes,
  });

  tracer.record("done", { verdict, attempts, reportPath });

  return {
    verdict,
    branch: safety.branchName,
    attempts,
    initialAudit,
    finalAudit: currentAudit,
    approvedTickets: filterOut.approvedTickets,
    droppedTickets: allDropped,
    remainingTickets,
    notes,
    runDir: tracer.runDir,
    reportPath,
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
    hunter: getFlag("--hunter"),
    fixer: getFlag("--fixer"),
    lead: getFlag("--lead"),
    cmd: getFlag("--cmd", ""),
    maxLoops: getFlag("--max-loops") ? Number(getFlag("--max-loops")) : 2,
    maxDiffLines: getFlag("--max-diff-lines") ? Number(getFlag("--max-diff-lines")) : undefined,
    auditOnly: argv.includes("--audit-only"),
    skipScripts: argv.includes("--skip-scripts"),
    allowDirty: argv.includes("--allow-dirty"),
    noBranch: argv.includes("--no-branch"),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`
frontend-qa — Multi-CLI Frontend QA & Production Hardening Team

Usage:
  frontend-qa --dir . [options]

Options:
  --dir <path>            Project folder (default: cwd)
  --url <url>             Running dev server URL for live Playwright audit
  --cli <name>            CLI adapter: ${listSupportedClis().join(" | ")} (default: prompt)
  --hunter <name>         Override CLI for Agent 1 (Bug Hunter, read-only)
  --fixer <name>          Override CLI for Agent 2 (Production Fixer, write)
  --lead <name>           Override CLI for Agent 3 (Review Lead, read-only)
  --cmd "<template>"      Custom CLI command with {{promptFile}}, {{mode}}, {{role}}
  --max-loops <n>         Max fix/verify retries (default: 2)
  --max-diff-lines <n>    Max total changed lines per attempt (default: 300)
  --audit-only            Run deterministic Layer 0 checks only (no LLM)
  --skip-scripts          Skip package.json scripts (typecheck/lint/test/build)
  --allow-dirty           Allow running with uncommitted changes
  --no-branch             Skip creating a safety git branch
`);
    process.exit(0);
  }

  try {
    const result = await runQaTeam(opts);
    console.log(`\nFrontend QA Team — ${result.verdict}`);
    console.log(`Stacks:  ${result.finalAudit.stacks.join(", ")}`);
    if (result.branch) console.log(`Branch:  ${result.branch}`);
    console.log(`Report:  ${result.reportPath}`);
    if (result.promptPath) console.log(`Prompt:  ${result.promptPath}`);
    process.exit(result.verdict === "PASS" || result.verdict === "PROMPT_READY" ? 0 : 1);
  } catch (err) {
    console.error(`\n[frontend-qa error] ${err.message}`);
    process.exit(2);
  }
}
