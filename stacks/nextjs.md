# Stack Pack: Next.js (App Router & Pages Router)

Loaded automatically when `next` is detected.

## NEXT-01 — Overusing `"use client"` & Leaking Server Code
- **DON'T:** Slap `"use client"` at the top of whole page/layout trees, or import DB clients / server-only secrets into client components.
- **WHY:** Bloats JS bundle, disables streaming/SSR benefits, and leaks secrets to the browser.
- **DO:** Keep pages/layouts as Server Components; push `"use client"` down to small interactive leaf components.
- **SKIP WHEN:** Small client-only interactive tool routes where the whole view truly depends on browser state.

## NEXT-02 — Hydration Mismatches
- **DON'T:** Render `Date.now()`, `new Date().toLocaleString()`, `Math.random()`, or `window`/`localStorage` reads directly during initial render in SSR/Client components.
- **WHY:** Server HTML differs from first client render, triggering React hydration errors and UI flicker.
- **DO:** Read browser-only values inside `useEffect` (with a mounted guard or skeleton) or compute deterministically on the server.
- **SKIP WHEN:** Explicit `suppressHydrationWarning` on a localized timestamp element with documented reason.

## NEXT-03 — Unvalidated Server Actions & Missing Auth Checks
- **DON'T:** Assume a Server Action or Route Handler is protected just because the button is hidden on the page.
- **WHY:** Server Actions are public HTTP endpoints — anyone can call them directly.
- **DO:** Check authentication/authorization and validate input shape inside every Server Action and Route Handler before touching the DB.
- **SKIP WHEN:** Public intentionally unauthenticated actions (e.g., newsletter signup with rate limiting and input validation).

## NEXT-04 — Unhandled `error.tsx`, `loading.tsx`, `not-found.tsx` & Metadata
- **DON'T:** Leave dynamic routes without `notFound()` handling, error boundaries, or dynamic `generateMetadata` / page titles.
- **WHY:** Bad IDs crash with generic 500s; links share poorly with missing titles/OG tags.
- **DO:** Handle missing records cleanly (`notFound()`), include error/loading UX for async routes, and define metadata per route.
- **SKIP WHEN:** Internal admin routes explicitly opted out of SEO in `PROJECT_RULES.md`.

## NEXT-05 — Raw `<img>` / `<a>` & Caching Pitfalls
- **DON'T:** Use `<a href="/internal">` for internal navigation, forget explicit `width`/`height` or `sizes` on images (layout shift), or miss `revalidatePath`/`revalidateTag` after mutations.
- **WHY:** Full-page reloads, CLS layout jump, and stale cached lists after user edits.
- **DO:** Use `next/link` for internal routes, `next/image` with proper dimensions (unless static export disables optimization), and revalidate affected data after mutations.
- **SKIP WHEN:** `output: 'export'` static sites without an image loader or external URLs.
