import fs from "node:fs";
import path from "node:path";

const ALLOWED_SEVERITIES = new Set(["blocker", "major", "polish"]);
const ALLOWED_LEAD_STATUSES = new Set(["PASS", "RETRY", "NEEDS_HUMAN"]);

/**
 * Extracts a JSON object from raw LLM/CLI output (handles markdown fences,
 * CLI JSON wrappers like `{ result: "..." }`, and leading/trailing prose).
 */
export function extractJson(raw) {
  if (raw && typeof raw === "object") return raw;
  const text = String(raw ?? "").trim();
  if (!text) throw new Error("Empty agent output; expected JSON object.");

  // 1) Try direct parse first
  const direct = tryParse(text);
  if (direct !== null) {
    return unwrapCliEnvelope(direct);
  }

  // 2) Try fenced ```json ... ``` blocks
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRegex.exec(text)) !== null) {
    const parsed = tryParse(match[1].trim());
    if (parsed !== null && typeof parsed === "object") {
      return unwrapCliEnvelope(parsed);
    }
  }

  // 3) Balanced-brace scan for outermost JSON object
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
  // Handle wrappers from `claude -p --output-format json`, `gemini -p --output-format json`, etc.
  if (
    obj &&
    typeof obj === "object" &&
    !obj.agent &&
    typeof obj.result === "string" &&
    obj.result.trim().length > 0
  ) {
    try {
      return extractJson(obj.result);
    } catch {
      return obj;
    }
  }
  if (
    obj &&
    typeof obj === "object" &&
    !obj.agent &&
    typeof obj.response === "string" &&
    obj.response.trim().length > 0
  ) {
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

export function validateTicket(raw, index = 0) {
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: `ticket[${index}] is not an object` };
  }
  const severity = String(raw.severity ?? "").toLowerCase();
  if (!ALLOWED_SEVERITIES.has(severity)) {
    return { ok: false, reason: `invalid severity "${raw.severity}"` };
  }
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

/**
 * Validates ticket schema AND grounds every cited file/line against disk.
 * Drops hallucinated paths, path traversal attempts, out-of-range lines (clamped only if close),
 * and duplicates.
 */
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

    // Allow synthetic browser/runtime targets like "(runtime)" or URL paths starting with "/"
    const isRuntimeTarget = ticket.file === "(runtime)" || ticket.file.startsWith("http");
    if (!isRuntimeTarget) {
      const safe = isSafeRelativePath(projectDir, ticket.file);
      if (!safe) {
        dropped.push({ id: ticket.id, reason: `unsafe or invalid path "${ticket.file}"` });
        continue;
      }
      if (!fs.existsSync(safe.abs) || !fs.statSync(safe.abs).isFile()) {
        dropped.push({ id: ticket.id, reason: `hallucinated file "${ticket.file}" does not exist` });
        continue;
      }
      ticket.file = safe.rel;
      const lineCount = fs.readFileSync(safe.abs, "utf8").split(/\r?\n/).length;
      if (ticket.line > lineCount) {
        dropped.push({
          id: ticket.id,
          reason: `line ${ticket.line} exceeds file length (${lineCount}) in "${ticket.file}"`,
        });
        continue;
      }
    }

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

export function validateHunterOutput(raw, projectDir) {
  const data = extractJson(raw);
  if (!data || typeof data !== "object") {
    throw new Error("Hunter output is not an object.");
  }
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
  if (!data || typeof data !== "object") {
    throw new Error("Lead filter output is not an object.");
  }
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
  if (!data || typeof data !== "object") {
    throw new Error("Fixer output is not an object.");
  }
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
  if (!data || typeof data !== "object") {
    throw new Error("Lead verify output is not an object.");
  }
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
