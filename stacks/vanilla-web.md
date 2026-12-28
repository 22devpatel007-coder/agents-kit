# Stack Pack: Plain HTML / CSS / JavaScript

Loaded automatically when no major JS frontend framework is detected (or static HTML/CSS/JS pages exist).

## VANILLA-01 — Unsafe `innerHTML` / DOM Injection
- **DON'T:** Inject user or API strings into `element.innerHTML = \`<div>${data}</div>\`` or use `document.write()`.
- **WHY:** Instant XSS vulnerability and breaks event listeners attached to replaced nodes.
- **DO:** Use `textContent` / `createElement` + `appendChild` (or sanitize strictly with DOMPurify if rich HTML is required).
- **SKIP WHEN:** Static hardcoded SVG/markup containing zero dynamic variables.

## VANILLA-02 — Unchecked DOM Queries & Script Loading
- **DON'T:** Call `document.querySelector('.modal').addEventListener(...)` without null checks, or load blocking `<script>` tags in `<head>` without `defer`.
- **WHY:** Throws `Cannot read properties of null` on pages lacking that element, and slows initial paint.
- **DO:** Guard optional DOM elements (`if (!el) return;`), and put `defer` (or `type="module"`) on scripts.
- **SKIP WHEN:** Tiny inline anti-FOUC theme scripts intentionally running before paint.

## VANILLA-03 — Semantic HTML & Form Behavior
- **DON'T:** Build nav/buttons out of `<div>` tags, forget `event.preventDefault()` on AJAX forms, omit `<label for="...">`, or skip `novalidate`/validation feedback alignment.
- **WHY:** Breaks keyboard Enter submission, screen readers, and causes accidental page reloads.
- **DO:** Use `<header>`, `<nav>`, `<main>`, `<section>`, `<footer>`, `<button type="button|submit">`, proper `<label for>`, and clear status messaging (`aria-live="polite"`).
- **SKIP WHEN:** Never skip basic semantic controls for interactive buttons/links.

## VANILLA-04 — CSS Layout, Viewport & Assets
- **DON'T:** Forget `<meta name="viewport" content="width=device-width, initial-scale=1.0">`, use `100vh` without considering mobile browser bars (`100dvh`), forget `box-sizing: border-box`, or leave unoptimized broken relative asset paths.
- **WHY:** Mobile zoom/overflow bugs, clipped hero buttons, and broken images on deployment subpaths.
- **DO:** Include viewport meta, global `box-sizing: border-box`, responsive images (`max-width: 100%; height: auto;`), and verified relative asset paths.
- **SKIP WHEN:** Print-only stylesheets or email HTML templates.
