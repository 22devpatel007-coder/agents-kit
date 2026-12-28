# Stack Pack: Tailwind CSS

Loaded automatically when `tailwindcss` is detected.

## TW-01 — Dynamic Class Name Interpolation (Purged in Production)
- **DON'T:** Build Tailwind classes dynamically like ``className={`bg-${color}-500 text-${size}`}``.
- **WHY:** Works sometimes in dev or fails completely in production builds because Tailwind's content scanner only keeps complete static class strings.
- **DO:** Map dynamic values via an explicit lookup object of full class strings (e.g., `{ red: "bg-red-500", blue: "bg-blue-500" }`).
- **SKIP WHEN:** Using inline `style` for genuinely arbitrary runtime colors/numbers.

## TW-02 — Conflicting Utility Classes & Override Bugs
- **DON'T:** Concatenate overriding Tailwind classes naively (e.g., `px-4 py-2 ${className}` where caller passes `px-8`) without a merge helper.
- **WHY:** CSS stylesheet order — not class string order — decides the winner, so overrides randomly fail.
- **DO:** Use the repo's `cn()` / `tailwind-merge` helper if available for reusable UI components.
- **SKIP WHEN:** Static non-overridable elements or Tailwind not using reusable className-merging components.

## TW-03 — Missing Mobile-First Breakpoints & Flex/Grid Overflow
- **DON'T:** Use rigid `w-[900px]` or `grid-cols-3` with no mobile fallback (`grid-cols-1 sm:grid-cols-2 lg:grid-cols-3`), or omit `min-w-0` on flex children holding long text/tables.
- **WHY:** Blows out mobile viewports (`390px`) with horizontal scrollbars.
- **DO:** Design mobile-first, add `min-w-0` on flex/grid children that truncate/wrap, and wrap wide tables in `overflow-x-auto`.
- **SKIP WHEN:** Intentionally fixed compact icons/badges.

## TW-04 — Contrast, Dark Mode & Missing Focus States
- **DON'T:** Use `outline-none` without a `focus-visible:ring-*` replacement, or hardcode `bg-white text-gray-400` in dark-mode-enabled apps.
- **WHY:** Removes keyboard accessibility and causes unreadable text in dark mode.
- **DO:** Always pair `focus:outline-none` with `focus-visible:ring-2`, and pair surface/text utilities with `dark:` tokens (or semantic CSS variables) when dark mode is enabled.
- **SKIP WHEN:** Project is explicitly light-mode only.
