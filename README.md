# Frontend QA & Anti-AI-Slop Kit v2

A portable, **zero-dependency** (`Node.js >= 20`) parallel multi-agent QA & visual design hardening kit for real web development and freelance client delivery.

Runs **two specialized 3-agent teams in parallel** (**Team A: Engineering QA** + **Team B: Anti-AI-Slop & Visual Hierarchy**), backed by a **dormant Super Agent** escalation arbiter, **exact multi-CLI token ranking**, and **ACE + Reflexion cumulative self-learning** — across **React/MERN**, **Next.js**, **Vue 3**, **Tailwind CSS**, and **plain HTML/CSS/JS**.

---

## Architecture

```text
Shared Layer 0 (0 LLM tokens — runs ONCE)
  • Stack detection + package scripts (typecheck/lint/test/build) + optional tsc/axe-core
  • Multi-line static checks (XSS, secrets, Next.js hydration/"use client", Vue, Tailwind, a11y)
  • 0-token Design Layer 0 (WCAG 2.2 luminance math, AI-slop tells, copy/logo/hierarchy/motion)
  • Optional Playwright pass (320px reflow, 24×24px targets, LCP/CLS, console, HTTP >=400)
  • Immutable ACE memory snapshot loaded at run start (isolated across teams & layers)
                │
                ├───────────────────────────── Promise.all() ─────────────────────────────┐
                ▼                                                                         ▼
  [Team A: Engineering QA — 3 agents]                      [Team B: Anti-AI-Slop & Design — 3 agents]
  • A1 Bug Hunter (READ-ONLY)                              • B1 Slop & Hierarchy Auditor (READ-ONLY)
  • A3 Review Lead — filter & verify (READ-ONLY)           • B3 Design Director — filter & verify (READ-ONLY)
  • A2 Production Fixer (isolated git worktree/branch)     • B2 Design Fixer & Token Architect
                                                             (default: proposal-only before→after + :root tokens;
                                                              --design-fix: edits its own isolated git worktree)
                │                                                                         │
                └───────────────────────► [Super Agent — Dormant] ◄───────────────────────┘
                                          • 0 tokens unless a team gets stuck
                                          • Max 1 call per stuck team (<1,500-char digest)
                                          • If BOTH teams stuck → HARD STOP & ask owner
                │
                ▼
  [Token Rank Scoreboard + OWNER_DECISION.html + ACE Memory Curator]
  • Fewest tokens = Rank #1 (empty/errored/stuck runs disqualified)
  • Side-by-side efficiency metrics (verified findings / 1k tokens, cache hit %, exact vs estimated)
  • Final winner is ALWAYS decided by the owner
  • Writes QA_REPORT.md, DESIGN_REPORT.md, OWNER_DECISION.md, OWNER_DECISION.html
```

---

## Quick Start

### 1. Run 0-token audits only (free, no LLM required)
```bash
npm run audit -- --dir /path/to/project --url http://localhost:3000
npm run design-audit -- --dir /path/to/project --url http://localhost:3000
```

### 2. Run parallel Team A + Team B with any CLI
```bash
# Default delivery mode: Team A fixes in isolated worktree + Team B outputs design tokens & proposals
node bin/qa-team.mjs --dir /path/to/project --url http://localhost:3000 --cli claude --preset delivery

# Full mode: Team A and Team B each edit their own separate git worktree
node bin/qa-team.mjs --dir /path/to/project --cli codex --preset full

# Mix models for max efficiency (cheap fast auditor, strong writer/super agent)
node bin/qa-team.mjs --dir /path/to/project --cli agy --auditor-model flash --writer-model pro --max-tokens 120000

# Team A only (classic mode)
node bin/qa-team.mjs --dir /path/to/project --cli gemini --team-a-only

# Zero-CLI full handoff prompt pack
node bin/qa-team.mjs --dir /path/to/project --cli prompt
```

### 3. Global install (`npm link`) + 3-Tier Self-Learning (ACE Playbook Deltas)
Run `npm link` once inside `agents-kit` to use `frontend-qa` from **any** project folder:
- **Seed baseline** (`agents-kit/memory/seed-playbook.json`): **36 verified, real-world lessons** (18 Team A + 18 Team B) from official React/Next/Vue/OWASP/MDN/web.dev/WCAG 2.2 docs, StackOverflow, Reddit, Indie Hackers, X/Design Engineering, Impeccable, and HCI/UX laws.
- **Personal brain** (`~/.frontend-qa/`, override via `QA_MEMORY_DIR` or `--memory-dir`): survives `git pull`/reinstalls and never leaks into your public repo.
- **Project brain** (`<project>/.qa-memory/project-lessons.json`): isolated per client.
- **Reuse-first dedup:** Exact + semantic Jaccard similarity reuses and reinforces existing lessons (including seed rules) instead of creating duplicate bloat.

```bash
npm link
frontend-qa audit --dir . --url http://localhost:3000
frontend-qa design-audit --dir . --url http://localhost:3000
frontend-qa learn stats
frontend-qa learn list --status candidate
frontend-qa learn approve MEM-XXXXXXXX
frontend-qa learn reject MEM-XXXXXXXX
frontend-qa learn pref "Use crisp 1px borders and solid dark headings; avoid purple gradients"
frontend-qa learn rank --run <run-id> --winner B --a-tokens 2930 --b-tokens 1390 --note "cleaner hierarchy"
frontend-qa learn promote MEM-XXXXXXXX   # eval-gated: reverts automatically if eval/test fails
frontend-qa learn sync                   # syncs ~/.frontend-qa/*.json if initialized as a PRIVATE git repo
frontend-qa learn prune --days 60
```

### 4. Per-client overrides
Copy `PROJECT_RULES.template.md` as `PROJECT_RULES.md` to configure `doNotTouch`, `maxDiffLines`, `brandLock`, `designExceptions`, `targetRoutes`, and `maxTokens`. Optionally add `DESIGN.md` for declared tokens.

### 5. Run tests & eval bench
```bash
npm test
npm run eval
```

---

## Verified Standards Built In
- **Multi-CLI flags & exact token parsing:** `claude` (`--bare`, `--json-schema`, cache-inclusive tokens, `#36811` guard), `codex` (`--sandbox`, `--output-schema`, JSONL `turn.completed`), `agy` (`--mode plan`, `--effort`, `--print-timeout`, soft-denial check), `gemini` (`--approval-mode`, `.stats` breakdown), `api` (read/proposal only), `custom`, and `prompt`.
- **Design & Accessibility:** Impeccable AI-slop tells, **W3C WCAG 2.2 AA** (`4.5:1` / `3:1` luminance math, `320px` reflow, `24×24px` targets), Bringhurst typography (`45–75ch`, modular scale), 8pt grid, and Google **Core Web Vitals** (`LCP ≤ 2.5s`, `INP ≤ 200ms`, `CLS ≤ 0.1`).
- **Safety:** Parallel `git worktree` isolation, manifest-based rollback protecting pre-existing untracked files under `--allow-dirty`, `doNotTouch` / anti-suppression scope guard, and secret redaction across prompts, traces, and memory.

## License
MIT
