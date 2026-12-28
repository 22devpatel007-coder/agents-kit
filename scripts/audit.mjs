#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { detectStack, walkProjectFiles } from "../lib/detect-stack.mjs";
import { detectSecretsInText, isSensitiveFile, redactSecrets } from "../lib/secret-guard.mjs";

const CODE_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".html", ".htm", ".css"]);

const STATIC_RULES = [
  {
    id: "CORE-05-BLANK-NOOPENER",
    severity: "major",
    stacks: ["all"],
    exts: [".html", ".htm", ".jsx", ".tsx", ".vue"],
    regex: /target\s*=\s*["']_blank["'](?![^>]*rel\s*=\s*["'][^"']*noopener)/i,
    message: 'Link uses target="_blank" without rel="noopener noreferrer".',
  },
  {
    id: "CORE-04-IMG-ALT",
    severity: "major",
    stacks: ["all"],
    exts: [".html", ".htm", ".jsx", ".tsx", ".vue"],
    regex: /<img\b(?![^>]*\balt\s*=)[^>]*>/i,
    message: "<img> tag is missing an alt attribute.",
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
          const line = content.slice(0, m.index).split(/\r?\n/).length;
          matches.push({
            line,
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
    regex: /\.innerHTML\s*=\s*`[^`]*\$\{/,
    message: "Template string interpolated directly into innerHTML (XSS risk). Use textContent or sanitize.",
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
    stacks: ["vanilla-web"],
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
  const files = walkProjectFiles(projectDir, { maxFiles: 500, extensions: CODE_EXTENSIONS });
  const stackSet = new Set([...stacks, "all"]);

  for (const relPath of files) {
    if (isSensitiveFile(relPath)) continue;
    // Skip eval fixtures / test files from default static scan noise only if explicitly under evals/
    const absPath = path.join(projectDir, relPath);
    let content;
    try {
      content = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();

    // 1) Hardcoded secrets check
    const secrets = detectSecretsInText(content);
    for (const s of secrets) {
      findings.push({
        ruleId: "CORE-05-SECRET-LEAK",
        severity: "blocker",
        file: relPath,
        line: s.line,
        message: `Possible hardcoded secret detected (${s.kind}). Move to environment variable and rotate.`,
      });
    }

    const lines = content.split(/\r?\n/);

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

function runPackageScript(projectDir, name, cmd, timeoutMs = 120_000) {
  const res = spawnSync(cmd, {
    cwd: projectDir,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const ok = res.status === 0;
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  return {
    name,
    ok,
    exitCode: res.status ?? -1,
    excerpt: redactSecrets(combined.slice(-1500)),
  };
}

function runProjectScripts(projectDir, stackInfo, { skipScripts = false } = {}) {
  if (skipScripts) return [];
  const checks = [];
  const scripts = stackInfo.scripts ?? {};
  const candidates = ["typecheck", "lint", "test", "build"];

  for (const name of candidates) {
    if (!scripts[name]) continue;
    // Avoid interactive watch mode tests
    const extraArgs = name === "test" ? " -- --watchAll=false --run" : "";
    const cmd = name === "test" && /vitest/i.test(scripts[name])
      ? `npm run ${name} -- --run`
      : `npm run ${name}${extraArgs.includes("watchAll") && /jest/i.test(scripts[name]) ? " -- --watchAll=false" : ""}`;
    checks.push(runPackageScript(projectDir, `npm run ${name}`, cmd));
  }
  return checks;
}

async function runBrowserAudit(url, screenshotDir) {
  if (!url) return { ran: false, note: "No --url provided", issues: [] };
  let playwright;
  try {
    playwright = await import("playwright");
  } catch {
    return {
      ran: false,
      note: "Playwright not installed. Install `playwright` for live browser, screenshot, overflow, and console checks.",
      issues: [],
    };
  }

  const viewports = [
    { name: "desktop", width: 1440, height: 900 },
    { name: "tablet", width: 768, height: 1024 },
    { name: "mobile", width: 390, height: 844 },
  ];
  const issues = [];
  const screenshots = [];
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

      const metrics = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const brokenImages = Array.from(document.querySelectorAll("img"))
          .filter((img) => !img.complete || img.naturalWidth === 0)
          .map((img) => img.getAttribute("src") || "(empty src)");
        const title = document.title?.trim() || "";
        const hasViewport = Boolean(document.querySelector('meta[name="viewport"]'));
        return { overflow, brokenImages, title, hasViewport };
      });

      if (metrics.overflow) {
        issues.push({
          severity: "major",
          viewport: vp.name,
          kind: "overflow",
          message: `Horizontal overflow detected at ${vp.width}px width.`,
        });
      }
      for (const src of metrics.brokenImages) {
        issues.push({
          severity: "major",
          viewport: vp.name,
          kind: "broken-image",
          message: `Broken image: ${src}`,
        });
      }
      if (!metrics.title && vp.name === "desktop") {
        issues.push({ severity: "polish", viewport: vp.name, kind: "seo", message: "Missing document <title>." });
      }
      if (!metrics.hasViewport && vp.name === "mobile") {
        issues.push({
          severity: "major",
          viewport: vp.name,
          kind: "viewport-meta",
          message: "Missing <meta name='viewport'> tag.",
        });
      }

      if (screenshotDir) {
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

// Standalone CLI execution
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
