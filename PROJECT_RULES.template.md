# Project Rules Template

Copy this file into any client/project root as `PROJECT_RULES.md`.
Only override what is unique to **this** project — universal engineering rules live in `core/` and `stacks/`, and anti-AI-slop rules live in `stacks/design-anti-slop.md`.

## Project Summary
- **Client / App Name:** Example App
- **Type:** Landing page | Web app | Full-stack MERN | Dashboard | E-commerce
- **Primary Goal:** Briefly describe what must work and look professional before delivery.

## Target Pages & Critical Flows
- `/` — Landing page, hero CTA, mobile navigation
- `/contact` — Contact form validation & submission feedback
- `/login` — Auth error states & redirect behavior

## Stack & Conventions
- **State / Data Fetching:** e.g., TanStack Query v5 | Zustand | Pinia | Context | Vanilla fetch
- **Shared Helpers to Reuse:** e.g., `src/lib/api.ts`, `src/lib/format.ts`, `src/components/ui/`
- **Styling:** e.g., Tailwind v4 | CSS Modules | Plain CSS

## Boundaries & Design Locks (Strict)
```json
{
  "doNotTouch": [
    "src/legacy/**",
    "public/brand/**",
    "package-lock.json"
  ],
  "maxDiffLines": 300,
  "maxFilesChanged": 8,
  "allowNewDependencies": false,
  "brandLock": [],
  "designExceptions": [],
  "targetRoutes": ["/"],
  "preferredStyle": "",
  "maxTokens": 150000
}
```

## Notes for Team A (QA) & Team B (Design)
- Do NOT redesign locked brand colors/fonts listed in `brandLock` or `DESIGN.md`.
- List any intentional exceptions below so Agent A3 / Agent B3 filter them out.
