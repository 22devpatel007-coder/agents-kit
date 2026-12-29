import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./secret-guard.mjs";

/**
 * Structured run tracer for full observability (.qa-runs/<timestamp>/).
 */
export function createTracer(projectDir, { label = "run" } = {}) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const runDir = path.join(projectDir, ".qa-runs", `${stamp}-${label}`);
  fs.mkdirSync(runDir, { recursive: true });
  const events = [];
  const startedAt = Date.now();

  return {
    runDir,
    writeFile(relName, content) {
      const target = path.join(runDir, relName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const text = typeof content === "string" ? content : JSON.stringify(content, null, 2);
      fs.writeFileSync(target, redactSecrets(text), "utf8");
      return target;
    },
    record(stage, data = {}) {
      events.push({
        time: new Date().toISOString(),
        elapsedMs: Date.now() - startedAt,
        stage,
        ...data,
      });
      this.writeFile("trace.json", { startedAt: new Date(startedAt).toISOString(), events });
    },
    elapsedMs() {
      return Date.now() - startedAt;
    },
  };
}

/**
 * Generates a client-friendly Pre-Launch QA Summary markdown report.
 */
export function writeQaReport(tracer, summary) {
  const statusIcon =
    summary.verdict === "PASS"
      ? "PASS"
      : summary.verdict === "AUDIT_ONLY"
        ? "AUDIT COMPLETE"
        : "NEEDS REVIEW";

  const checksTable = (summary.finalAudit?.checks ?? [])
    .map((c) => `| ${c.name} | ${c.ok ? "PASS" : "FAIL"} |`)
    .join("\n");

  const staticLines = (summary.finalAudit?.staticFindings ?? [])
    .slice(0, 20)
    .map((f) => `- **[${f.severity.toUpperCase()}]** \`${f.ruleId}\` — \`${f.file}:${f.line}\`: ${f.message}`)
    .join("\n");

  const approvedLines = (summary.approvedTickets ?? [])
    .map((t) => `- **[${t.severity.toUpperCase()}]** \`${t.id}\` (\`${t.ruleId}\`) — \`${t.file}:${t.line}\`: ${t.title}`)
    .join("\n");

  const droppedLines = (summary.droppedTickets ?? [])
    .map((d) => `- \`${d.id}\` — ${d.reason}`)
    .join("\n");

  const md = [
    `# Frontend Pre-Launch QA Report`,
    ``,
    `- **Verdict:** **${statusIcon}**`,
    `- **Project:** \`${summary.projectDir}\``,
    `- **Detected Stacks:** ${(summary.stacks ?? []).join(", ")}`,
    `- **Branch:** ${summary.branch ?? "(no branch created)"}`,
    `- **CLI Adapter:** ${summary.cliLabel ?? "audit-only"}`,
    `- **Loops Used:** ${summary.attempts ?? 0} / ${summary.maxLoops ?? 0}`,
    `- **Duration:** ${((summary.durationMs ?? 0) / 1000).toFixed(1)}s`,
    `- **Trace Folder:** \`${tracer.runDir}\``,
    ``,
    `## Layer 0 Automated Checks`,
    checksTable
      ? `| Check | Status |\n|---|---|\n${checksTable}`
      : `_No package scripts executed._`,
    ``,
    `### Deterministic Static Findings (${summary.finalAudit?.staticFindings?.length ?? 0})`,
    staticLines || `_None — clean._`,
    ``,
    `### Live Browser Audit`,
    summary.finalAudit?.browser?.ran
      ? `- URL: \`${summary.finalAudit.browser.url}\`\n- Viewports checked: ${(summary.finalAudit.browser.viewports ?? []).join(", ")}\n- Issues found: ${summary.finalAudit.browser.issues?.length ?? 0}`
      : `_Skipped (${summary.finalAudit?.browser?.note ?? "no --url provided"})._`,
    ``,
    `## Agent Team Results`,
    approvedLines ? `### Approved Bugs\n${approvedLines}` : `_No agent bug tickets approved._`,
    droppedLines ? `\n### Filtered / Dropped Noise\n${droppedLines}` : "",
    summary.notes ? `\n### Notes / Next Actions\n${summary.notes}` : "",
    summary.manualCommands?.length
      ? `\n## Manual Next Steps (Copy & Paste)\n\`\`\`bash\n${summary.manualCommands.map((m) => `# ${m.label}\n${m.cmd}`).join("\n\n")}\n\`\`\``
      : "",
    ``,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  return tracer.writeFile("QA_REPORT.md", md);
}
