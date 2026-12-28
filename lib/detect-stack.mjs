import fs from "node:fs";
import path from "node:path";

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  "dist",
  "build",
  "out",
  "coverage",
  ".qa-runs",
  "qa-report",
  ".cache",
  ".turbo",
]);

export function walkProjectFiles(rootDir, { maxFiles = 600, extensions = null } = {}) {
  const results = [];
  const root = path.resolve(rootDir);

  function visit(dir) {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
      if (IGNORE_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
      } else if (entry.isFile()) {
        if (!extensions || extensions.has(path.extname(entry.name).toLowerCase())) {
          results.push(path.relative(root, fullPath).replace(/\\/g, "/"));
        }
      }
    }
  }

  visit(root);
  return results;
}

function readPackageJson(dir) {
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Detects frontend stacks present in a project directory (including monorepo client/server folders).
 * Returns { stacks: string[], scripts: object, hasTypeScript: boolean, hasBackend: boolean, files: string[] }
 */
export function detectStack(projectDir) {
  const root = path.resolve(projectDir);
  const rootPkg = readPackageJson(root);
  const clientPkg = readPackageJson(path.join(root, "client"));
  const frontendPkg = readPackageJson(path.join(root, "frontend"));
  const serverPkg = readPackageJson(path.join(root, "server"));
  const backendPkg = readPackageJson(path.join(root, "backend"));

  const allDeps = {
    ...(rootPkg?.dependencies ?? {}),
    ...(rootPkg?.devDependencies ?? {}),
    ...(clientPkg?.dependencies ?? {}),
    ...(clientPkg?.devDependencies ?? {}),
    ...(frontendPkg?.dependencies ?? {}),
    ...(frontendPkg?.devDependencies ?? {}),
    ...(serverPkg?.dependencies ?? {}),
    ...(serverPkg?.devDependencies ?? {}),
    ...(backendPkg?.dependencies ?? {}),
    ...(backendPkg?.devDependencies ?? {}),
  };

  const files = walkProjectFiles(root, { maxFiles: 400 });
  const stackSet = new Set();

  const hasDep = (name) => Boolean(allDeps[name]);
  const hasFile = (re) => files.some((f) => re.test(f));

  if (hasDep("next") || hasFile(/(^|\/)next\.config\.(js|mjs|cjs|ts)$/)) {
    stackSet.add("nextjs");
  }
  if (hasDep("react") || hasDep("react-dom") || hasFile(/\.(jsx|tsx)$/)) {
    stackSet.add("react-mern");
  }
  if (hasDep("vue") || hasDep("nuxt") || hasFile(/\.vue$/) || hasFile(/(^|\/)nuxt\.config\.(js|mjs|ts)$/)) {
    stackSet.add("vue");
  }
  if (
    hasDep("tailwindcss") ||
    hasDep("@tailwindcss/vite") ||
    hasDep("@tailwindcss/postcss") ||
    hasFile(/(^|\/)tailwind\.config\.(js|cjs|mjs|ts)$/)
  ) {
    stackSet.add("tailwind");
  }

  const hasBackend =
    hasDep("express") ||
    hasDep("mongoose") ||
    hasDep("mongodb") ||
    hasDep("fastify") ||
    hasFile(/(^|\/)(server|backend)\//);

  const hasHtml = hasFile(/\.html?$/i);
  if (
    stackSet.size === 0 ||
    (!stackSet.has("nextjs") && !stackSet.has("react-mern") && !stackSet.has("vue") && hasHtml)
  ) {
    stackSet.add("vanilla-web");
  }

  const hasTypeScript =
    hasDep("typescript") || hasFile(/(^|\/)tsconfig(\..+)?\.json$/) || hasFile(/\.tsx?$/);

  return {
    stacks: Array.from(stackSet),
    hasBackend,
    hasTypeScript,
    packageName: rootPkg?.name ?? path.basename(root),
    scripts: rootPkg?.scripts ?? {},
    hasPlaywrightDep: hasDep("playwright") || hasDep("@playwright/test"),
    hasAxeDep: hasDep("@axe-core/playwright") || hasDep("axe-core"),
    fileCount: files.length,
  };
}
