# Stack Pack: React & MERN (React + Node/Express + MongoDB)

Loaded automatically when `react` (or Express/Mongoose alongside React) is detected.

## REACT-01 — `useEffect` Data Fetching Without Abort / Error / Dedup
- **DON'T:** Fetch server state inside `useEffect` with bare `fetch().then(r => r.json()).then(setState)`.
- **WHY:** Double-fetches in Strict Mode, leaks updates after unmount, races on fast navigation, and silently breaks on 4xx/5xx responses.
- **DO:** Prefer TanStack Query / RTK Query if already installed. Otherwise use `AbortController`, check `res.ok`, track `loading`/`error`/`empty` states, and clean up on unmount.
- **SKIP WHEN:** Already wrapped in `useQuery` / `useSWR` / RTK Query or a repo-level data hook with cleanup and error handling.

## REACT-02 — Unhandled Promises in Event Handlers
- **DON'T:** Write `onClick={() => { setLoading(true); doAsync(); setLoading(false); }}` without `await` + `try/catch/finally`.
- **WHY:** Loading state turns off instantly, double-clicks fire duplicate requests, and rejections vanish silently.
- **DO:** Use an `async` handler with `try { await ... } catch (err) { ... } finally { setLoading(false); }`.
- **SKIP WHEN:** Handler delegates to a mutation hook (`mutate`) that manages `isPending` and `onError`.

## REACT-03 — Optimistic UI Without Rollback
- **DON'T:** Mutate local state immediately (`setItems([...items, newItem])`) and fire a `POST/PATCH/DELETE` with no rollback on error.
- **WHY:** Server errors leave fake data on screen that vanishes on reload.
- **DO:** Snapshot previous state/cache and restore it on failure (plus show user feedback).
- **SKIP WHEN:** Non-optimistic UI that updates only after `await` succeeds.

## REACT-04 — Hook Rules & Disabled `exhaustive-deps`
- **DON'T:** Put hooks inside conditionals or silence `react-hooks/rules-of-hooks` / `react-hooks/exhaustive-deps`.
- **WHY:** Conditional hooks crash React's fiber reconciler; missing deps create stale-closure bugs.
- **DO:** Move conditions *inside* the hook body, use functional state updates (`setCount(prev => prev + 1)`), or list honest deps.
- **SKIP WHEN:** Never skip `rules-of-hooks` disables. For `exhaustive-deps`, skip only with a documented ref/effect rationale verified safe.

## REACT-05 — Broken `React.memo` & Unstable List Keys
- **DON'T:** Pass fresh inline arrows/objects to `React.memo` children, or use array `index` as `key` on mutable/reorderable lists.
- **WHY:** Defeats memoization on every parent render; index keys corrupt input/animation state on insert/delete.
- **DO:** Use stable IDs as `key`, hoist constants, and wrap callbacks with `useCallback` only when passed to genuinely memoized children.
- **SKIP WHEN:** Static, never-reordered lists or unmemoized lightweight children.

## MERN-01 — Express/MongoDB API Contract & Security Basics
- **DON'T:** Leave `cors()` wide open with `credentials: true`, expose raw Mongoose error stacks to clients, skip auth checks on mutating routes, trust `req.body` unvalidated, or swallow async Express errors without `try/catch` / error middleware.
- **WHY:** Enables CSRF/CORS leaks, schema disclosure, unauthorized writes, and hung requests.
- **DO:** Restrict CORS origins via env config, validate inputs (e.g., Zod/Joi), return clean HTTP statuses (`400`/`401`/`403`/`404`/`500`) with consistent JSON shapes `{ error: string }`, and enforce auth middleware on protected routes.
- **SKIP WHEN:** Local-only demo mock server explicitly marked non-production in `PROJECT_RULES.md`.
