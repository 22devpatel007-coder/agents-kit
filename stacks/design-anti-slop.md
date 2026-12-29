# Design Pack: Anti-AI-Slop, Visual Hierarchy & WCAG 2.2

Grounded in **Impeccable's 63+6 AI-slop catalog**, **W3C WCAG 2.2 (Dec 2024)**, **Bringhurst typography**, **8pt grid spacing**, and **Google Core Web Vitals**.

Every rule follows **DON'T / WHY / DO / SKIP WHEN**.

---

## SLOP-COLOR-01 — Default AI Palette (Indigo / Purple-Pink-Cyan Gradients)
- **DON'T:** Default to indigo/violet/purple-to-pink or cyan gradients (`from-indigo-500 to-purple-600`, neon glow on pure `#000`/`#0a0a0a`) or warm cream reflex with zero brand rationale.
- **WHY:** Signals statistical-average AI templates immediately — users trust generic-looking sites less.
- **DO:** Pick **1 crisp primary accent + calm neutral ramp** (`bg`, `surface`, `border`, `text`, `muted`), defined as `:root` CSS variables / theme tokens.
- **SKIP WHEN:** Declared inside `DESIGN.md` or `brandLock` in `PROJECT_RULES.md`.

## SLOP-COLOR-02 — Gradient Text & Ambient Glow Halos
- **DON'T:** Put `bg-clip-text text-transparent` on every headline or stack `blur-3xl` radial glow blobs behind sections.
- **WHY:** Reduces contrast, competes with the actual CTA, and screams "2023 SaaS AI clone."
- **DO:** Use solid, high-contrast display text (`>= 7:1` on primary headings when possible) and subtle surface/border depth.
- **SKIP WHEN:** Single tasteful focal hero accent explicitly approved in `brandLock`.

## SLOP-VISUAL-01 — Side-Tab Borders, Ghost Cards & Glassmorphism Spam
- **DON'T:** Repeat thick colored left borders on rounded cards, hairline borders paired with wide soft shadows ("ghost cards"), extreme `rounded-[36px+]` cards, nested cards-inside-cards, or `backdrop-blur` on every box.
- **WHY:** Clutters visual rhythm, flattens hierarchy, and makes every element shout at the same volume.
- **DO:** Use clean separation (whitespace first, then subtle `1px` border OR gentle elevation — not both heavily). Vary card density to show primary vs secondary info.
- **SKIP WHEN:** Intentional modal/popover overlay using a single frosted surface.

## SLOP-LAYOUT-01 — Navbar, Hero & Card-Grid Slop
- **DON'T:** Ship overcrowded navbars (`> 6` top-level items), centered hero + eyebrow badge + dual equal buttons + fake hero metric strip (`10M+ Users / 99.9% uptime`), or cookie-cutter 3-column icon-in-tinted-square grids.
- **WHY:** Eliminates focal points — visitors can't tell what the product is or what to click first.
- **DO:** Keep navbar concise (logo left, 3–5 links, 1 primary CTA right). Give the hero **1 clear visual anchor**, 1 dominant primary CTA (+ quiet secondary link), and asymmetric/intentional section rhythm following the `8pt` spacing scale (`space above heading > space below`).
- **SKIP WHEN:** Authenticated enterprise app toolbars requiring dense navigation.

## SLOP-TYPE-01 — Font Defaults, Flat Scale & Line-Length Violations
- **DON'T:** Default blindly to `Inter`/`Arial` alone with flat `H1/H2/body` ratios (`< 1.15×`), skip heading levels (`h1 → h3`), drop body copy below `14–16px`, use tiny `9–10px` UI labels, justify body text, or let paragraphs span `> 75` characters.
- **WHY:** Flat hierarchy kills scannability; wide lines (`> 75ch`) cause eye-tracking fatigue (Bringhurst standard: **45–75ch**, ideal `66ch`).
- **DO:** Pair a deliberate display font with a legible body font (or disciplined weight/tracking contrast), use a modular scale (e.g., **1.25 Major Third**), keep body `>= 16px` with `line-height: 1.5–1.65`, constrain prose with `max-w-[65ch]`, and keep logical `h1 → h2 → h3` order.
- **SKIP WHEN:** `DESIGN.md` explicitly mandates a single brand typeface.

## SLOP-LOGO-01 — Emoji Logos, Generic Icons & Placeholder Imagery
- **DON'T:** Use emojis (`🚀`, `✨`, `⚡`, `🔥`) as brand logos or feature icons, crude hand-coded SVG mascots, heavy dark washes covering photos, or broken/missing favicons and `og:image`.
- **WHY:** Instantly reads as unfinished or AI-generated in freelance client delivery.
- **DO:** Use a crisp geometric SVG monogram or clean wordmark with balanced tracking, consistent stroke-width icon set (e.g., Lucide/Heroicons), real aspect-ratio imagery with explicit `width`/`height` (preventing CLS), and proper favicon + OG tags.
- **SKIP WHEN:** Playful consumer/chat app where emoji are intentional content.

## SLOP-MOTION-01 — Gimmick Motion & Broken Scroll Reveals
- **DON'T:** Add pulsing green dots (`"Systems operational"`), decorative blinking cursors, auto-scrolling logo marquees, elastic bounce overshoot, or scroll-reveal wrappers stuck at `opacity: 0`.
- **WHY:** Distracts from content and hides sections when JS fails or loads slowly.
- **DO:** Prefer crisp `150–250ms` ease-out transitions, respect `@media (prefers-reduced-motion: reduce)`, and keep content visible by default.
- **SKIP WHEN:** Genuine live-status telemetry indicator backed by real uptime data.

## SLOP-COPY-01 — Robotic Filler Copy & Fake Trust
- **DON'T:** Ship clichés (`"Elevate"`, `"Unleash"`, `"Supercharge"`, `"Seamless"`, `"Next-gen"`, `"World-class"`, `"Enterprise-grade"`, `"Built for the future"`), forced-contrast slogans (`"Not a feature. A platform."`), em-dash spam, `Lorem ipsum`, or fake testimonials (`"Sarah J., CEO of TechCorp"`).
- **WHY:** Erodes client and visitor credibility immediately.
- **DO:** Write concrete, plain, outcome-driven copy naming what the product actually does, who it's for, and real proof/links.
- **SKIP WHEN:** Explicit client-supplied legal/brand tagline locked in `PROJECT_RULES.md`.

## SLOP-A11Y-01 — WCAG 2.2 AA Baseline & Core Web Vitals
- **DON'T:** Ship text below **4.5:1** contrast (`3:1` for large text `>= 24px` or UI controls/focus rings per SC `1.4.3`/`1.4.11`), touch targets under **24×24 CSS px** (SC `2.5.8`), horizontal scroll at **320px** reflow (SC `1.4.10`), sticky bars obscuring focused elements (SC `2.4.11`), or **LCP > 2.5s / INP > 200ms / CLS > 0.1**.
- **WHY:** W3C standard accessibility and Google ranking/UX thresholds — WebAIM found low contrast on 83.9% of top 1M homepages.
- **DO:** Verify real foreground/background pairs (especially muted gray on tinted cards), ensure `min-h-[24px] min-w-[24px]` (prefer `44×44` on mobile), add `scroll-padding-top` for sticky headers, and reserve explicit media dimensions.
- **SKIP WHEN:** Never skip WCAG 2.2 AA contrast or 320px reflow.
