import fs from "node:fs";
import path from "node:path";

const ALLOWED_SEVERITIES = new Set(["blocker", "major", "polish"]);
const ALLOWED_LEAD_STATUSES = new Set(["PASS", "RETRY", "NEEDS_HUMAN"]);
const ALLOWED_SUPER_DECISIONS = new Set(["UNBLOCK", "ESCALATE_OWNER"]);
const ALLOWED_DESIGN_AREAS = new Set([
  "navbar",
  "hero",
  "body",
  "cards",
  "logo",
  "color",
  "typography",
  "spacing",
  "motion",
  "copy",
  "imagery",
  "a11y",
  "performance",
]);

/**
 * Extracts a JSON object from raw LLM/CLI output (handles markdown fences,
 * `structured_output`, CLI envelopes `{ result }` / `{ response }`, Codex JSONL,
 * and leading/trailing prose).
 */
export function extractJson(raw) {
  if (raw && typeof raw === "object") {
    return unwrapCliEnvelope(raw);
  }
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("Empty agent output; expected JSON object.");

  // 1) Try direct parse first
  const direct = tryParse(text);
  if (direct !== null) {
    return unwrapCliEnvelope(direct);
  }

  // 2) Try Codex JSONL (last agent_message or message event carrying JSON)
  if (text.includes("\n") && text.includes('"type"')) {
    const lines = text.split(/\r?\n/).reverse();
    for (const line of lines) {
      const parsed = tryParse(line.trim());
      if (parsed?.item?.text && typeof parsed.item.text === "string") {
        try {
          return extractJson(parsed.item.text);
        } catch {
          // continue scanning
        }
      }
      if (parsed?.msg?.text && typeof parsed.msg.text === "string") {
        try {
          return extractJson(parsed.msg.text);
        } catch {
          // continue scanning
        }
      }
    }
  }

  // 3) Try fenced ```json ... ``` blocks
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRegex.exec(text)) !== null) {
    const parsed = tryParse(match[1].trim());
    if (parsed !== null && typeof parsed === "object") {
      return unwrapCliEnvelope(parsed);
    }
  }

  // 4) Balanced-brace scan for outermost JSON object
  const extracted = findOutermostJsonObject(text);
  if (extracted !== null) {
    return unwrapCliEnvelope(extracted);
  }

  throw new Error("Could not extract valid JSON object from agent output.");
}

function tryParse(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function unwrapCliEnvelope(obj) {
  if (!obj || typeof obj !== "object") return obj;
  // Prefer structured_output emitted by `claude --json-schema` or `agy --json-schema`
  if (!obj.agent && obj.structured_output && typeof obj.structured_output === "object") {
    return obj.structured_output;
  }
  if (!obj.agent && typeof obj.result === "string" && obj.result.trim().length > 0) {
    try {
      return extractJson(obj.result);
    } catch {
      return obj;
    }
  }
  if (!obj.agent && typeof obj.response === "string" && obj.response.trim().length > 0) {
    try {
      return extractJson(obj.response);
    } catch {
      return obj;
    }
  }
  return obj;
}

function findOutermostJsonObject(text) {
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === "{") depth++;
      if (ch === "}") {
        depth--;
        if (depth === 0) {
          const candidate = tryParse(text.slice(start, i + 1));
          if (candidate !== null && typeof candidate === "object") {
            return candidate;
          }
          break;
        }
      }
    }
  }
  return null;
}

function isSafeRelativePath(projectDir, filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const cleaned = filePath.trim().replace(/\\/g, "/");
  if (path.isAbsolute(cleaned) || cleaned.includes("\0")) return null;
  const root = path.resolve(projectDir);
  const resolved = path.resolve(root, cleaned);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return { rel: path.relative(root, resolved).replace(/\\/g, "/"), abs: resolved };
}

function groundFileLine(item, projectDir) {
  const isRuntimeTarget = item.file === "(runtime)" || item.file.startsWith("http");
  if (isRuntimeTarget) return { ok: true, file: item.file };
  const safe = isSafeRelativePath(projectDir, item.file);
  if (!safe) return { ok: false, reason: `unsafe or invalid path "${item.file}"` };
  if (!fs.existsSync(safe.abs) || !fs.statSync(safe.abs).isFile()) {
    return { ok: false, reason: `hallucinated file "${item.file}" does not exist` };
  }
  const lineCount = fs.readFileSync(safe.abs, "utf8").split(/\r?\n/).length;
  if (item.line > lineCount) {
    return { ok: false, reason: `line ${item.line} exceeds file length (${lineCount}) in "${safe.rel}"` };
  }
  return { ok: true, file: safe.rel };
}

export function validateTicket(raw, index = 0) {
  if (!raw || typeof raw !== "object") return { ok: false, reason: `ticket[${index}] is not an object` };
  const severity = String(raw.severity ?? "").toLowerCase();
  if (!ALLOWED_SEVERITIES.has(severity)) return { ok: false, reason: `invalid severity "${raw.severity}"` };
  const title = String(raw.title ?? "").trim();
  const file = String(raw.file ?? "").trim();
  const evidence = String(raw.evidence ?? "").trim();
  if (!title || !file || !evidence) {
    return { ok: false, reason: "missing required fields (title, file, or evidence)" };
  }
  const line = Number.isInteger(Number(raw.line)) && Number(raw.line) >= 1 ? Number(raw.line) : 1;
  return {
    ok: true,
    ticket: {
      id: String(raw.id || `BUG-${String(index + 1).padStart(3, "0")}`).trim(),
      severity,
      category: String(raw.category || "general").trim(),
      ruleId: String(raw.ruleId || "CORE-00").trim(),
      file: file.replace(/\\/g, "/"),
      line,
      title,
      evidence,
      whyItBreaks: String(raw.whyItBreaks || "").trim(),
      proposedFix: String(raw.proposedFix || "").trim(),
    },
  };
}

export function groundTickets(rawTickets, projectDir) {
  const valid = [];
  const dropped = [];
  const seenKeys = new Set();

  if (!Array.isArray(rawTickets)) {
    return { valid, dropped: [{ id: "schema", reason: "tickets field is not an array" }] };
  }

  for (let i = 0; i < rawTickets.length; i++) {
    const checked = validateTicket(rawTickets[i], i);
    if (!checked.ok) {
      dropped.push({ id: rawTickets[i]?.id || `idx-${i}`, reason: checked.reason });
      continue;
    }
    const ticket = checked.ticket;
    const grounded = groundFileLine(ticket, projectDir);
    if (!grounded.ok) {
      dropped.push({ id: ticket.id, reason: grounded.reason });
      continue;
    }
    ticket.file = grounded.file;

    const dedupKey = `${ticket.file}:${ticket.line}:${ticket.ruleId}:${ticket.title.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) {
      dropped.push({ id: ticket.id, reason: "duplicate ticket" });
      continue;
    }
    seenKeys.add(dedupKey);
    valid.push(ticket);
  }

  return { valid, dropped };
}

export function groundDesignFindings(rawFindings, projectDir) {
  const valid = [];
  const dropped = [];
  const seenKeys = new Set();

  if (!Array.isArray(rawFindings)) {
    return { valid, dropped: [{ id: "schema", reason: "findings field is not an array" }] };
  }

  for (let i = 0; i < rawFindings.length; i++) {
    const raw = rawFindings[i];
    if (!raw || typeof raw !== "object") {
      dropped.push({ id: `idx-${i}`, reason: "finding is not an object" });
      continue;
    }
    const severity = String(raw.severity ?? "").toLowerCase();
    if (!ALLOWED_SEVERITIES.has(severity)) {
      dropped.push({ id: raw.id || `idx-${i}`, reason: `invalid severity "${raw.severity}"` });
      continue;
    }
    const area = String(raw.area || "body").toLowerCase();
    const title = String(raw.title ?? "").trim();
    const file = String(raw.file ?? "").trim();
    const evidence = String(raw.evidence ?? "").trim();
    if (!title || !file || !evidence) {
      dropped.push({ id: raw.id || `idx-${i}`, reason: "missing required fields (title, file, or evidence)" });
      continue;
    }
    const finding = {
      id: String(raw.id || `SLOP-${String(i + 1).padStart(3, "0")}`).trim(),
      severity,
      area: ALLOWED_DESIGN_AREAS.has(area) ? area : "body",
      ruleId: String(raw.ruleId || "SLOP-00").trim(),
      file: file.replace(/\\/g, "/"),
      line: Number.isInteger(Number(raw.line)) && Number(raw.line) >= 1 ? Number(raw.line) : 1,
      title,
      evidence,
      whySlop: String(raw.whySlop || "").trim(),
      beforeAfterFix: String(raw.beforeAfterFix || "").trim(),
    };

    const grounded = groundFileLine(finding, projectDir);
    if (!grounded.ok) {
      dropped.push({ id: finding.id, reason: grounded.reason });
      continue;
    }
    finding.file = grounded.file;

    const dedupKey = `${finding.file}:${finding.line}:${finding.ruleId}:${finding.title.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) {
      dropped.push({ id: finding.id, reason: "duplicate finding" });
      continue;
    }
    seenKeys.add(dedupKey);
    valid.push(finding);
  }

  return { valid, dropped };
}

// -------- Team A Validators --------
export function validateHunterOutput(raw, projectDir) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("Hunter output is not an object.");
  const { valid, dropped } = groundTickets(data.tickets ?? [], projectDir);
  return {
    agent: "hunter",
    summary: String(data.summary ?? "").trim(),
    tickets: valid.slice(0, 15),
    dropped,
  };
}

export function validateLeadFilterOutput(raw, projectDir) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("Lead filter output is not an object.");
  const { valid, dropped } = groundTickets(data.approvedTickets ?? [], projectDir);
  const leadDropped = Array.isArray(data.droppedTickets) ? data.droppedTickets : [];
  return {
    agent: "lead-filter",
    summary: String(data.summary ?? "").trim(),
    approvedTickets: valid,
    droppedTickets: [...leadDropped, ...dropped],
  };
}

export function validateFixerOutput(raw) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("Fixer output is not an object.");
  return {
    agent: "fixer",
    summary: String(data.summary ?? "").trim(),
    fixedTicketIds: Array.isArray(data.fixedTicketIds) ? data.fixedTicketIds.map(String) : [],
    skippedTickets: Array.isArray(data.skippedTickets) ? data.skippedTickets : [],
    notes: String(data.notes ?? "").trim(),
  };
}

export function validateLeadVerifyOutput(raw, projectDir) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("Lead verify output is not an object.");
  const status = String(data.status ?? "").toUpperCase();
  if (!ALLOWED_LEAD_STATUSES.has(status)) {
    throw new Error(`Invalid lead verify status "${data.status}". Expected PASS | RETRY | NEEDS_HUMAN.`);
  }
  const { valid, dropped } = groundTickets(data.remainingTickets ?? [], projectDir);
  return {
    agent: "lead-verify",
    status,
    summary: String(data.summary ?? "").trim(),
    verifiedTicketIds: Array.isArray(data.verifiedTicketIds) ? data.verifiedTicketIds.map(String) : [],
    remainingTickets: valid,
    droppedTickets: dropped,
    failureMemory: String(data.failureMemory ?? "").trim(),
  };
}

// -------- Team B Validators --------
export function validateB1SlopOutput(raw, projectDir) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("B1 slop auditor output is not an object.");
  const { valid, dropped } = groundDesignFindings(data.findings ?? [], projectDir);
  const slopScore = Number.isFinite(Number(data.slopScore)) ? Math.max(0, Math.min(100, Math.round(Number(data.slopScore)))) : 0;
  return {
    agent: "b1-slop-auditor",
    summary: String(data.summary ?? "").trim(),
    slopScore,
    findings: valid.slice(0, 15),
    dropped,
  };
}

export function validateB2DesignFixerOutput(raw) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("B2 design fixer output is not an object.");
  const mode = data.mode === "applied" ? "applied" : "proposal";
  const proposals = Array.isArray(data.proposals)
    ? data.proposals
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
          findingId: String(p.findingId || "").trim(),
          file: String(p.file || "").trim(),
          before: String(p.before || "").trim(),
          after: String(p.after || "").trim(),
          rationale: String(p.rationale || "").trim(),
        }))
    : [];
  const dt = data.designTokens && typeof data.designTokens === "object" ? data.designTokens : {};
  return {
    agent: "b2-design-fixer",
    summary: String(data.summary ?? "").trim(),
    mode,
    proposals,
    designTokens: {
      cssRoot: String(dt.cssRoot ?? "").trim(),
      fontPairing: String(dt.fontPairing ?? "").trim(),
      paletteSummary: String(dt.paletteSummary ?? "").trim(),
    },
    appliedFindingIds: Array.isArray(data.appliedFindingIds) ? data.appliedFindingIds.map(String) : [],
    notes: String(data.notes ?? "").trim(),
  };
}

export function validateB3DirectorOutput(raw, projectDir) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("B3 design director output is not an object.");
  const status = String(data.status ?? "PASS").toUpperCase();
  if (!ALLOWED_LEAD_STATUSES.has(status)) {
    throw new Error(`Invalid B3 status "${data.status}". Expected PASS | RETRY | NEEDS_HUMAN.`);
  }
  const approved = groundDesignFindings(data.approvedFindings ?? [], projectDir);
  const remaining = groundDesignFindings(data.remainingFindings ?? [], projectDir);
  const droppedRaw = Array.isArray(data.droppedFindings) ? data.droppedFindings : [];
  return {
    agent: "b3-design-director",
    mode: data.mode === "verify" ? "verify" : "filter",
    status,
    summary: String(data.summary ?? "").trim(),
    approvedFindings: approved.valid,
    droppedFindings: [...droppedRaw, ...approved.dropped],
    remainingFindings: remaining.valid,
    actionPlan: Array.isArray(data.actionPlan) ? data.actionPlan.map(String) : [],
    tasteLessons: Array.isArray(data.tasteLessons) ? data.tasteLessons.map(String) : [],
  };
}

// -------- Super Agent Validator --------
export function validateSuperAgentOutput(raw) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") throw new Error("Super agent output is not an object.");
  const decision = String(data.decision ?? "").toUpperCase();
  if (!ALLOWED_SUPER_DECISIONS.has(decision)) {
    throw new Error(`Invalid super agent decision "${data.decision}". Expected UNBLOCK | ESCALATE_OWNER.`);
  }
  const confidence = Number.isFinite(Number(data.confidence)) ? Math.max(0, Math.min(1, Number(data.confidence))) : 0.5;
  return {
    agent: "super-agent",
    decision,
    diagnosis: String(data.diagnosis ?? "").trim(),
    instruction: String(data.instruction ?? "").trim(),
    confidence,
    ownerOptions: Array.isArray(data.ownerOptions)
      ? data.ownerOptions
          .filter((o) => o && typeof o === "object")
          .map((o, i) => ({
            id: String(o.id || String.fromCharCode(65 + i)),
            label: String(o.label || "").trim(),
            impact: String(o.impact || "").trim(),
          }))
      : [],
  };
}
