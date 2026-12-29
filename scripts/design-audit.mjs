#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { walkProjectFiles } from "../lib/detect-stack.mjs";
import { isSensitiveFile } from "../lib/secret-guard.mjs";

const DESIGN_EXTENSIONS = new Set([".html", ".htm", ".css", ".jsx", ".tsx", ".vue", ".js", ".mjs", ".ts"]);

function lineAt(content, index) {
  return content.slice(0, index).split(/\r?\n/).length;
}

// ---------- Exact WCAG 2.2 Relative Luminance & Contrast Math ----------
export function parseHexColor(hex) {
  if (typeof hex !== "string") return null;
  const cleaned = hex.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(cleaned)) {
    return [
      parseInt(cleaned[0] + cleaned[0], 16),
      parseInt(cleaned[1] + cleaned[1], 16),
      parseInt(cleaned[2] + cleaned[2], 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(cleaned)) {
    return [
      parseInt(cleaned.slice(0, 2), 16),
      parseInt(cleaned.slice(2, 4), 16),
      parseInt(cleaned.slice(4, 6), 16),
    ];
  }
  return null;
}

export function parseCssColor(str) {
  if (typeof str !== "string") return null;
  const trimmed = str.trim();
  if (trimmed.startsWith("#")) return parseHexColor(trimmed);
  const m = trimmed.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (m) {
    const a = m[4] !== undefined ? Number(m[4]) : 1;
    if (a === 0) return null; // transparent
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  return null;
}

function channelLuminance(c) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb) {
  return 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2]);
}

export function contrastRatio(fg, bg) {
  const a = Array.isArray(fg) ? fg : parseCssColor(fg);
  const b = Array.isArray(bg) ? bg : parseCssColor(bg);
  if (!a || !b) return null;
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  return Number(ratio.toFixed(2));
}

const SLOP_RULES = [
  {
    id: "SLOP-COLOR-01",
    area: "color",
    severity: "major",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm", ".css"],
    regex: /\bfrom-(?:indigo|violet|purple)-(?:400|500|600)\b[^"'\n]*\bto-(?:purple|pink|fuchsia|cyan|blue)-(?:400|500|600)\b|linear-gradient\([^)]*(?:#6366f1|#8b5cf6|#a855f7|#ec4899)/i,
    message: "Default AI indigo/purple-to-pink/cyan gradient detected. Replace with a deliberate brand palette (:root tokens).",
  },
  {
    id: "SLOP-COLOR-02",
    area: "color",
    severity: "major",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm", ".css"],
    regex: /\bbg-clip-text\b[^"'\n]*\btext-transparent\b|\btext-transparent\b[^"'\n]*\bbg-clip-text\b/,
    message: "Gradient text clipping detected (reduces contrast and reads as generic AI template).",
  },
  {
    id: "SLOP-COLOR-03",
    area: "color",
    severity: "polish",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm", ".css"],
    regex: /\bblur-(?:2xl|3xl)\b|radial-gradient\([^)]*(?:rgba?\(\s*(?:99|124|139|168)\s*,|#6366f1|#8b5cf6)/i,
    message: "Ambient radial glow / heavy blur halo detected behind content.",
  },
  {
    id: "SLOP-VISUAL-01",
    area: "cards",
    severity: "polish",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm"],
    regex: /\bborder-l-4\b[^"'\n]*\brounded-(?:lg|xl|2xl)\b|\brounded-(?:lg|xl|2xl)\b[^"'\n]*\bborder-l-4\b/,
    message: "Side-tab colored border on rounded card detected (common AI default). Use clean spacing + subtle 1px border.",
  },
  {
    id: "SLOP-VISUAL-03",
    area: "cards",
    severity: "polish",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm", ".css"],
    regex: /rounded-\[(?:3[2-9]|[4-9]\d)px\]|border-radius\s*:\s*(?:3[2-9]|[4-9]\d)px/i,
    message: "Extreme card border-radius (>=32px) turns clean UI cards into blobby shapes.",
  },
  {
    id: "SLOP-TYPE-01",
    area: "typography",
    severity: "polish",
    exts: [".css", ".html", ".htm", ".jsx", ".tsx", ".vue"],
    regex: /font-family\s*:\s*["']?Inter\b|fonts\.googleapis\.com\/css2\?family=Inter\b/i,
    message: "Default Inter font reflex detected (flagged unless paired with a distinct display font or locked in DESIGN.md).",
  },
  {
    id: "SLOP-TYPE-03",
    area: "typography",
    severity: "major",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm", ".css"],
    regex: /\btext-\[(?:[6-9]|10)px\]|font-size\s*:\s*(?:[6-9]|10)px\b|\btext-justify\b/i,
    message: "Tiny unreadable text (<=10px) or justified body text detected.",
  },
  {
    id: "SLOP-LOGO-01",
    area: "logo",
    severity: "major",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm"],
    regex: /<(?:h[1-3]|a|span|div)[^>]*class(?:Name)?=["'][^"']*(?:logo|brand|nav)[^"']*["'][^>]*>[^<]*[🚀✨⚡🔥🎯💎🤖🌟]/i,
    message: "Emoji used inside logo/brand/nav element. Replace with a clean geometric SVG mark or wordmark.",
  },
  {
    id: "SLOP-MOTION-01",
    area: "motion",
    severity: "polish",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm"],
    regex: /\banimate-pulse\b[^"'\n]*rounded-full|\brounded-full\b[^"'\n]*\banimate-pulse\b|\banimate-bounce\b/i,
    message: "Pulsing status dot or bouncing animation cliché detected.",
  },
  {
    id: "SLOP-COPY-01",
    area: "copy",
    severity: "major",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm"],
    regex: /\b(?:supercharge|unleash|revolutionize|elevate your|seamless(?:ly)?\s+(?:integrate|workflow|experience)|next-gen(?:eration)?|world-class|enterprise-grade|built for the future|transform your workflow)\b/i,
    message: "Generic AI-slop marketing claim detected. Replace with concrete, outcome-specific language.",
  },
  {
    id: "SLOP-COPY-02",
    area: "copy",
    severity: "major",
    exts: [".jsx", ".tsx", ".vue", ".html", ".htm"],
    regex: /\blorem ipsum\b|\bNot\s+(?:a|just a)\s+\w+\.\s+(?:A|It'?s a)\s+\w+\.|Sarah\s+J\.|TechCorp|example\.com/i,
    message: "Placeholder copy, fake trust signal, or forced-contrast AI slogan detected.",
  },
];

function checkHeadingHierarchy(content, relPath) {
  const headings = [];
  const regex = /<h([1-6])\b/gi;
  let m;
  while ((m = regex.exec(content)) !== null) {
    headings.push({ level: Number(m[1]), line: lineAt(content, m.index) });
  }
  const hits = [];
  for (let i = 1; i < headings.length; i++) {
    if (headings[i].level > headings[i - 1].level + 1) {
      hits.push({
        ruleId: "SLOP-TYPE-02",
        area: "typography",
        severity: "major",
        file: relPath,
        line: headings[i].line,
        message: `Skipped heading level (h${headings[i - 1].level} → h${headings[i].level}) breaks semantic hierarchy.`,
      });
    }
  }
  return hits;
}

function checkInlineContrastPairs(content, relPath) {
  const hits = [];
  const styleRegex = /style\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = styleRegex.exec(content)) !== null) {
    const css = m[1];
    const fgMatch = css.match(/(?:^|;)\s*color\s*:\s*([^;]+)/i);
    const bgMatch = css.match(/(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i);
    if (fgMatch && bgMatch) {
      const ratio = contrastRatio(fgMatch[1], bgMatch[1]);
      if (ratio !== null && ratio < 4.5) {
        hits.push({
          ruleId: "SLOP-A11Y-01",
          area: "a11y",
          severity: ratio < 3 ? "blocker" : "major",
          file: relPath,
          line: lineAt(content, m.index),
          message: `Inline contrast ratio ${ratio}:1 (${fgMatch[1].trim()} on ${bgMatch[1].trim()}) fails WCAG 2.2 AA (4.5:1 minimum).`,
        });
      }
    }
  }
  return hits;
}

function resolveCssVar(value, vars, depth = 0) {
  if (!value || depth > 3) return null;
  const trimmed = value.trim();
  const varMatch = trimmed.match(/^var\(\s*(--[\w-]+)(?:\s*,\s*([^)]+))?\s*\)$/);
  if (varMatch) {
    const target = vars.get(varMatch[1]);
    if (target) return resolveCssVar(target.value, vars, depth + 1);
    if (varMatch[2]) return resolveCssVar(varMatch[2], vars, depth + 1);
    return null;
  }
  return trimmed;
}

/**
 * Checks declared :root design tokens (e.g., --ink-3 on --bg / --surface) against
 * W3C WCAG 2.2 AA 4.5:1 minimum contrast statically without needing Playwright.
 */
export function checkRootTokenContrast(content, relPath) {
  const hits = [];
  const rootRegex = /:root\s*\{([^}]*)\}/gi;
  const vars = new Map();
  let rm;
  while ((rm = rootRegex.exec(content)) !== null) {
    const block = rm[1];
    const blockStart = rm.index;
    const declRegex = /(--[\w-]+)\s*:\s*([^;]+);/g;
    let dm;
    while ((dm = declRegex.exec(block)) !== null) {
      vars.set(dm[1].toLowerCase(), {
        name: dm[1],
        value: dm[2].trim(),
        line: lineAt(content, blockStart + dm.index),
      });
    }
  }
  if (vars.size === 0) return hits;

  const bgCandidates = Array.from(vars.values()).filter((v) =>
    /^--(?:bg|background|surface|canvas)(?:[-_]?(?:primary|base|main|0|1))?$/i.test(v.name)
  );
  const fgCandidates = Array.from(vars.values()).filter((v) =>
    /^--(?:ink|text|fg|foreground|muted)(?:[-_]?\w*)?$/i.test(v.name)
  );
  if (!bgCandidates.length || !fgCandidates.length) return hits;

  const primaryBg = bgCandidates[0];
  const bgVal = resolveCssVar(primaryBg.value, vars);
  const bgColor = parseCssColor(bgVal);
  if (!bgColor) return hits;

  for (const fg of fgCandidates) {
    if (/disabled|placeholder|border|line|divider|glow/i.test(fg.name)) continue;
    const fgVal = resolveCssVar(fg.value, vars);
    const ratio = contrastRatio(fgVal, bgVal);
    if (ratio !== null && ratio < 4.5) {
      hits.push({
        ruleId: "SLOP-A11Y-01",
        area: "a11y",
        severity: ratio < 3 ? "blocker" : "major",
        file: relPath,
        line: fg.line,
        message: `Design token ${fg.name} (${fgVal}) on ${primaryBg.name} (${bgVal}) has ${ratio}:1 contrast, failing WCAG 2.2 AA (4.5:1 minimum).`,
      });
    }
  }
  return hits;
}

function checkHtmlMeta(content, relPath) {
  if (!/<html\b/i.test(content)) return [];
  const hits = [];
  if (!/<link[^>]*rel\s*=\s*["'][^"']*icon[^"']*["']/i.test(content)) {
    hits.push({
      ruleId: "SLOP-META-01",
      area: "logo",
      severity: "polish",
      file: relPath,
      line: 1,
      message: `${relPath} is missing a favicon (<link rel="icon">).`,
    });
  }
  if (!/<meta[^>]*property\s*=\s*["']og:title["']/i.test(content)) {
    hits.push({
      ruleId: "SLOP-META-02",
      area: "copy",
      severity: "polish",
      file: relPath,
      line: 1,
      message: `${relPath} is missing Open Graph metadata (og:title) for social sharing.`,
    });
  }
  return hits;
}

function hasPairedDisplayFont(content) {
  const familyMatches = content.match(/family=([^&"'>]+)/gi) ?? [];
  const distinct = new Set();
  for (const m of familyMatches) {
    const clean = m.replace(/^family=/i, "").split(":")[0].replace(/\+/g, " ").trim().toLowerCase();
    if (clean && clean !== "inter") distinct.add(clean);
  }
  const cssFamilies = content.match(/font-family\s*:\s*["']?([^"',;]+)/gi) ?? [];
  for (const m of cssFamilies) {
    const clean = m.replace(/^font-family\s*:\s*["']?/i, "").trim().toLowerCase();
    if (clean && !["inter", "system-ui", "sans-serif", "serif", "monospace", "inherit", "var(--font-body)"].includes(clean)) {
      distinct.add(clean);
    }
  }
  return distinct.size > 0;
}

export function runStaticDesignScan(projectDir, { hasDesignMd = false } = {}) {
  const files = walkProjectFiles(projectDir, { maxFiles: 400, extensions: DESIGN_EXTENSIONS });
  const findings = [];
  let glassHits = 0;
  let emojiHits = 0;
  const colorTokens = new Set();

  for (const relPath of files) {
    if (isSensitiveFile(relPath)) continue;
    let content;
    try {
      content = fs.readFileSync(path.join(projectDir, relPath), "utf8");
    } catch {
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();

    // Collect hex colors for palette fingerprint
    const hexMatches = content.match(/#[0-9a-f]{3,6}\b/gi) ?? [];
    for (const h of hexMatches.slice(0, 40)) colorTokens.add(h.toLowerCase());

    // Count glassmorphism spam (skip vendor-prefixed duplicates like -webkit-backdrop-filter)
    glassHits += (content.match(/\bbackdrop-blur(?:-sm|-md|-lg|-xl)?\b|(?<!-webkit-|-(?:moz|ms|o)-)backdrop-filter\s*:\s*blur/gi) ?? []).length;

    // Count emoji decorative icons
    emojiHits += (content.match(/[🚀✨⚡🔥🎯💎🤖🌟]/g) ?? []).length;

    const pairedDisplay = hasPairedDisplayFont(content);

    // Rule checks
    const lines = content.split(/\r?\n/);
    for (const rule of SLOP_RULES) {
      if (!rule.exts.includes(ext)) continue;
      if (rule.id === "SLOP-TYPE-01" && (hasDesignMd || pairedDisplay)) continue;
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        if (/^\s*\/\//.test(lineText)) continue;
        if (rule.regex.test(lineText)) {
          findings.push({
            ruleId: rule.id,
            area: rule.area,
            severity: rule.severity,
            file: relPath,
            line: i + 1,
            message: rule.message,
          });
        }
      }
    }

    if ([".css", ".html", ".htm"].includes(ext)) {
      findings.push(...checkRootTokenContrast(content, relPath));
    }
    if ([".html", ".htm", ".jsx", ".tsx", ".vue"].includes(ext)) {
      findings.push(...checkHeadingHierarchy(content, relPath));
      findings.push(...checkInlineContrastPairs(content, relPath));
    }
    if ([".html", ".htm"].includes(ext)) {
      findings.push(...checkHtmlMeta(content, relPath));
    }
  }

  if (glassHits >= 3) {
    findings.push({
      ruleId: "SLOP-VISUAL-02",
      area: "cards",
      severity: "polish",
      file: "(runtime)",
      line: 1,
      message: `Glassmorphism (backdrop-blur) used ${glassHits} times — reserve frosted blur for 1 intentional overlay.`,
    });
  }

  const penalty = findings.reduce(
    (acc, f) => acc + (f.severity === "blocker" ? 18 : f.severity === "major" ? 10 : 4),
    0
  );
  const slopScore = Math.min(100, penalty);

  return {
    findings,
    slopScore,
    fingerprint: {
      filesScanned: files.length,
      uniqueHexColors: colorTokens.size,
      sampleColors: Array.from(colorTokens).slice(0, 12),
      backdropBlurCount: glassHits,
      decorativeEmojiCount: emojiHits,
      hasDesignMd,
    },
  };
}

async function runRuntimeDesignAudit(url, routes = ["/"]) {
  if (!url) return { ran: false, note: "No --url provided", routes: [] };
  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    return { ran: false, note: "Playwright not installed (optional for live DOM/CSS design fingerprint).", routes: [] };
  }

  const browser = await playwright.chromium.launch({ headless: true });
  const routeResults = [];

  try {
    const base = new URL(url);
    for (const route of routes.slice(0, 4)) {
      const targetUrl = new URL(route, base).toString();
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      await page.goto(targetUrl, { waitUntil: "networkidle", timeout: 30_000 });

      const fp = await page.evaluate(() => {
        const navLinks = document.querySelectorAll("header a, nav a").length;
        const h1 = document.querySelector("h1");
        const h2 = document.querySelector("h2");
        const bodyStyle = getComputedStyle(document.body);
        const h1Size = h1 ? parseFloat(getComputedStyle(h1).fontSize) : 0;
        const h2Size = h2 ? parseFloat(getComputedStyle(h2).fontSize) : 0;
        const bodySize = parseFloat(bodyStyle.fontSize) || 16;
        const stuckHidden = Array.from(document.querySelectorAll("section, main > div, article"))
          .filter((el) => parseFloat(getComputedStyle(el).opacity) === 0).length;
        const wideParagraphs = Array.from(document.querySelectorAll("p"))
          .filter((p) => p.textContent.trim().length > 100 && p.getBoundingClientRect().width > 760).length;
        const fonts = Array.from(new Set(
          [document.body, h1, h2].filter(Boolean).map((el) => getComputedStyle(el).fontFamily.split(",")[0].replace(/["']/g, "").trim())
        ));
        return {
          navLinks,
          fonts,
          h1Size,
          h2Size,
          bodySize,
          h1BodyRatio: bodySize ? Number((h1Size / bodySize).toFixed(2)) : 0,
          stuckHiddenSections: stuckHidden,
          wideParagraphs,
          hasFavicon: Boolean(document.querySelector('link[rel*="icon"]')),
          bodyColor: bodyStyle.color,
          bodyBg: bodyStyle.backgroundColor,
        };
      });

      const bodyContrast = contrastRatio(fp.bodyColor, fp.bodyBg);
      routeResults.push({ route, ...fp, bodyContrast });
      await context.close();
    }
  } finally {
    await browser.close();
  }

  return { ran: true, routes: routeResults };
}

export async function runDesignAudit({ dir, url = "", routes = ["/"] } = {}) {
  const projectDir = path.resolve(dir || process.cwd());
  const hasDesignMd = fs.existsSync(path.join(projectDir, "DESIGN.md"));
  const staticRes = runStaticDesignScan(projectDir, { hasDesignMd });
  const runtime = await runRuntimeDesignAudit(url, routes);

  const findings = [...staticRes.findings];
  if (runtime.ran) {
    for (const r of runtime.routes) {
      if (r.navLinks > 7) {
        findings.push({ ruleId: "SLOP-LAYOUT-01", area: "navbar", severity: "polish", file: "(runtime)", line: 1, message: `${r.route}: overcrowded navbar (${r.navLinks} links). Aim for 3–5 primary items.` });
      }
      if (r.h1Size > 0 && r.h1BodyRatio < 1.5) {
        findings.push({ ruleId: "SLOP-TYPE-01", area: "typography", severity: "major", file: "(runtime)", line: 1, message: `${r.route}: flat type hierarchy (H1/body ratio ${r.h1BodyRatio}x; target >= 2.0x on marketing pages).` });
      }
      if (r.wideParagraphs > 0) {
        findings.push({ ruleId: "SLOP-TYPE-01", area: "typography", severity: "polish", file: "(runtime)", line: 1, message: `${r.route}: ${r.wideParagraphs} paragraph(s) wider than 760px (>75ch reading limit).` });
      }
      if (r.stuckHiddenSections > 0) {
        findings.push({ ruleId: "SLOP-MOTION-01", area: "motion", severity: "blocker", file: "(runtime)", line: 1, message: `${r.route}: ${r.stuckHiddenSections} section(s) stuck at opacity: 0 (broken scroll reveal).` });
      }
      if (r.bodyContrast !== null && r.bodyContrast < 4.5) {
        findings.push({ ruleId: "SLOP-A11Y-01", area: "a11y", severity: "blocker", file: "(runtime)", line: 1, message: `${r.route}: body contrast ${r.bodyContrast}:1 fails WCAG 2.2 AA (4.5:1).` });
      }
    }
  }

  const penalty = findings.reduce(
    (acc, f) => acc + (f.severity === "blocker" ? 18 : f.severity === "major" ? 10 : 4),
    0
  );
  const slopScore = Math.min(100, penalty);

  return {
    projectDir,
    slopScore,
    passed: slopScore < 20 && !findings.some((f) => f.severity === "blocker"),
    summary: `Slop score ${slopScore}/100 (${findings.length} finding(s); ${staticRes.fingerprint.uniqueHexColors} hex colors).`,
    findings,
    fingerprint: staticRes.fingerprint,
    runtime,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const getFlag = (name, fallback = "") => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const res = await runDesignAudit({ dir: getFlag("--dir", process.cwd()), url: getFlag("--url", "") });
  if (args.includes("--json")) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`\nDesign Layer 0 Audit (Anti-AI-Slop) — Slop Score: ${res.slopScore}/100`);
    for (const f of res.findings.slice(0, 30)) {
      console.log(`  [${f.severity.toUpperCase()}] ${f.ruleId} (${f.area}) ${f.file}:${f.line} — ${f.message}`);
    }
    if (res.runtime.note) console.log(`\nBrowser: ${res.runtime.note}`);
  }
  process.exit(res.passed ? 0 : 1);
}
