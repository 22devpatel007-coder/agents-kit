import fs from "node:fs";
import path from "node:path";
import { isSensitiveFile, redactSecrets } from "./secret-guard.mjs";
import { renderMemoryBlock, retrieveLessons } from "./memory-store.mjs";

const MAX_SNIPPET_RADIUS = 12;
const MAX_AUDIT_CHARS = 5500;
const MAX_DIFF_CHARS = 9000;
const MAX_DESIGN_CHARS = 5500;
const MAX_IMPORT_CHARS = 1800;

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
  const designMd = readTextIfExists(path.join(projectDir, "DESIGN.md"));
  const defaults = {
    raw: raw ? redactSecrets(raw) : "",
    designMd: designMd ? redactSecrets(designMd.slice(0, 3000)) : "",
    doNotTouch: ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"],
    maxDiffLines: 300,
    maxFilesChanged: 8,
    allowNewDependencies: false,
    brandLock: [],
    designExceptions: [],
    targetRoutes: ["/"],
    preferredStyle: "",
    maxTokens: null,
  };
  if (!raw) return defaults;

  const jsonMatch = raw.match(/```json\s*([\s\S]*?)```/i);
  if (jsonMatch) {
    try {
      const cfg = JSON.parse(jsonMatch[1]);
      if (Array.isArray(cfg.doNotTouch)) defaults.doNotTouch = cfg.doNotTouch.map(String);
      if (Number.isFinite(cfg.maxDiffLines)) defaults.maxDiffLines = cfg.maxDiffLines;
      if (Number.isFinite(cfg.maxFilesChanged)) defaults.maxFilesChanged = cfg.maxFilesChanged;
      if (typeof cfg.allowNewDependencies === "boolean") defaults.allowNewDependencies = cfg.allowNewDependencies;
      if (Array.isArray(cfg.brandLock)) defaults.brandLock = cfg.brandLock.map(String);
      if (Array.isArray(cfg.designExceptions)) defaults.designExceptions = cfg.designExceptions.map(String);
      if (Array.isArray(cfg.targetRoutes)) defaults.targetRoutes = cfg.targetRoutes.map(String);
      if (typeof cfg.preferredStyle === "string") defaults.preferredStyle = cfg.preferredStyle;
      if (Number.isFinite(cfg.maxTokens) && cfg.maxTokens > 0) defaults.maxTokens = cfg.maxTokens;
    } catch {
      // Keep safe defaults if PROJECT_RULES.md JSON block is malformed
    }
  }
  return defaults;
}

export function loadPlaybooks(kitDir, stacks, { includeDesign = false } = {}) {
  const sections = [];
  if (includeDesign) {
    const designPack = readTextIfExists(path.join(kitDir, "stacks", "design-anti-slop.md"));
    if (designPack) sections.push(designPack);
    return sections.join("\n\n---\n\n");
  }
  const core = readTextIfExists(path.join(kitDir, "core", "playbook.md"));
  if (core) sections.push(core);
  for (const stack of stacks) {
    const pack = readTextIfExists(path.join(kitDir, "stacks", `${stack}.md`));
    if (pack) sections.push(pack);
  }
  return sections.join("\n\n---\n\n");
}

function buildGroundedSnippets(projectDir, items) {
  const seen = new Set();
  const blocks = [];
  for (const t of items ?? []) {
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

/**
 * Discovers short excerpts of local relative imports referenced by ticket files
 * so agents see shared helpers/wrappers without dumping the entire repository.
 */
function buildImportedContext(projectDir, items) {
  const exts = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".vue", "/index.ts", "/index.js"];
  const visited = new Set();
  const blocks = [];
  let usedChars = 0;

  for (const t of items ?? []) {
    if (!t.file || t.file === "(runtime)" || isSensitiveFile(t.file)) continue;
    const srcPath = path.join(projectDir, t.file);
    const src = readTextIfExists(srcPath);
    if (!src) continue;
    const importRegex = /(?:import\s+[\s\S]*?from\s+|require\s*\()\s*["'](\.[^"']+)["']/g;
    let m;
    while ((m = importRegex.exec(src)) !== null && usedChars < MAX_IMPORT_CHARS) {
      const spec = m[1];
      const baseDir = path.dirname(srcPath);
      for (const ext of exts) {
        const candidate = path.resolve(baseDir, `${spec}${ext}`);
        const rel = path.relative(projectDir, candidate).replace(/\\/g, "/");
        if (rel.startsWith("..") || visited.has(rel) || isSensitiveFile(rel)) continue;
        const content = readTextIfExists(candidate);
        if (!content) continue;
        visited.add(rel);
        const excerpt = redactSecrets(content.split(/\r?\n/).slice(0, 28).join("\n"));
        const block = `### Imported: ${rel}\n\`\`\`\n${excerpt}\n\`\`\``;
        blocks.push(block);
        usedChars += block.length;
        break;
      }
    }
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

function trimDesignAudit(designAudit) {
  if (!designAudit) return "{}";
  const compact = {
    slopScore: designAudit.slopScore,
    summary: designAudit.summary,
    staticFindings: (designAudit.findings ?? []).slice(0, 30),
    fingerprint: designAudit.fingerprint ?? {},
    runtime: designAudit.runtime ?? { ran: false },
  };
  return JSON.stringify(compact, null, 2).slice(0, MAX_DESIGN_CHARS);
}

function buildMemorySection(memorySnapshot, { team, role, stacks }) {
  if (!memorySnapshot) return "";
  const relevant = retrieveLessons(memorySnapshot, { team, role, stacks, limit: 8 });
  const prefs = team === "B" ? memorySnapshot.ownerProfile?.designPreferences ?? [] : [];
  const block = renderMemoryBlock(relevant, prefs, 1500);
  return block ? `## Learned Memory (ACE Verified Deltas — Team ${team})\n${block}` : "";
}

/**
 * Builds lean, role-specific prompts ordered STATIC-FIRST -> DYNAMIC-LAST
 * to maximize prompt-cache hit rates (~70% measured cost savings).
 */
export function buildAgentPrompt(role, ctx) {
  const {
    kitDir,
    projectDir,
    stackInfo,
    rules,
    audit,
    designAudit,
    tickets,
    rawTickets,
    findings,
    rawFindings,
    fixerResult,
    proposalResult,
    diff,
    failureMemory,
    attempt,
    memorySnapshot,
    escalation,
  } = ctx;

  const stacks = stackInfo?.stacks ?? [];

  // -------- TEAM A (Engineering QA) --------
  if (role === "hunter") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "01-bug-hunter.md"));
    const playbooks = loadPlaybooks(kitDir, stacks);
    const memory = buildMemorySection(memorySnapshot, { team: "A", role: "hunter", stacks });
    return redactSecrets(
      [
        spec,
        `## Active Playbooks\n${playbooks}`,
        memory,
        "---",
        `## Detected Stacks\n${stacks.join(", ")} (TypeScript: ${stackInfo.hasTypeScript}, Backend: ${stackInfo.hasBackend})`,
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Layer 0 Deterministic Audit\n\`\`\`json\n${trimAudit(audit)}\n\`\`\``,
        "## Task\nInspect the project files and Layer 0 evidence above. Return ONLY the strict JSON object specified in your role instructions.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "lead-filter") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "03-review-lead.md"));
    const memory = buildMemorySection(memorySnapshot, { team: "A", role: "lead", stacks });
    return redactSecrets(
      [
        spec,
        memory,
        "---",
        "## Active Mode: `filter`",
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Layer 0 Deterministic Audit\n\`\`\`json\n${trimAudit(audit)}\n\`\`\``,
        `## Candidate Tickets from Agent 1 (Bug Hunter)\n\`\`\`json\n${JSON.stringify(rawTickets ?? [], null, 2)}\n\`\`\``,
        `## Grounded Code Snippets\n${buildGroundedSnippets(projectDir, rawTickets)}`,
        buildImportedContext(projectDir, rawTickets) ? `## Related Local Imports\n${buildImportedContext(projectDir, rawTickets)}` : "",
        "## Task\nVerify each candidate ticket against the code snippets and rules. Approve ONLY real bugs worth fixing. Return ONLY the strict Mode A JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "fixer") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "02-production-fixer.md"));
    const playbooks = loadPlaybooks(kitDir, stacks);
    const memory = buildMemorySection(memorySnapshot, { team: "A", role: "fixer", stacks });
    const memoryBlock = failureMemory
      ? `## IMPORTANT — Previous Attempt Failure Memory (Attempt ${attempt - 1})\nDo NOT repeat this mistake:\n${failureMemory}`
      : "";
    return redactSecrets(
      [
        spec,
        `## Active Playbooks (Follow Production DO Patterns)\n${playbooks}`,
        memory,
        "---",
        `## Detected Stacks\n${stacks.join(", ")}`,
        rules.raw ? `## Project Rules (PROJECT_RULES.md)\n${rules.raw}` : "",
        `## Safety Limits\n- maxDiffLines: ${rules.maxDiffLines}\n- maxFilesChanged: ${rules.maxFilesChanged}\n- doNotTouch: ${JSON.stringify(rules.doNotTouch)}\n- allowNewDependencies: ${rules.allowNewDependencies}`,
        memoryBlock,
        `## Approved Tickets to Fix (Attempt ${attempt})\n\`\`\`json\n${JSON.stringify(tickets ?? [], null, 2)}\n\`\`\``,
        `## Grounded Code Snippets\n${buildGroundedSnippets(projectDir, tickets)}`,
        buildImportedContext(projectDir, tickets) ? `## Shared Helpers to Reuse\n${buildImportedContext(projectDir, tickets)}` : "",
        "## Task\nApply minimal, clean, production-ready fixes ONLY for the approved tickets. Return ONLY the strict JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "lead-verify") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "03-review-lead.md"));
    const memory = buildMemorySection(memorySnapshot, { team: "A", role: "lead", stacks });
    return redactSecrets(
      [
        spec,
        memory,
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

  // -------- TEAM B (Anti-AI-Slop & Visual Hierarchy) --------
  if (role === "b1-slop-auditor") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "b1-slop-auditor.md"));
    const designPack = loadPlaybooks(kitDir, stacks, { includeDesign: true });
    const memory = buildMemorySection(memorySnapshot, { team: "B", role: "b1", stacks });
    return redactSecrets(
      [
        spec,
        `## Anti-AI-Slop & Visual Hierarchy Playbook\n${designPack}`,
        memory,
        "---",
        `## Detected Stacks\n${stacks.join(", ")}`,
        rules.designMd ? `## Declared DESIGN.md\n${rules.designMd}` : "",
        rules.brandLock?.length ? `## Brand Lock (DO NOT FLAG)\n${JSON.stringify(rules.brandLock)}` : "",
        rules.designExceptions?.length ? `## Intentional Design Exceptions\n${JSON.stringify(rules.designExceptions)}` : "",
        rules.preferredStyle ? `## Preferred Style\n${rules.preferredStyle}` : "",
        `## 0-Token Design Layer 0 Audit\n\`\`\`json\n${trimDesignAudit(designAudit)}\n\`\`\``,
        "## Task\nAudit navbar, hero, body, cards, logo/icons, color, typography, spacing, motion, imagery, and copy. Return ONLY the strict JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "b3-filter") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "b3-design-director.md"));
    const memory = buildMemorySection(memorySnapshot, { team: "B", role: "b3", stacks });
    return redactSecrets(
      [
        spec,
        memory,
        "---",
        "## Active Mode: `filter`",
        rules.brandLock?.length ? `## Brand Lock (DROP conflicts)\n${JSON.stringify(rules.brandLock)}` : "",
        rules.designExceptions?.length ? `## Intentional Exceptions (DROP conflicts)\n${JSON.stringify(rules.designExceptions)}` : "",
        `## Candidate Findings from B1 (Slop Auditor)\n\`\`\`json\n${JSON.stringify(rawFindings ?? [], null, 2)}\n\`\`\``,
        `## Grounded Code Snippets\n${buildGroundedSnippets(projectDir, rawFindings)}`,
        "## Task\nDrop subjective taste nitpicks, duplicates, and brand-locked items. Approve ONLY concrete AI-slop/hierarchy issues worth fixing. Return ONLY the strict JSON object with mode='filter'.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "b2-design-fixer") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "b2-design-fixer.md"));
    const designPack = loadPlaybooks(kitDir, stacks, { includeDesign: true });
    const memory = buildMemorySection(memorySnapshot, { team: "B", role: "b2", stacks });
    const modeNote = ctx.applyEdits
      ? "## Active Mode: `applied` (EDIT files in your isolated worktree for approved findings only)"
      : "## Active Mode: `proposal` (DO NOT edit any files — emit exact before/after code + :root CSS/Tailwind tokens)";
    const memoryBlock = failureMemory
      ? `## IMPORTANT — Previous Attempt Feedback (Attempt ${attempt - 1})\n${failureMemory}`
      : "";
    return redactSecrets(
      [
        spec,
        `## Anti-AI-Slop & Visual Hierarchy Playbook\n${designPack}`,
        memory,
        "---",
        modeNote,
        rules.designMd ? `## Existing DESIGN.md\n${rules.designMd}` : "",
        rules.brandLock?.length ? `## Brand Lock\n${JSON.stringify(rules.brandLock)}` : "",
        memoryBlock,
        `## Approved Design Findings (Attempt ${attempt})\n\`\`\`json\n${JSON.stringify(findings ?? [], null, 2)}\n\`\`\``,
        `## Grounded Code Snippets\n${buildGroundedSnippets(projectDir, findings)}`,
        "## Task\nProduce clean, professional, high-hierarchy fixes and cohesive design tokens. Return ONLY the strict JSON object.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  if (role === "b3-verify") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "b3-design-director.md"));
    const memory = buildMemorySection(memorySnapshot, { team: "B", role: "b3", stacks });
    return redactSecrets(
      [
        spec,
        memory,
        "---",
        "## Active Mode: `verify`",
        `## Approved Findings Being Reviewed\n\`\`\`json\n${JSON.stringify(findings ?? [], null, 2)}\n\`\`\``,
        `## B2 Design Fixer Output\n\`\`\`json\n${JSON.stringify(proposalResult ?? {}, null, 2).slice(0, 6000)}\n\`\`\``,
        diff ? `## Actual Design git diff\n\`\`\`diff\n${String(diff).slice(0, MAX_DIFF_CHARS)}\n\`\`\`` : "",
        "## Task\nVerify fixes/proposals achieve clean hierarchy, remove AI slop, and respect brand locks with zero vague advice. Return ONLY the strict JSON object with mode='verify'.",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  // -------- SUPER AGENT (Dormant Escalation Arbiter) --------
  if (role === "super-agent") {
    const spec = readTextIfExists(path.join(kitDir, "agents", "00-super-agent.md"));
    return redactSecrets(
      [
        spec,
        "---",
        "## Compact Escalation Digest",
        JSON.stringify(escalation ?? {}, null, 2).slice(0, 1500),
        "## Task\nReturn ONLY the strict JSON decision: UNBLOCK (one surgical instruction) or ESCALATE_OWNER (with clear A/B/C ownerOptions).",
      ].join("\n\n")
    );
  }

  throw new Error(`Unknown agent role: ${role}`);
}
