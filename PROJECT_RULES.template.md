# Project Rules Template

Copy this file into any client/project root as `PROJECT_RULES.md`.
Only override what is unique to **this** project — universal frontend quality rules live in `frontend-qa-kit/core/` and `frontend-qa-kit/stacks/`.

## Project Summary
- **Client / App Name:** Example App
- **Type:** Landing page | Web app | Full-stack MERN | Dashboard | E-commerce
- **Primary Goal:** Briefly describe what must work before delivery.

## Target Pages & Critical Flows
- `/` — Landing page, hero CTA, mobile navigation
- `/contact` — Contact form validation & submission feedback
- `/login` — Auth error states & redirect behavior

## Stack & Conventions
- **State / Data Fetching:** e.g., TanStack Query v5 | Zustand | Pinia | Context | Vanilla fetch
- **Shared Helpers to Reuse:** e.g., `src/lib/api.ts`, `src/lib/format.ts`, `src/components/ui/`
- **Styling:** e.g., Tailwind v4 | CSS Modules | Plain CSS

## Boundaries (Strict)
```json
{
  "doNotTouch": [
    "src/legacy/**",
    "public/brand/**",
    "package-lock.json"
  ],
  "maxDiffLines": 300,
  "maxFilesChanged": 8,
  "allowNewDependencies": false
}
```

## Notes for the QA Team
- Do NOT redesign visual aesthetics, brand colors, or copy unless fixing a broken layout/contrast bug.
- Skip unit test generation if this is a static marketing page (still verify build, console, links, mobile overflow, and accessibility).
- List any known intentional exceptions below so Agent 3 filters them out.
