import fs from "node:fs";
import path from "node:path";
import { isSensitiveFile, redactSecrets } from "./secret-guard.mjs";

const MAX_SNIPPET_RADIUS = 12;
const MAX_AUDIT_CHARS = 6000;
const MAX_DIFF_CHARS = 10000;

function readTextIfExists(filePath) {
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return fs.readFileSync(filePath, "utf8");
    }
  } catch {
    // ignore
  }
  return "";
}

export function parseProjectRules(projectDir) {
  const raw = readTextIfExists(path.join(projectDir, "PROJECT_RULES.md"));
  const defaults = {
    raw: raw ? redactSecrets(raw) : "",
    doNotTouch: ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"],
    maxDiffLines: 300,
    maxFilesChanged: 8,
    allowNewDependencies: false,
  };
  if (!raw) return defaults;

  const jsonMatch = raw.match(/```json\s*([\s\S]*?)```/i);
  if (jsonMatch) {
    try {
      const cfg = JSON.parse(jsonMatch[1]);
      if (Array.isArray(cfg.doNotTouch)) defaults.doNotTouch = cfg.doNotTouch.map(String);
      if (Number.isFinite(cfg.maxDiffLines)) defaults.maxDiffLines = cfg.maxDiffLines;
      if (Number.isFinite(cfg.maxFilesChanged)) defaults.maxFilesChanged = cfg.maxFilesChanged;
      if (typeof cfg.allowNewDependencies === "boolean") {
        defaults.allowNewDependencies = cfg.allowNewDependencies;
      }
    } catch {
      // Keep safe defaults if PROJECT_RULES.md JSON block is malformed
    }
  }
  return defaults;
}

export function loadPlaybooks(kitDir, stacks) {
  const sections = [];
  const core = readTextIfExists(path.join(kitDir, "core", "playbook.md"));
  if (core) sections.push(core);
  for (const stack of stacks) {
    const pack = readTextIfExists(path.join(kitDir, "stacks", `${stack}.md`));
    if (pack) sections.push(pack);
  }
  return sections.join("\n\n---\n\n");
}

function buildGroundedSnippets(projectDir, tickets) {
  const seen = new Set();
  const blocks = [];
  for (const t of tickets ?? []) {
    if (!t.file || t.file === "(runtime)" || isSensitiveFile(t.file)) continue;
    const key = `${t.file}:${t.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const full = path.join(projectDir, t.file);
    const content = readTextIfExists(full);
    if (!content) continue;
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, (t.line || 1) - MAX_SNIPPET_RADIUS);
    const end = Math.min(lines.length, (t.line || 1) + MAX_SNIPPET_RADIUS);
    const numbered = lines
      .slice(start - 1, end)
      .map((l, idx) => `${String(start + idx).padStart(4, " ")} | ${l}`)
      .join("\n");
    blocks.push(`### ${t.file} (lines ${start}-${end})\n\`\`\`\n${redactSecrets(numbered)}\n\`\`\``);
  }
  return blocks.join("\n\n");
}

function trimAudit(audit) {
  const compact = {
    passed: audit.passed,
    stacks: audit.stacks,
    score: audit.score,
    checks: (audit.checks ?? []).map((c) => ({
      name: c.name,
      ok: c.ok,
      excerpt: c.ok ? "" : redactSecrets(String(c.excerpt ?? "").slice(0, 800)),
    })),
    staticFindings: (audit.staticFindings ?? []).slice(0, 30),
    browser: audit.browser ?? { ran: false, note: "Not run" },
  };
  return JSON.stringify(compact, null, 2).slice(0, MAX_AUDIT_CHARS);
}

/**
 * Builds lean, role-specific, fresh-context prompts without dumping the whole repo.
 */
export function buildAgentPrompt(role, ctx) {
  const { kitDir, projectDir, stackInfo, rules, audit, tickets, rawTickets, fixerResult, diff, failureMemory, attempt } = ctx;
  const playbooks = loadPlaybooks(kitDir, stackInfo.stacks);

  if (role === "hunter") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "01-bug-hunter.md"));
    return redactSecrets(
      [
        spec,
        "---",
        `## Detected Stacks\n${stackInfo.stacks.join(", ")} (TypeScript: ${stackInfo.hasTypeScript}, Backend: ${stackInfo.hasBackend})`,
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Active Playbooks\n${playbooks}`,
        `## Layer 0 Deterministic Audit\n\`\`\`json\n${trimAudit(audit)}\n\`\`\``,
        "## Task\nInspect the project files and Layer 0 evidence above. Return ONLY the strict JSON object specified in your role instructions.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "lead-filter") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "03-review-lead.md"));
    return redactSecrets(
      [
        spec,
        "---",
        "## Active Mode: `filter`",
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Layer 0 Deterministic Audit\n\`\`\`json\n${trimAudit(audit)}\n\`\`\``,
        `## Candidate Tickets from Agent 1 (Bug Hunter)\n\`\`\`json\n${JSON.stringify(rawTickets ?? [], null, 2)}\n\`\`\``,
        `## Grounded Code Snippets\n${buildGroundedSnippets(projectDir, rawTickets)}`,
        "## Task\nVerify each candidate ticket against the code snippets and rules. Approve ONLY real bugs worth fixing. Return ONLY the strict Mode A JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "fixer") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "02-production-fixer.md"));
    const memoryBlock = failureMemory
      ? `## IMPORTANT — Previous Attempt Failure Memory (Attempt ${attempt - 1})\nDo NOT repeat this mistake:\n${failureMemory}`
      : "";
    return redactSecrets(
      [
        spec,
        "---",
        `## Detected Stacks\n${stackInfo.stacks.join(", ")}`,
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Safety Limits\n- maxDiffLines: ${rules.maxDiffLines}\n- maxFilesChanged: ${rules.maxFilesChanged}\n- doNotTouch: ${JSON.stringify(rules.doNotTouch)}\n- allowNewDependencies: ${rules.allowNewDependencies}`,
        `## Active Playbooks (Follow Production DO Patterns)\n${playbooks}`,
        memoryBlock,
        `## Approved Tickets to Fix (Attempt ${attempt})\n\`\`\`json\n${JSON.stringify(tickets ?? [], null, 2)}\n\`\`\``,
        `## Grounded Code Snippets\n${buildGroundedSnippets(projectDir, tickets)}`,
        "## Task\nApply minimal, clean, production-ready fixes ONLY for the approved tickets. Return ONLY the strict JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "lead-verify") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "03-review-lead.md"));
    return redactSecrets(
      [
        spec,
        "---",
        "## Active Mode: `verify`",
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Approved Tickets Being Verified\n\`\`\`json\n${JSON.stringify(tickets ?? [], null, 2)}\n\`\`\``,
        `## Agent 2 (Fixer) Summary\n\`\`\`json\n${JSON.stringify(fixerResult ?? {}, null, 2)}\n\`\`\``,
        `## Actual git diff\n\`\`\`diff\n${String(diff ?? "").slice(0, MAX_DIFF_CHARS)}\n\`\`\``,
        `## Fresh Layer 0 Audit After Fixes\n\`\`\`json\n${trimAudit(audit)}\n\`\`\``,
        "## Task\nJudge strictly whether the fixes solved the root causes with zero regressions or hacks. Return ONLY the strict Mode B JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  throw new Error(`Unknown agent role: ${role}`);
}
