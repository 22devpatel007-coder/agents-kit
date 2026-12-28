# Core Frontend Playbook (All Web Projects)

Every rule follows **DON'T / WHY / DO / SKIP WHEN** so agents know exactly what to flag and what to ignore.

---

## CORE-01 — Unhandled Async & Missing UI States
- **DON'T:** Trigger `fetch()` or async actions without loading, error, and empty states (or swallow errors silently).
- **WHY:** Users see blank screens, stuck spinners, or broken buttons on slow/failing networks.
- **DO:** Disable submit buttons while pending, show clear loading/error/empty UI, handle non-2xx responses (`if (!res.ok)`), and reset loading in `finally`.
- **SKIP WHEN:** A shared wrapper/hook in the repo already handles loading, error, and toast/boundary states.

## CORE-02 — Missing Error Narrowing & Request Cancellation
- **DON'T:** Chain `.then(r => r.json())` directly without checking `res.ok`, or skip `AbortController` on rapid route/filter changes.
- **WHY:** HTTP 500 HTML pages crash `.json()`, and slow responses overwrite newer state (race conditions).
- **DO:** Check `res.ok`, catch/narrow network vs HTTP vs parse errors, and abort stale requests on unmount or query change.
- **SKIP WHEN:** One-shot fire-and-forget telemetry beacons or already managed by TanStack Query / RTK Query.

## CORE-03 — Responsive Overflow & Broken Mobile Layouts
- **DON'T:** Use fixed pixel widths (`width: 900px`), non-wrapping long strings/tables, or clipped modals that break at `390px`–`768px`.
- **WHY:** Horizontal scrolling and cut-off buttons are the #1 client-visible bug on freelance projects.
- **DO:** Use fluid layouts (`max-width`, `min-w-0` on flex/grid children, `overflow-x-auto` on tables, responsive media `max-width: 100%`).
- **SKIP WHEN:** Intentionally scrollable carousels or code blocks with local `overflow-x: auto`.

## CORE-04 — Accessibility Fundamentals (a11y)
- **DON'T:** Use `<div onClick>` instead of `<button>`, omit `alt` on meaningful images, omit form `<label>`/`aria-label`, break keyboard focus, or ship low-contrast text.
- **WHY:** Unusable with keyboards/screen readers and fails basic production/client audits.
- **DO:** Use semantic HTML (`<button>`, `<a>`, `<main>`, `<nav>`), explicit `type="button"` on non-submit buttons, `<label htmlFor>`, visible focus rings, and `alt=""` only for decorative images.
- **SKIP WHEN:** Already verified clean by `axe-core` and keyboard-accessible custom widgets following ARIA patterns.

## CORE-05 — Security & Safe Output
- **DON'T:** Hardcode API keys/secrets in frontend code, inject untrusted HTML (`innerHTML`, `dangerouslySetInnerHTML`, `v-html`), or use `target="_blank"` without `rel="noopener noreferrer"`.
- **WHY:** Exposes credentials, enables XSS attacks, and leaks window opener references.
- **DO:** Use server proxies / env vars properly (never commit secrets), escape or sanitize untrusted HTML with DOMPurify, and add `rel="noopener noreferrer"`.
- **SKIP WHEN:** Static, trusted, hardcoded markup with zero user/API input and explicit repo approval.

## CORE-06 — Forms & Input Validation
- **DON'T:** Trust empty/malformed form inputs, double-submit on rapid clicks, or show generic/missing validation messages.
- **WHY:** Produces bad data, duplicate orders/emails, and confused users.
- **DO:** Validate client-side (accessible inline messages) *and* handle server validation errors gracefully; guard submission state against double clicks.
- **SKIP WHEN:** Purely cosmetic search filters with debounced read-only queries.

## CORE-07 — SEO, Metadata & Broken Assets
- **DON'T:** Ship pages with missing `<title>`, missing meta description, missing viewport meta, broken local image/route links, or placeholder `Lorem ipsum` / `console.log` spam.
- **WHY:** Looks unfinished to clients and hurts search/social sharing immediately.
- **DO:** Set accurate `<title>`, meta description, viewport, favicon, working links, and clean console output.
- **SKIP WHEN:** Authenticated internal dashboards where SEO meta is intentionally omitted.

## CORE-08 — Duplicate Helpers & Dead Code
- **DON'T:** Copy-paste new `formatDate`, `cn`, validator, or fetch helpers when the repo already has one.
- **WHY:** Behavior drifts across pages and bug fixes miss duplicate copies.
- **DO:** Search the codebase first and reuse existing utilities/components.
- **SKIP WHEN:** Intentionally self-contained demo fixtures or single-file static prototypes.

## CORE-09 — Lint/Type Suppression Smells
- **DON'T:** Hide real bugs with `// eslint-disable`, `@ts-ignore`, `@ts-nocheck`, or `any` props.
- **WHY:** Turns compile-time warnings into production crashes.
- **DO:** Fix the underlying type, dependency, or invariant properly.
- **SKIP WHEN:** Third-party library typing bug documented with a specific comment explaining why no typed fix exists.
