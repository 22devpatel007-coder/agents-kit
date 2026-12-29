/**
 * Reusable JSON Schema definitions passed to CLI `--json-schema` / `--output-schema`
 * flags so models emit valid strict JSON on the first try (fewer retries = fewer tokens).
 */

const TICKET_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "severity", "file", "line", "title", "evidence"],
  properties: {
    id: { type: "string" },
    severity: { type: "string", enum: ["blocker", "major", "polish"] },
    category: { type: "string" },
    ruleId: { type: "string" },
    file: { type: "string" },
    line: { type: "integer", minimum: 1 },
    title: { type: "string" },
    evidence: { type: "string" },
    whyItBreaks: { type: "string" },
    proposedFix: { type: "string" },
  },
};

const DESIGN_ISSUE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "severity", "area", "ruleId", "file", "line", "title", "evidence"],
  properties: {
    id: { type: "string" },
    severity: { type: "string", enum: ["blocker", "major", "polish"] },
    area: {
      type: "string",
      enum: ["navbar", "hero", "body", "cards", "logo", "color", "typography", "spacing", "motion", "copy", "imagery", "a11y", "performance"],
    },
    ruleId: { type: "string" },
    file: { type: "string" },
    line: { type: "integer", minimum: 1 },
    title: { type: "string" },
    evidence: { type: "string" },
    whySlop: { type: "string" },
    beforeAfterFix: { type: "string" },
  },
};

const DROPPED_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "reason"],
  properties: {
    id: { type: "string" },
    reason: { type: "string" },
  },
};

export const ROLE_JSON_SCHEMAS = {
  hunter: {
    type: "object",
    additionalProperties: false,
    required: ["agent", "summary", "tickets"],
    properties: {
      agent: { type: "string", const: "hunter" },
      summary: { type: "string" },
      tickets: { type: "array", maxItems: 15, items: TICKET_SCHEMA },
    },
  },
  "lead-filter": {
    type: "object",
    additionalProperties: false,
    required: ["agent", "summary", "approvedTickets", "droppedTickets"],
    properties: {
      agent: { type: "string", const: "lead-filter" },
      summary: { type: "string" },
      approvedTickets: { type: "array", items: TICKET_SCHEMA },
      droppedTickets: { type: "array", items: DROPPED_SCHEMA },
    },
  },
  fixer: {
    type: "object",
    additionalProperties: false,
    required: ["agent", "summary", "fixedTicketIds", "skippedTickets"],
    properties: {
      agent: { type: "string", const: "fixer" },
      summary: { type: "string" },
      fixedTicketIds: { type: "array", items: { type: "string" } },
      skippedTickets: { type: "array", items: DROPPED_SCHEMA },
      notes: { type: "string" },
    },
  },
  "lead-verify": {
    type: "object",
    additionalProperties: false,
    required: ["agent", "status", "summary", "verifiedTicketIds", "remainingTickets"],
    properties: {
      agent: { type: "string", const: "lead-verify" },
      status: { type: "string", enum: ["PASS", "RETRY", "NEEDS_HUMAN"] },
      summary: { type: "string" },
      verifiedTicketIds: { type: "array", items: { type: "string" } },
      remainingTickets: { type: "array", items: TICKET_SCHEMA },
      failureMemory: { type: "string" },
    },
  },
  "b1-slop-auditor": {
    type: "object",
    additionalProperties: false,
    required: ["agent", "summary", "slopScore", "findings"],
    properties: {
      agent: { type: "string", const: "b1-slop-auditor" },
      summary: { type: "string" },
      slopScore: { type: "integer", minimum: 0, maximum: 100 },
      findings: { type: "array", maxItems: 15, items: DESIGN_ISSUE_SCHEMA },
    },
  },
  "b2-design-fixer": {
    type: "object",
    additionalProperties: false,
    required: ["agent", "summary", "mode", "proposals", "designTokens"],
    properties: {
      agent: { type: "string", const: "b2-design-fixer" },
      summary: { type: "string" },
      mode: { type: "string", enum: ["proposal", "applied"] },
      proposals: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["findingId", "file", "before", "after", "rationale"],
          properties: {
            findingId: { type: "string" },
            file: { type: "string" },
            before: { type: "string" },
            after: { type: "string" },
            rationale: { type: "string" },
          },
        },
      },
      designTokens: {
        type: "object",
        additionalProperties: false,
        properties: {
          cssRoot: { type: "string" },
          fontPairing: { type: "string" },
          paletteSummary: { type: "string" },
        },
      },
      appliedFindingIds: { type: "array", items: { type: "string" } },
      notes: { type: "string" },
    },
  },
  "b3-design-director": {
    type: "object",
    additionalProperties: false,
    required: ["agent", "mode", "status", "summary"],
    properties: {
      agent: { type: "string", const: "b3-design-director" },
      mode: { type: "string", enum: ["filter", "verify"] },
      status: { type: "string", enum: ["PASS", "RETRY", "NEEDS_HUMAN"] },
      summary: { type: "string" },
      approvedFindings: { type: "array", items: DESIGN_ISSUE_SCHEMA },
      droppedFindings: { type: "array", items: DROPPED_SCHEMA },
      remainingFindings: { type: "array", items: DESIGN_ISSUE_SCHEMA },
      actionPlan: { type: "array", items: { type: "string" } },
      tasteLessons: { type: "array", items: { type: "string" } },
    },
  },
  "super-agent": {
    type: "object",
    additionalProperties: false,
    required: ["agent", "decision", "diagnosis", "instruction", "confidence"],
    properties: {
      agent: { type: "string", const: "super-agent" },
      decision: { type: "string", enum: ["UNBLOCK", "ESCALATE_OWNER"] },
      diagnosis: { type: "string" },
      instruction: { type: "string" },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      ownerOptions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["id", "label", "impact"],
          properties: {
            id: { type: "string" },
            label: { type: "string" },
            impact: { type: "string" },
          },
        },
      },
    },
  },
};

export function getJsonSchemaForRole(role) {
  if (role === "b3-filter" || role === "b3-verify") return ROLE_JSON_SCHEMAS["b3-design-director"];
  return ROLE_JSON_SCHEMAS[role] ?? null;
}
