# Frontend QA Kit

A portable, **multi-CLI, multi-stack 3-agent QA & production hardening team** for real web development and freelance client delivery — not just GitHub PRs.

Works with **MERN / React**, **Next.js**, **Tailwind CSS**, **Vue 3**, and **plain HTML/CSS/JS** across **Claude Code**, **OpenAI Codex CLI**, **Gemini CLI**, **Antigravity CLI**, direct OpenAI-compatible APIs, custom CLIs, or zero-CLI prompt mode.

---

## How the 3-Agent Team Works

```text
Your Project + Optional Local URL (e.g. http://localhost:3000)
        │
        ▼
[Layer 0: Deterministic Gate]  scripts/audit.mjs
  • Auto-detects stack(s) and loads ONLY matching playbooks
  • Runs package scripts (typecheck, lint, test, build) if present
  • Built-in static checks (XSS, secrets, suppressions, unchecked fetch, a11y, Tailwind, Vue, HTML)
  • Optional Playwright multi-viewport audit (Desktop/Tablet/Mobile, console, HTTP >=400, overflow, broken imgs)
        │
        ▼
[Agent 1: Bug Hunter]  (READ-ONLY, fresh context)
  → Strict JSON tickets grounded against real files & line numbers
        │
        ▼
[Agent 3: Review Lead — Filter]  (READ-ONLY, fresh context)
  → Drops false positives, duplicates, and out-of-scope nitpicks
        │
        ▼
[Agent 2: Production Fixer]  (SINGLE WRITER on isolated qa/auto-fix-* branch)
  → Minimal root-cause fixes (diff budget + doNotTouch + anti-suppression guard)
  → Re-runs Layer 0 (auto-rollback if score regresses!)
        │
        ▼
[Agent 3: Review Lead — Verify]  (READ-ONLY, fresh context)
  → PASS / RETRY (with failure memory, max 2 loops) / NEEDS_HUMAN
  → Writes client-ready QA_REPORT.md + full trace in .qa-runs/<timestamp>/
```

---

## Quick Start

### 1. Run Layer 0 deterministic audit only (free, no LLM required)
```bash
node scripts/audit.mjs --dir /path/to/your-project --url http://localhost:3000
```

### 2. Run the full 3-agent team with ANY CLI tool
```bash
# Claude Code CLI
node bin/qa-team.mjs --dir /path/to/project --url http://localhost:3000 --cli claude

# OpenAI Codex CLI
node bin/qa-team.mjs --dir /path/to/project --cli codex

# Gemini CLI
node bin/qa-team.mjs --dir /path/to/project --cli gemini

# Antigravity CLI
node bin/qa-team.mjs --dir /path/to/project --cli agy

# Mix CLIs so one model reviews another!
node bin/qa-team.mjs --dir /path/to/project --hunter codex --fixer claude --lead agy

# Zero-CLI mode (generates ready-to-paste runner-prompt.md for Cursor/Copilot/etc.)
node bin/qa-team.mjs --dir /path/to/project --cli prompt

# Custom CLI template
node bin/qa-team.mjs --dir /path/to/project --cli custom --cmd "mycli --prompt-file {{promptFile}}"

# Direct OpenAI-compatible HTTP API (set QA_API_BASE_URL, QA_API_KEY, QA_API_MODEL)
node bin/qa-team.mjs --dir /path/to/project --cli api
```

### 3. Add per-client overrides (optional, 1 minute)
Copy `PROJECT_RULES.template.md` into your client project root as `PROJECT_RULES.md`.

### 4. Run tests & eval bench
```bash
npm test
npm run eval
```

---

## Engineering Guardrails Built In

1. **Evals (`evals/` + `scripts/run-evals.mjs`)** — Buggy and clean fixtures across all 5 stacks measuring recall, false positives, and stack detection accuracy.
2. **Schema validation & grounding (`schemas/contracts.mjs`)** — Extracts JSON even from chatty CLI envelopes/markdown fences, validates required fields, blocks path traversal, drops hallucinated files/lines, deduplicates, and retries malformed output once.
3. **Git safety, scope guard & auto-rollback (`lib/git-safety.mjs`)** — Creates an isolated `qa/auto-fix-*` branch, enforces `doNotTouch` globs, `maxDiffLines`, `maxFilesChanged`, blocks deleted tests & newly added `eslint-disable`/`@ts-ignore` suppressions, and rolls back automatically if an attempt worsens the audit score.
4. **Secret protection (`lib/secret-guard.mjs`)** — Excludes `.env`/key files and redacts API keys/tokens/Mongo URIs before anything enters prompts or logs.
5. **Context engineering & failure memory (`lib/context-builder.mjs`)** — Loads only matching stack playbooks + trimmed audit logs + grounded line-numbered snippets + Attempt 1 failure memory on retries.
6. **Hard stops & full observability (`lib/tracer.mjs`)** — Loop cap, step timeouts, no-progress diff-hash stop, trace logs in `.qa-runs/<timestamp>/`, and a client-ready `QA_REPORT.md`.

---

## How to "Train" (Improve) This Team Over Time

You do **not** need GPU fine-tuning. Whenever you hit a real bug the team missed:
1. Add a 4-line rule (`DON'T / WHY / DO / SKIP WHEN`) to `core/playbook.md` or `stacks/<stack>.md`.
2. If code can detect it deterministically, add a rule to `STATIC_RULES` in `scripts/audit.mjs`.
3. Add a buggy (+ clean) fixture in `evals/fixtures/` and update `evals/manifest.json`.
4. Run `npm run eval && npm test` to verify recall went up and false positives stayed at `0`.

## License
MIT
