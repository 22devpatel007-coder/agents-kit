#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { detectStack, walkProjectFiles } from "../lib/detect-stack.mjs";
import { detectSecretsInText, isSensitiveFile, redactSecrets } from "../lib/secret-guard.mjs";

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".html", ".htm", ".css"]);

function lineAt(content, index) {
  return content.slice(0, index).split(/\r?\n/).length;
}

const STATIC_RULES = [
  {
    id: "CORE-05-BLANK-NOOPENER",
    severity: "major",
    stacks: ["all"],
    exts: [".html", ".htm", ".jsx", ".tsx", ".vue"],
    multilineCheck(content) {
      const hits = [];
      const regex = /<a\b[^>]*\btarget\s*=\s*["']_blank["'][^>]*>/gis;
      let m;
      while ((m = regex.exec(content)) !== null) {
        if (!/\brel\s*=\s*["'][^"']*\bnoopener\b/i.test(m[0])) {
          hits.push({ line: lineAt(content, m.index), message: 'Link uses target="_blank" without rel="noopener noreferrer".' });
        }
      }
      return hits;
    },
  },
  {
    id: "CORE-04-IMG-ALT",
    severity: "major",
    stacks: ["all"],
    exts: [".html", ".htm", ".jsx", ".tsx", ".vue"],
    multilineCheck(content) {
      const hits = [];
      const regex = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gis;
      let m;
      while ((m = regex.exec(content)) !== null) {
        const tag = m[0];
        // Ignore spread props like <img {...props} />
        if (/\{\s*\.\.\./.test(tag)) continue;
        if (!/\balt\s*=/i.test(tag)) {
          hits.push({ line: lineAt(content, m.index), message: "<img> tag is missing an alt attribute." });
        }
      }
      return hits;
    },
  },
  {
    id: "CORE-09-SUPPRESSION",
    severity: "major",
    stacks: ["all"],
    exts: [".js", ".mjs", ".jsx", ".ts", ".tsx", ".vue"],
    regex: /eslint-disable(?:-next-line|-line)?\s+(?:react-hooks\/|@typescript-eslint\/)|@ts-(?:ignore|nocheck)\b/,
    message: "Lint/TypeScript suppression hides potential runtime bug instead of fixing root cause.",
  },
  {
    id: "CORE-02-UNCHECKED-FETCH",
    severity: "major",
    stacks: ["all"],
    exts: [".js", ".mjs", ".jsx", ".ts", ".tsx", ".vue"],
    regex: /fetch\s*\([^)]*\)\s*\.then\s*\(\s*\(?\s*\w+\s*\)?\s*=>\s*\w+\.json\s*\(\s*\)\s*\)/,
    message: "fetch().then(r => r.json()) skips res.ok check and error narrowing.",
  },
  {
    id: "REACT-01-EFFECT-FETCH",
    severity: "major",
    stacks: ["react-mern", "nextjs"],
    exts: [".js", ".jsx", ".ts", ".tsx"],
    multilineCheck(content) {
      const matches = [];
      const regex = /useEffect\s*\([\s\S]{0,240}?\bfetch\s*\(/g;
      let m;
      while ((m = regex.exec(content)) !== null) {
        const windowText = content.slice(m.index, m.index + 380);
        if (!/AbortController|signal\s*:/.test(windowText)) {
          matches.push({
            line: lineAt(content, m.index),
            message: "Data fetch inside useEffect lacks AbortController cleanup (risk of race conditions/leaks).",
          });
        }
      }
      return matches;
    },
  },
  {
    id: "REACT-05-DANGEROUS-HTML",
    severity: "blocker",
    stacks: ["react-mern", "nextjs"],
    exts: [".jsx", ".tsx", ".js", ".ts"],
    regex: /dangerouslySetInnerHTML\s*=/,
    message: "dangerouslySetInnerHTML used — verify strict sanitization (e.g. DOMPurify) to prevent XSS.",
  },
  {
    id: "NEXT-01-USE-CLIENT-PAGE",
    severity: "major",
    stacks: ["nextjs"],
    exts: [".jsx", ".tsx", ".js", ".ts"],
    multilineCheck(content, relPath) {
      if (!/(^|\/)(?:app\/.*\/)?(?:page|layout)\.[jt]sx?$/.test(relPath)) return [];
      const firstLines = content.split(/\r?\n/).slice(0, 5).join("\n");
      if (/^\s*["']use client["']/m.test(firstLines)) {
        return [{
          line: 1,
          message: 'Entire Next.js page/layout marked "use client"; push "use client" down to small interactive leaf components.',
        }];
      }
      return [];
    },
  },
  {
    id: "NEXT-02-HYDRATION-RISK",
    severity: "major",
    stacks: ["nextjs"],
    exts: [".jsx", ".tsx", ".js", ".ts"],
    multilineCheck(content) {
      const hits = [];
      const retRegex = /\breturn\s*\(/g;
      let rm;
      while ((rm = retRegex.exec(content)) !== null) {
        const openIdx = content.indexOf("(", rm.index);
        if (openIdx === -1) continue;
        // Balanced-paren scan so nested expressions/handlers don't truncate the JSX return block
        let depth = 0;
        let inQuote = null;
        let escaped = false;
        let closeIdx = -1;
        for (let i = openIdx; i < content.length; i++) {
          const ch = content[i];
          if (escaped) {
            escaped = false;
            continue;
          }
          if (ch === "\\" && inQuote) {
            escaped = true;
            continue;
          }
          if (inQuote) {
            if (ch === inQuote) inQuote = null;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === "`") {
            inQuote = ch;
            continue;
          }
          if (ch === "(") depth++;
          else if (ch === ")") {
            depth--;
            if (depth === 0) {
              closeIdx = i;
              break;
            }
          }
        }
        if (closeIdx === -1) continue;
        const block = content.slice(openIdx, closeIdx + 1);
        const exprRegex = /\b(?:Date\.now\(\)|Math\.random\(\)|localStorage\.\w+)/g;
        let m;
        while ((m = exprRegex.exec(block)) !== null) {
          // Ignore calls that sit directly inside an inline arrow event handler (e.g. onClick={() => localStorage.setItem(...)})
          const before = block.slice(Math.max(0, m.index - 80), m.index);
          if (/on[A-Z]\w*\s*=\s*\{[^}]*=>[^}]*$/.test(before)) continue;
          hits.push({
            line: lineAt(content, openIdx + m.index),
            message: `Non-deterministic/browser-only expression (${m[0]}) inside render risks Next.js hydration mismatch.`,
          });
          break;
        }
      }
      return hits;
    },
  },
  {
    id: "NEXT-05-INTERNAL-ANCHOR",
    severity: "polish",
    stacks: ["nextjs"],
    exts: [".jsx", ".tsx"],
    regex: /<a\b[^>]*\bhref\s*=\s*["']\/(?!\/|api\/|#)[^"']*["']/i,
    message: "Raw <a href='/...'> used for internal Next.js navigation; prefer <Link> from next/link.",
  },
  {
    id: "VUE-05-V-HTML",
    severity: "blocker",
    stacks: ["vue"],
    exts: [".vue"],
    regex: /\bv-html\s*=/,
    message: "v-html used — verify input is trusted/sanitized to prevent XSS.",
  },
  {
    id: "VUE-04-VIF-VFOR",
    severity: "major",
    stacks: ["vue"],
    exts: [".vue"],
    regex: /<[^>]*\bv-for\s*=[^>]*\bv-if\s*=|<[^>]*\bv-if\s*=[^>]*\bv-for\s*=/,
    message: "v-if and v-for combined on the same element; move filtering into a computed property.",
  },
  {
    id: "VANILLA-01-INNER-HTML",
    severity: "blocker",
    stacks: ["vanilla-web", "all"],
    exts: [".js", ".mjs", ".ts", ".html"],
    regex: /\.(?:inner|outer)HTML\s*=\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+|[a-zA-Z_$][\w$.[\]()]*\s*(?:;|$|\+))|\.insertAdjacentHTML\s*\([^,]+,\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+|[a-zA-Z_$][\w$.[\]()]*)/,
    message: "Dynamic HTML injected via innerHTML/outerHTML/insertAdjacentHTML (XSS risk). Use textContent or sanitize.",
  },
  {
    id: "TW-01-DYNAMIC-CLASS",
    severity: "major",
    stacks: ["tailwind"],
    exts: [".jsx", ".tsx", ".js", ".ts", ".vue"],
    regex: /\b(?:bg|text|border|p|px|py|m|mx|my|w|h)-\$\{/,
    message: "Dynamic Tailwind class interpolation may be purged in production builds; use static lookup maps.",
  },
  {
    id: "MERN-01-CORS-WILDCARD",
    severity: "major",
    stacks: ["react-mern"],
    exts: [".js", ".mjs", ".ts"],
    regex: /cors\s*\(\s*\{[^}]*origin\s*:\s*["']\*["'][^}]*credentials\s*:\s*true/i,
    message: 'CORS configured with wildcard origin "*" and credentials: true.',
  },
  {
    id: "CORE-07-HTML-VIEWPORT",
    severity: "major",
    stacks: ["all"],
    exts: [".html", ".htm"],
    multilineCheck(content, relPath) {
      if (!/<html\b/i.test(content)) return [];
      const issues = [];
      if (!/<meta[^>]*name\s*=\s*["']viewport["']/i.test(content)) {
        issues.push({ line: 1, message: `${relPath} is missing <meta name="viewport"> for mobile responsiveness.` });
      }
      if (!/<title>[^<]+<\/title>/i.test(content)) {
        issues.push({ line: 1, message: `${relPath} is missing a non-empty <title> tag.` });
      }
      return issues;
    },
  },
];

export function runStaticScan(projectDir, stacks) {
  const findings = [];
  const files = walkProjectFiles(projectDir, { maxFiles: 600, extensions: CODE_EXTENSIONS });
  const stackSet = new Set([...stacks, "all"]);

  for (const relPath of files) {
    if (isSensitiveFile(relPath)) continue;
    const absPath = path.join(projectDir, relPath);
    let content;
    try {
      content = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();
    const lines = content.split(/\r?\n/);

    // 1) Hardcoded secrets check (skip pure single-line comments that aren't key blocks)
    const secrets = detectSecretsInText(content);
    for (const s of secrets) {
      const lineText = lines[s.line - 1] ?? "";
      if (/^\s*\/\//.test(lineText) && s.kind !== "private-key-block") continue;
      findings.push({
        ruleId: "CORE-05-SECRET-LEAK",
        severity: "blocker",
        file: relPath,
        line: s.line,
        message: `Possible hardcoded secret detected (${s.kind}). Move to environment variable and rotate.`,
      });
    }

    // 2) Stack-aware static rules
    for (const rule of STATIC_RULES) {
      if (!rule.stacks.some((s) => stackSet.has(s))) continue;
      if (!rule.exts.includes(ext)) continue;

      if (rule.multilineCheck) {
        const hits = rule.multilineCheck(content, relPath);
        for (const hit of hits) {
          findings.push({
            ruleId: rule.id,
            severity: rule.severity,
            file: relPath,
            line: hit.line,
            message: hit.message,
          });
        }
        continue;
      }

      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        if (/^\s*\/\//.test(lineText) && !rule.id.includes("SUPPRESSION")) continue;
        if (rule.regex.test(lineText)) {
          findings.push({
            ruleId: rule.id,
            severity: rule.severity,
            file: relPath,
            line: i + 1,
            message: rule.message,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Shrinks verbose test/lint output down to a compact summary + first failure excerpts
 * to avoid dumping 10k chars of repeated stack traces into LLM prompts.
 */
export function shrinkLogOutput(raw, maxChars = 1200) {
  const text = redactSecrets(String(raw ?? "").trim());
  if (text.length <= maxChars) return text;
  const lines = text.split(/\r?\n/);
  const kept = lines.filter((l) => /(error|fail|✖|✗|exception|assert|expected|received|warning|summary|tests?\s+\d)/i.test(l));
  const summary = kept.length > 0 ? kept.slice(-25).join("\n") : lines.slice(-20).join("\n");
  return `[filtered log: ${lines.length} lines → summary]\n${summary.slice(-maxChars)}`;
}

function runPackageScript(projectDir, name, cmd, timeoutMs = 120_000) {
  const res = spawnSync(cmd, {
    cwd: projectDir,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, CI: "true", FORCE_COLOR: "0" },
  });
  const ok = res.status === 0;
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  return {
    name,
    ok,
    exitCode: res.status ?? -1,
    excerpt: ok ? "" : shrinkLogOutput(combined, 1200),
  };
}

function runProjectScripts(projectDir, stackInfo, { skipScripts = false } = {}) {
  if (skipScripts) return [];
  const checks = [];
  const scripts = stackInfo.scripts ?? {};
  const candidates = ["typecheck", "lint", "test", "build"];

  for (const name of candidates) {
    if (!scripts[name]) continue;
    let cmd = `npm run ${name}`;
    if (name === "test") {
      if (/vitest/i.test(scripts[name])) cmd += " -- --run";
      else if (/jest|react-scripts/i.test(scripts[name])) cmd += " -- --watchAll=false";
    }
    checks.push(runPackageScript(projectDir, `npm run ${name}`, cmd));
  }

  // Fallback: run tsc --noEmit if TypeScript exists without a typecheck script
  if (!scripts.typecheck && stackInfo.hasTypeScript && fs.existsSync(path.join(projectDir, "node_modules", ".bin", "tsc"))) {
    checks.push(runPackageScript(projectDir, "npx tsc --noEmit", "npx tsc --noEmit"));
  }
  return checks;
}

async function runBrowserAudit(url, screenshotDir) {
  if (!url) return { ran: false, note: "No --url provided", issues: [], metrics: {} };
  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    return {
      ran: false,
      note: "Playwright not installed. Install `playwright` for live browser, WCAG 2.2, CWV, screenshot, and console checks.",
      issues: [],
      metrics: {},
    };
  }

  let axeSource = null;
  try {
    const axePkg = await import("axe-core");
    axeSource = axePkg.default?.source ?? axePkg.source ?? null;
  } catch {
    axeSource = null;
  }

  const viewports = [
    { name: "desktop", width: 1440, height: 900 },
    { name: "tablet", width: 768, height: 1024 },
    { name: "mobile", width: 390, height: 844 },
    { name: "reflow320", width: 320, height: 568 }, // WCAG 2.2 SC 1.4.10
  ];
  const issues = [];
  const screenshots = [];
  const metrics = {};
  const browser = await playwright.chromium.launch({ headless: true });

  try {
    if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
    for (const vp of viewports) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();

      page.on("pageerror", (err) => {
        issues.push({ severity: "blocker", viewport: vp.name, kind: "pageerror", message: err.message });
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          issues.push({ severity: "major", viewport: vp.name, kind: "console-error", message: msg.text() });
        }
      });
      page.on("response", (res) => {
        if (res.status() >= 400) {
          issues.push({
            severity: res.status() >= 500 ? "blocker" : "major",
            viewport: vp.name,
            kind: "http-error",
            message: `HTTP ${res.status()} on ${res.url()}`,
          });
        }
      });

      await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });

      const vpMetrics = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const brokenImages = Array.from(document.querySelectorAll("img"))
          .filter((img) => !img.complete || img.naturalWidth === 0)
          .map((img) => img.getAttribute("src") || "(empty src)");
        const title = document.title?.trim() || "";
        const hasViewport = Boolean(document.querySelector('meta[name="viewport"]'));
        // WCAG 2.2 SC 2.5.8: minimum 24x24 CSS px target size check on visible controls
        const smallTargets = Array.from(document.querySelectorAll("a, button, input, select, textarea, [role='button']"))
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            if (rect.width === 0 || rect.height === 0 || style.display === "none" || style.visibility === "hidden") return false;
            return rect.width < 24 || rect.height < 24;
          }).length;
        // Rough CLS/LCP from PerformanceObserver entries if available
        let cls = 0;
        try {
          for (const e of performance.getEntriesByType("layout-shift")) {
            if (!e.hadRecentInput) cls += e.value;
          }
        } catch {
          // ignore
        }
        let lcp = null;
        try {
          const lcpEntries = performance.getEntriesByType("largest-contentful-paint");
          if (lcpEntries.length) lcp = Math.round(lcpEntries[lcpEntries.length - 1].startTime);
        } catch {
          // ignore
        }
        return { overflow, brokenImages, title, hasViewport, smallTargets, cls: Number(cls.toFixed(3)), lcpMs: lcp };
      });

      metrics[vp.name] = vpMetrics;

      if (vpMetrics.overflow) {
        issues.push({
          severity: "major",
          viewport: vp.name,
          kind: vp.name === "reflow320" ? "wcag-1.4.10-reflow" : "overflow",
          message: `Horizontal overflow detected at ${vp.width}px width.`,
        });
      }
      if (vp.name === "mobile" && vpMetrics.smallTargets > 0) {
        issues.push({
          severity: "major",
          viewport: vp.name,
          kind: "wcag-2.5.8-target-size",
          message: `${vpMetrics.smallTargets} interactive control(s) smaller than 24×24 CSS px.`,
        });
      }
      if (vp.name === "desktop" && vpMetrics.cls > 0.1) {
        issues.push({ severity: "major", viewport: vp.name, kind: "cwv-cls", message: `CLS ${vpMetrics.cls} exceeds 0.1 threshold.` });
      }
      if (vp.name === "desktop" && vpMetrics.lcpMs !== null && vpMetrics.lcpMs > 2500) {
        issues.push({ severity: "major", viewport: vp.name, kind: "cwv-lcp", message: `LCP ${vpMetrics.lcpMs}ms exceeds 2500ms threshold.` });
      }
      for (const src of vpMetrics.brokenImages) {
        issues.push({ severity: "major", viewport: vp.name, kind: "broken-image", message: `Broken image: ${src}` });
      }
      if (!vpMetrics.title && vp.name === "desktop") {
        issues.push({ severity: "polish", viewport: vp.name, kind: "seo", message: "Missing document <title>." });
      }
      if (!vpMetrics.hasViewport && vp.name === "mobile") {
        issues.push({ severity: "major", viewport: vp.name, kind: "viewport-meta", message: "Missing <meta name='viewport'> tag." });
      }

      // Optional axe-core integration on desktop
      if (vp.name === "desktop" && axeSource) {
        await page.addScriptTag({ content: axeSource });
        const axeRes = await page.evaluate(async () => window.axe.run());
        for (const v of (axeRes.violations ?? []).slice(0, 10)) {
          issues.push({
            severity: v.impact === "critical" || v.impact === "serious" ? "major" : "polish",
            viewport: vp.name,
            kind: `axe-${v.id}`,
            message: `axe (${v.impact}): ${v.help} (${v.nodes?.length ?? 0} nodes)`,
          });
        }
      }

      if (screenshotDir && vp.name !== "reflow320") {
        const shotPath = path.join(screenshotDir, `${vp.name}.png`);
        await page.screenshot({ path: shotPath, fullPage: true });
        screenshots.push(shotPath);
      }

      await context.close();
    }
  } finally {
    await browser.close();
  }

  return {
    ran: true,
    url,
    viewports: viewports.map((v) => `${v.name}(${v.width}x${v.height})`),
    screenshots,
    issues,
    metrics,
    axeRan: Boolean(axeSource),
  };
}

export async function runAudit({ dir, url = "", skipScripts = false, screenshotDir = null } = {}) {
  const projectDir = path.resolve(dir || process.cwd());
  const stackInfo = detectStack(projectDir);
  const staticFindings = runStaticScan(projectDir, stackInfo.stacks);
  const checks = runProjectScripts(projectDir, stackInfo, { skipScripts });
  const browser = await runBrowserAudit(url, screenshotDir);

  const blockerCount =
    staticFindings.filter((f) => f.severity === "blocker").length +
    (browser.issues ?? []).filter((i) => i.severity === "blocker").length +
    checks.filter((c) => !c.ok).length;

  const majorCount =
    staticFindings.filter((f) => f.severity === "major").length +
    (browser.issues ?? []).filter((i) => i.severity === "major").length;

  const polishCount =
    staticFindings.filter((f) => f.severity === "polish").length +
    (browser.issues ?? []).filter((i) => i.severity === "polish").length;

  const passed = blockerCount === 0 && majorCount === 0;

  return {
    projectDir,
    stacks: stackInfo.stacks,
    stackInfo,
    passed,
    score: { blockerCount, majorCount, polishCount },
    checks,
    staticFindings,
    browser,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const getFlag = (name, fallback = "") => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const dir = getFlag("--dir", process.cwd());
  const url = getFlag("--url", "");
  const skipScripts = args.includes("--skip-scripts");
  const jsonOnly = args.includes("--json");

  const result = await runAudit({ dir, url, skipScripts });
  if (jsonOnly) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`\nFrontend Layer 0 Audit — ${result.passed ? "PASS" : "ISSUES FOUND"}`);
    console.log(`Project: ${result.projectDir}`);
    console.log(`Stacks:  ${result.stacks.join(", ")}`);
    console.log(
      `Score:   ${result.score.blockerCount} blocker, ${result.score.majorCount} major, ${result.score.polishCount} polish`
    );
    if (result.checks.length) {
      console.log("\nScripts:");
      for (const c of result.checks) {
        console.log(`  [${c.ok ? "PASS" : "FAIL"}] ${c.name}`);
      }
    }
    if (result.staticFindings.length) {
      console.log("\nStatic Findings:");
      for (const f of result.staticFindings.slice(0, 30)) {
        console.log(`  [${f.severity.toUpperCase()}] ${f.ruleId} ${f.file}:${f.line} — ${f.message}`);
      }
    }
    if (result.browser.note) {
      console.log(`\nBrowser: ${result.browser.note}`);
    }
  }
  process.exit(result.passed ? 0 : 1);
}
