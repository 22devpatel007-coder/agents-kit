import { redactSecrets } from "./secret-guard.mjs";

/**
 * Compares Team A (Engineering QA) vs Team B (Anti-AI-Slop & Design):
 * - Ranks #1 by FEWEST total tokens (per owner requirement)
 * - Disqualifies empty/errored/stuck runs so a lazy team cannot game Rank #1
 * - Displays Quality & Efficiency metrics alongside Token Rank
 * - Final winner is ALWAYS left to the owner (PENDING_OWNER_DECISION)
 */
export function buildTeamComparison({ teamA = null, teamB = null, ledgerSnapshot }) {
  const candidates = [];

  if (teamA) {
    const tokens = ledgerSnapshot?.byTeam?.A ?? { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheHitPct: 0, source: "none", calls: 0 };
    const delivered = (teamA.approvedTickets?.length ?? 0) + (teamA.fixesApplied ?? 0);
    const eligible = !teamA.stuck && !teamA.error && tokens.calls > 0 && teamA.verdict !== "ERROR";
    const efficiency = tokens.totalTokens > 0 ? Number((((teamA.approvedTickets?.length ?? 0) * 1000) / tokens.totalTokens).toFixed(2)) : 0;
    candidates.push({
      team: "A",
      name: "Team A — Engineering QA",
      verdict: teamA.verdict,
      eligible,
      disqualifyReason: eligible ? "" : teamA.error ? "errored" : teamA.stuck ? "stuck" : "no-work",
      totalTokens: tokens.totalTokens,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cacheHitPct: tokens.cacheHitPct,
      tokenSource: tokens.source,
      calls: tokens.calls,
      costUsd: tokens.costUsd ?? null,
      verifiedFindings: teamA.approvedTickets?.length ?? 0,
      delivered,
      filteredNoise: teamA.droppedTickets?.length ?? 0,
      rollbacks: teamA.rollbacks ?? 0,
      efficiencyPer1kTokens: efficiency,
      branch: teamA.branch ?? null,
    });
  }

  if (teamB) {
    const tokens = ledgerSnapshot?.byTeam?.B ?? { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheHitPct: 0, source: "none", calls: 0 };
    const delivered = (teamB.proposals?.length ?? 0) + (teamB.appliedCount ?? 0);
    const eligible = !teamB.stuck && !teamB.error && tokens.calls > 0 && teamB.verdict !== "ERROR";
    const efficiency = tokens.totalTokens > 0 ? Number((((teamB.approvedFindings?.length ?? 0) * 1000) / tokens.totalTokens).toFixed(2)) : 0;
    candidates.push({
      team: "B",
      name: "Team B — Anti-AI-Slop & Design",
      verdict: teamB.verdict,
      eligible,
      disqualifyReason: eligible ? "" : teamB.error ? "errored" : teamB.stuck ? "stuck" : "no-work",
      totalTokens: tokens.totalTokens,
      inputTokens: tokens.inputTokens,
      outputTokens: tokens.outputTokens,
      cacheHitPct: tokens.cacheHitPct,
      tokenSource: tokens.source,
      calls: tokens.calls,
      costUsd: tokens.costUsd ?? null,
      verifiedFindings: teamB.approvedFindings?.length ?? 0,
      delivered,
      filteredNoise: teamB.droppedFindings?.length ?? 0,
      rollbacks: 0,
      efficiencyPer1kTokens: efficiency,
      slopScore: teamB.initialSlopScore ?? null,
      branch: teamB.branch ?? null,
    });
  }

  // Sort eligible teams first by FEWEST tokens; disqualified teams appear last
  const ranked = [...candidates].sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.totalTokens !== b.totalTokens) return a.totalTokens - b.totalTokens;
    return b.efficiencyPer1kTokens - a.efficiencyPer1kTokens;
  });

  ranked.forEach((entry, idx) => {
    entry.tokenRank = entry.eligible ? idx + 1 : null;
  });

  return {
    rankingPolicy: "Fewest tokens = Rank #1 (eligible non-stuck runs only). Final winner is decided by the owner.",
    ownerStatus: "PENDING_OWNER_DECISION",
    superTokens: ledgerSnapshot?.byTeam?.super?.totalTokens ?? 0,
    teams: ranked,
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function writeDesignReport(tracer, { designAudit, teamB }) {
  const findings = teamB?.approvedFindings ?? designAudit?.findings ?? [];
  const proposals = teamB?.proposals ?? [];
  const actionPlan = teamB?.actionPlan ?? [];
  const tokens = teamB?.designTokens ?? {};

  const findingLines = findings
    .map((f) => `- **[${String(f.severity).toUpperCase()}]** \`${f.ruleId}\` (${f.area}) — \`${f.file}:${f.line}\`: ${f.title || f.message}`)
    .join("\n");

  const proposalLines = proposals
    .map(
      (p) =>
        `### ${p.findingId} — \`${p.file}\`\n- **Before:** \`${p.before}\`\n- **After:** \`${p.after}\`\n- **Why:** ${p.rationale}`
    )
    .join("\n\n");

  const md = [
    `# Anti-AI-Slop & Visual Hierarchy Report`,
    ``,
    `- **Slop Score:** **${designAudit?.slopScore ?? 0} / 100** (lower is cleaner)`,
    `- **Verdict:** **${teamB?.verdict ?? (designAudit?.passed ? "PASS" : "NEEDS_REVIEW")}**`,
    `- **Mode:** ${teamB?.mode ?? "audit-only"}`,
    `- **Branch:** ${teamB?.branch ?? "(read-only — no edits applied)"}`,
    ``,
    `## Findings (${findings.length})`,
    findingLines || `_No AI-slop or hierarchy defects detected._`,
    ``,
    tokens.cssRoot
      ? `## Recommended Design Tokens\n- **Fonts:** ${tokens.fontPairing || "(unchanged)"}\n- **Palette:** ${tokens.paletteSummary || ""}\n\n\`\`\`css\n${tokens.cssRoot}\n\`\`\``
      : "",
    proposalLines ? `\n## Before → After Fix Proposals\n${proposalLines}` : "",
    actionPlan.length ? `\n## Prioritized Action Plan\n${actionPlan.map((a, i) => `${i + 1}. ${a}`).join("\n")}` : "",
    ``,
  ]
    .filter(Boolean)
    .join("\n");

  return tracer.writeFile("DESIGN_REPORT.md", redactSecrets(md));
}

/**
 * Builds exact, ready-to-copy manual self-learning commands for the end of a run
 * so the owner always knows what needs manual review/approval without hunting for IDs.
 */
export function buildManualCommands({
  runId,
  projectDir,
  savedCandidates = [],
  promotableLessons = [],
  teamATokens = 0,
  teamBTokens = 0,
  hasTeamB = false,
}) {
  const safeDir = projectDir ? JSON.stringify(projectDir) : '"."';
  const items = [];

  if (savedCandidates.length > 0) {
    items.push({
      label: `Review ${savedCandidates.length} new candidate lesson(s) saved from this run`,
      cmd: `frontend-qa learn list --dir ${safeDir} --status candidate`,
    });
    for (const c of savedCandidates.slice(0, 6)) {
      const short = String(c.lesson || c.ruleId || "").replace(/"/g, "'").slice(0, 72);
      items.push({
        label: `Approve or reject ${c.id} (${c.team}/${c.type}: ${short})`,
        cmd: `frontend-qa learn approve ${c.id}   # or: frontend-qa learn reject ${c.id}`,
      });
    }
  }

  for (const p of promotableLessons.slice(0, 3)) {
    items.push({
      label: `Promote proven lesson ${p.id} (helpfulCount=${p.helpfulCount}) into playbooks`,
      cmd: `frontend-qa learn promote ${p.id}`,
    });
  }

  if (hasTeamB) {
    items.push({
      label: "Record which team YOU picked as winner (teaches future runs)",
      cmd: `frontend-qa learn rank --run ${runId} --winner A --a-tokens ${teamATokens} --b-tokens ${teamBTokens} --note "why"`,
    });
  }

  items.push({
    label: "Optional: save a personal design taste preference for all future projects",
    cmd: `frontend-qa learn pref "Clean 1px borders, solid dark headings, single accent color"`,
  });

  items.push({
    label: "Optional: sync ~/.frontend-qa/ to your private memory repo across PCs",
    cmd: `frontend-qa learn sync`,
  });

  return items;
}

export function formatManualCommandsText(items) {
  if (!items?.length) return "";
  const lines = ["", "Manual Steps (Run Yourself — Copy & Paste):"];
  for (const item of items) {
    lines.push(`  • ${item.label}`);
    lines.push(`    ${item.cmd}`);
  }
  return lines.join("\n");
}

export function writeOwnerDecisionDocs(
  tracer,
  { runId, comparison, escalations = [], bothStuck = false, teamA = null, teamB = null, manualCommands = [] }
) {
  const rankRows = comparison.teams
    .map(
      (t) =>
        `| ${t.tokenRank ? `#${t.tokenRank}` : "DQ"} | ${t.name} | ${t.verdict} | ${t.totalTokens.toLocaleString()} (${t.tokenSource}) | ${t.cacheHitPct}% | ${t.verifiedFindings} | ${t.delivered} | ${t.efficiencyPer1kTokens}/1k |`
    )
    .join("\n");

  const escLines = escalations.length
    ? escalations
        .map((e) => {
          const opts = (e.ownerOptions ?? []).map((o) => `  - **${o.id}:** ${o.label} _(${o.impact})_`).join("\n");
          return `### Team ${e.team} — \`${e.decision}\` (confidence ${Math.round((e.confidence ?? 0) * 100)}%)\n- **Trigger:** ${e.trigger}\n- **Diagnosis:** ${e.diagnosis}\n${opts || "  - Review run trace and decide next action."}`;
        })
        .join("\n\n")
    : "_No escalations — Super Agent stayed dormant (0 tokens)._";

  const manualList = manualCommands.length
    ? manualCommands
    : buildManualCommands({
        runId,
        teamATokens: teamA?.tokens?.totalTokens ?? 0,
        teamBTokens: teamB?.tokens?.totalTokens ?? 0,
        hasTeamB: Boolean(teamB),
      });

  const manualMd = manualList.map((m) => `# ${m.label}\n${m.cmd}`).join("\n\n");

  const md = [
    `# Owner Decision & Team Comparison`,
    ``,
    bothStuck
      ? `> **HARD STOP:** Both Team A and Team B got stuck. No further tokens will be spent until you decide.`
      : `- **Status:** **${comparison.ownerStatus}**`,
    `- **Run ID:** \`${runId}\``,
    `- **Super Agent Tokens:** ${comparison.superTokens.toLocaleString()}`,
    `- **Rule:** ${comparison.rankingPolicy}`,
    ``,
    `## Team Token Rank & Efficiency`,
    `| Token Rank | Team | Verdict | Tokens | Cache Hit | Verified | Delivered | Efficiency |`,
    `|---|---|---|---|---|---|---|---|`,
    rankRows || `| — | — | — | — | — | — | — | — |`,
    ``,
    `## Escalations`,
    escLines,
    ``,
    `## Manual Next Steps (Copy & Paste)`,
    `\`\`\`bash`,
    manualMd,
    `\`\`\``,
    ``,
  ].join("\n");

  const mdPath = tracer.writeFile("OWNER_DECISION.md", md);

  // Clean, high-contrast, accessible Owner Dashboard (deliberately non-slop design!)
  const tableHtml = comparison.teams
    .map(
      (t) => `<tr>
        <td class="num">${t.tokenRank ? `#${t.tokenRank}` : `<span class="badge warn">DQ (${escapeHtml(t.disqualifyReason)})</span>`}</td>
        <td><strong>${escapeHtml(t.name)}</strong></td>
        <td><span class="badge ${t.verdict === "PASS" ? "ok" : "warn"}">${escapeHtml(t.verdict)}</span></td>
        <td class="num">${t.totalTokens.toLocaleString()} <small>${escapeHtml(t.tokenSource)}</small></td>
        <td class="num">${t.cacheHitPct}%</td>
        <td class="num">${t.verifiedFindings}</td>
        <td class="num">${t.delivered}</td>
        <td class="num">${t.efficiencyPer1kTokens}/1k</td>
      </tr>`
    )
    .join("");

  const escHtml = escalations.length
    ? escalations
        .map(
          (e) => `<div class="panel">
            <h3>Team ${escapeHtml(e.team)} — ${escapeHtml(e.decision)}</h3>
            <p><strong>Trigger:</strong> ${escapeHtml(e.trigger)}</p>
            <p><strong>Diagnosis:</strong> ${escapeHtml(e.diagnosis)}</p>
            <ul>${(e.ownerOptions ?? []).map((o) => `<li><strong>${escapeHtml(o.id)}:</strong> ${escapeHtml(o.label)} <em>(${escapeHtml(o.impact)})</em></li>`).join("")}</ul>
          </div>`
        )
        .join("")
    : `<p class="muted">Super Agent stayed dormant (0 tokens spent).</p>`;

  const manualHtml = manualList
    .map((m) => `# ${escapeHtml(m.label)}\n${escapeHtml(m.cmd)}`)
    .join("\n\n");

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Owner Decision — ${escapeHtml(runId)}</title>
  <style>
    :root { --bg:#f8fafc; --surface:#ffffff; --ink:#0f172a; --muted:#475569; --border:#e2e8f0; --accent:#0f766e; --ok-bg:#dcfce7; --ok-ink:#166534; --warn-bg:#fef3c7; --warn-ink:#92400e; --stop-bg:#fee2e2; --stop-ink:#991b1b; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.5; }
    main { max-width: 1040px; margin: 0 auto; padding: 40px 24px 64px; }
    h1 { font-size: 1.875rem; letter-spacing: -0.025em; margin: 0 0 8px; }
    h2 { font-size: 1.25rem; margin: 36px 0 12px; letter-spacing: -0.015em; }
    .muted { color: var(--muted); font-size: 0.95rem; margin: 0 0 24px; }
    .alert { background: var(--stop-bg); color: var(--stop-ink); border: 1px solid #fecaca; padding: 14px 16px; border-radius: 8px; font-weight: 600; margin-bottom: 24px; }
    .wrap { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
    th, td { text-align: left; padding: 12px 14px; border-bottom: 1px solid var(--border); }
    th { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); background: #f1f5f9; }
    tr:last-child td { border-bottom: 0; }
    .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 0.78rem; font-weight: 600; }
    .badge.ok { background: var(--ok-bg); color: var(--ok-ink); }
    .badge.warn { background: var(--warn-bg); color: var(--warn-ink); }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 16px 20px; margin-bottom: 12px; }
    .panel h3 { margin: 0 0 8px; font-size: 1rem; }
    pre { background: #0f172a; color: #f8fafc; padding: 14px 16px; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
    small { color: var(--muted); font-weight: 400; }
  </style>
</head>
<body>
  <main>
    <h1>Owner Decision &amp; Team Comparison</h1>
    <p class="muted">Run <code>${escapeHtml(runId)}</code> · Super Agent tokens: <strong>${comparison.superTokens.toLocaleString()}</strong> · ${escapeHtml(comparison.rankingPolicy)}</p>
    ${bothStuck ? `<div class="alert">HARD STOP: Both Team A and Team B are stuck. Waiting for your decision before spending any more tokens.</div>` : ""}
    <h2>Token Rank &amp; Efficiency</h2>
    <div class="wrap">
      <table>
        <thead><tr><th>Rank</th><th>Team</th><th>Verdict</th><th>Tokens</th><th>Cache</th><th>Verified</th><th>Delivered</th><th>Efficiency</th></tr></thead>
        <tbody>${tableHtml}</tbody>
      </table>
    </div>
    <h2>Escalations</h2>
    ${escHtml}
    <h2>Manual Next Steps (Copy &amp; Paste)</h2>
    <pre>${manualHtml}</pre>
  </main>
</body>
</html>
`;

  const htmlPath = tracer.writeFile("OWNER_DECISION.html", html);
  return { mdPath, htmlPath };
}
