import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "./secret-guard.mjs";

/**
 * ACE (Agentic Context Engineering, ICLR 2026) + Reflexion persistent memory store.
 *
 * 3-Tier Clean Architecture (separates Tool vs Seed Data vs Personal Brain vs Client Data):
 *   1. Seed baseline:  <kitDir>/memory/seed-playbook.json  (read-only, ships with repo)
 *   2. Personal brain: QA_MEMORY_DIR || ~/.frontend-qa/    (survives updates/re-clones, private syncable)
 *   3. Project brain:  <project>/.qa-memory/project-lessons.json (never leaks across clients)
 *
 * Reuse-First Self-Learning:
 *   - Checks exact dedupKey AND token-set Jaccard similarity (>= 0.55) against existing lessons
 *     (including seed knowledge!) so if the agent already knows something, it REUSES and
 *     reinforces the existing entry instead of duplicating bloat.
 *   - Immutable read snapshot at run start so parallel teams never cross-contaminate mid-run.
 *   - Secret redaction on every write and human/eval gating before playbook promotion.
 */

const ALLOWED_TYPES = new Set([
  "missed_bug",
  "false_positive",
  "fix_recipe",
  "failed_approach",
  "design_taste",
  "slop_pattern",
  "owner_decision",
]);

const STOPWORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "when", "use", "not", "are", "into", "your", "have", "can", "will", "you", "all", "its", "but", "only", "never", "always"]);

function readJsonFile(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // ignore corrupt/unreadable file and return fallback
  }
  return fallback;
}

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

export function resolvePersonalMemoryDir({ kitDir, memoryDir } = {}) {
  if (memoryDir) return path.resolve(memoryDir);
  if (process.env.QA_MEMORY_DIR) return path.resolve(process.env.QA_MEMORY_DIR);
  if (kitDir && path.basename(kitDir) !== "agents-kit") {
    // Respect explicit isolated test kitDir overrides
    const legacy = path.join(kitDir, "memory");
    return legacy;
  }
  return path.join(os.homedir(), ".frontend-qa");
}

export function getMemoryPaths({ kitDir, projectDir, memoryDir } = {}) {
  const personalDir = resolvePersonalMemoryDir({ kitDir, memoryDir });
  return {
    seedPath: kitDir ? path.join(kitDir, "memory", "seed-playbook.json") : null,
    personalDir,
    globalPath: path.join(personalDir, "playbook-deltas.json"),
    ownerPath: path.join(personalDir, "owner-profile.json"),
    projectPath: projectDir ? path.join(projectDir, ".qa-memory", "project-lessons.json") : null,
  };
}

function emptyStore(scope) {
  return { version: 1, scope, updatedAt: new Date().toISOString(), lessons: [] };
}

function normalizeKey(str) {
  return String(str ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 120);
}

function tokenize(str) {
  return new Set(
    normalizeKey(str)
      .split(" ")
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t))
  );
}

export function jaccardSimilarity(a, b) {
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection++;
  }
  return intersection / (setA.size + setB.size - intersection);
}

function makeLessonId(scope, ruleId, trigger) {
  const hash = crypto
    .createHash("sha256")
    .update(`${scope}|${ruleId}|${normalizeKey(trigger)}`)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();
  return `MEM-${hash}`;
}

/**
 * Finds an already-known lesson (exact or semantically similar) so agents REUSE
 * existing knowledge instead of creating duplicate entries.
 */
export function findSimilarLesson(lessons, candidate) {
  const candText = `${candidate.trigger || ""} ${candidate.lesson || ""}`;
  for (const existing of lessons ?? []) {
    if (existing.team !== candidate.team && existing.team !== "both" && candidate.team !== "both") continue;
    if (candidate.dedupKey && existing.dedupKey === candidate.dedupKey) return { match: existing, reason: "exact" };
    if (existing.ruleId === candidate.ruleId && existing.ruleId && existing.ruleId !== "GENERAL" && existing.type === candidate.type) {
      const sim = jaccardSimilarity(`${existing.trigger || ""} ${existing.lesson || ""}`, candText);
      if (sim >= 0.4) return { match: existing, reason: `similar-rule(${sim.toFixed(2)})` };
    }
    const sim = jaccardSimilarity(`${existing.trigger || ""} ${existing.lesson || ""}`, candText);
    if (sim >= 0.65) return { match: existing, reason: `similar-text(${sim.toFixed(2)})` };
  }
  return null;
}

export function recordLesson(storePath, rawLesson, { scope = "project", seedLessons = [] } = {}) {
  const store = readJsonFile(storePath, emptyStore(scope));
  if (!Array.isArray(store.lessons)) store.lessons = [];

  const type = ALLOWED_TYPES.has(rawLesson.type) ? rawLesson.type : "fix_recipe";
  const team = ["A", "B", "both"].includes(rawLesson.team) ? rawLesson.team : "A";
  const layer = ["layer0", "team-a", "team-b", "super"].includes(rawLesson.layer)
    ? rawLesson.layer
    : team === "B"
      ? "team-b"
      : "team-a";
  const stack = String(rawLesson.stack || "all").trim().toLowerCase();
  const role = String(rawLesson.role || "all").trim().toLowerCase();
  const ruleId = String(rawLesson.ruleId || "GENERAL").trim();
  const trigger = redactSecrets(String(rawLesson.trigger || "").trim()).slice(0, 220);
  const lessonText = redactSecrets(String(rawLesson.lesson || "").trim()).slice(0, 420);
  const evidence = redactSecrets(String(rawLesson.evidence || "").trim()).slice(0, 200);
  const source = redactSecrets(String(rawLesson.source || "").trim()).slice(0, 120);

  if (!lessonText) return { added: false, reason: "empty lesson text" };

  const dedupKey = `${team}|${layer}|${stack}|${type}|${ruleId}|${normalizeKey(trigger || lessonText)}`;
  const now = new Date().toISOString();
  const candidate = { dedupKey, team, layer, stack, type, ruleId, trigger, lesson: lessonText };

  // 1) Reuse existing entry in same store (exact or similar)
  const localHit = findSimilarLesson(store.lessons, candidate);
  if (localHit) {
    const existing = localHit.match;
    existing.helpfulCount = (existing.helpfulCount || 1) + (rawLesson.markHarmful ? 0 : 1);
    existing.harmfulCount = (existing.harmfulCount || 0) + (rawLesson.markHarmful ? 1 : 0);
    existing.lastUsed = now;
    if (evidence) existing.evidence = evidence;
    if (rawLesson.status === "verified") existing.status = "verified";
    store.updatedAt = now;
    writeJsonFile(storePath, store);
    return { added: false, updated: true, reusedExisting: true, matchReason: localHit.reason, lesson: existing };
  }

  // 2) Reuse existing verified seed rule instead of duplicating universal knowledge
  if (seedLessons.length && !rawLesson.forceNew) {
    const seedHit = findSimilarLesson(seedLessons, candidate);
    if (seedHit) {
      return { added: false, updated: false, reusedExisting: true, matchReason: `seed:${seedHit.reason}`, lesson: seedHit.match };
    }
  }

  const status = ["candidate", "verified", "rejected"].includes(rawLesson.status) ? rawLesson.status : "candidate";
  const entry = {
    id: rawLesson.id || makeLessonId(scope, ruleId, trigger || lessonText),
    dedupKey,
    scope,
    team,
    layer,
    stack,
    role,
    type,
    ruleId,
    trigger,
    lesson: lessonText,
    evidence,
    source,
    status,
    helpfulCount: rawLesson.markHarmful ? 0 : 1,
    harmfulCount: rawLesson.markHarmful ? 1 : 0,
    promoted: false,
    createdAt: now,
    lastUsed: now,
  };

  store.lessons.push(entry);
  store.updatedAt = now;
  writeJsonFile(storePath, store);
  return { added: true, updated: false, reusedExisting: false, lesson: entry };
}

/**
 * Loads an IMMUTABLE read-only snapshot combining Project > Personal > Seed
 * so parallel teams and layers never affect each other mid-run.
 */
export function snapshotMemories({ kitDir, projectDir, memoryDir } = {}) {
  const { seedPath, globalPath, projectPath, ownerPath } = getMemoryPaths({ kitDir, projectDir, memoryDir });
  const seedStore = seedPath ? readJsonFile(seedPath, emptyStore("seed")) : emptyStore("seed");
  const globalStore = readJsonFile(globalPath, emptyStore("global"));
  const projectStore = projectPath ? readJsonFile(projectPath, emptyStore("project")) : emptyStore("project");
  const ownerProfile = readJsonFile(ownerPath, {
    version: 1,
    rankings: [],
    designPreferences: [],
    updatedAt: null,
  });

  const seedLessons = (Array.isArray(seedStore.lessons) ? seedStore.lessons : []).map((l) => ({
    ...l,
    scope: "seed",
  }));

  const all = [
    ...(Array.isArray(projectStore.lessons) ? projectStore.lessons : []),
    ...(Array.isArray(globalStore.lessons) ? globalStore.lessons : []),
    ...seedLessons,
  ];

  return Object.freeze({
    capturedAt: new Date().toISOString(),
    seedCount: seedLessons.length,
    lessons: Object.freeze(all.map((l) => Object.freeze({ ...l }))),
    ownerProfile: Object.freeze({
      ...ownerProfile,
      designPreferences: Object.freeze([...(ownerProfile.designPreferences ?? [])]),
      rankings: Object.freeze([...(ownerProfile.rankings ?? [])]),
    }),
  });
}

/**
 * Retrieves top relevant lessons strictly scoped to one team + stack + role.
 * Precedence: project (+5) > personal global (+3) > seed baseline (+0).
 * Keeps prompt token cost tiny even when seed knowledge grows large!
 */
export function retrieveLessons(snapshot, { team = "A", role = "all", stacks = [], limit = 8 } = {}) {
  if (!snapshot?.lessons?.length) return [];
  const stackSet = new Set(["all", ...stacks.map((s) => String(s).toLowerCase())]);
  const roleNorm = String(role).toLowerCase();

  const eligible = snapshot.lessons.filter((l) => {
    if (l.status === "rejected") return false;
    if ((l.harmfulCount || 0) >= 2 && (l.harmfulCount || 0) > (l.helpfulCount || 0)) return false;

    const teamMatch = l.team === "both" || l.team === team;
    if (!teamMatch) return false;

    const stackMatch = stackSet.has(l.stack);
    if (!stackMatch) return false;

    const roleMatch = l.role === "all" || roleNorm === "all" || l.role === roleNorm || roleNorm.startsWith(l.role);
    if (!roleMatch) return false;

    if (l.status === "verified") return true;
    if (l.status === "candidate" && l.scope === "project" && l.type === "failed_approach") return true;
    return false;
  });

  eligible.sort((a, b) => {
    const scopeBonus = (s) => (s === "project" ? 5 : s === "global" ? 3 : 0);
    const stackBonus = (l) => (l.stack !== "all" ? 3 : 0);
    const roleBonus = (l) => (l.role !== "all" && roleNorm.startsWith(l.role) ? 2 : 0);
    const scoreA = scopeBonus(a.scope) + stackBonus(a) + roleBonus(a) + (a.status === "verified" ? 4 : 0) + (a.helpfulCount || 0) * 2 - (a.harmfulCount || 0) * 3;
    const scoreB = scopeBonus(b.scope) + stackBonus(b) + roleBonus(b) + (b.status === "verified" ? 4 : 0) + (b.helpfulCount || 0) * 2 - (b.harmfulCount || 0) * 3;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return String(b.lastUsed || "").localeCompare(String(a.lastUsed || ""));
  });

  return eligible.slice(0, limit);
}

export function renderMemoryBlock(lessons, ownerPreferences = [], maxChars = 1600) {
  const lines = [];
  for (const pref of ownerPreferences.slice(-5)) {
    lines.push(`- [OWNER PREF] ${redactSecrets(String(pref))}`);
  }
  for (const l of lessons) {
    const tag = `${l.type.toUpperCase()} | ${l.ruleId} | ${l.scope}`;
    lines.push(`- [${tag}] ${l.lesson}`);
  }
  if (!lines.length) return "";
  return lines.join("\n").slice(0, maxChars);
}

export function setLessonStatus(storePath, lessonId, status, { note = "" } = {}) {
  const store = readJsonFile(storePath, emptyStore("global"));
  const found = (store.lessons ?? []).find((l) => l.id === lessonId);
  if (!found) return { ok: false, reason: `Lesson ${lessonId} not found in ${storePath}` };
  found.status = status;
  found.lastUsed = new Date().toISOString();
  if (note) found.ownerNote = redactSecrets(note).slice(0, 200);
  if (status === "verified") found.helpfulCount = Math.max(1, found.helpfulCount || 1);
  if (status === "rejected") found.harmfulCount = (found.harmfulCount || 0) + 1;
  store.updatedAt = new Date().toISOString();
  writeJsonFile(storePath, store);
  return { ok: true, lesson: found };
}

export function markLessonPromoted(storePath, lessonId) {
  const store = readJsonFile(storePath, emptyStore("global"));
  const found = (store.lessons ?? []).find((l) => l.id === lessonId);
  if (!found) return { ok: false, reason: `Lesson ${lessonId} not found` };
  found.promoted = true;
  found.status = "verified";
  found.lastUsed = new Date().toISOString();
  store.updatedAt = new Date().toISOString();
  writeJsonFile(storePath, store);
  return { ok: true, lesson: found };
}

export function recordOwnerRanking(ownerPath, { runId, winner, teamATokens, teamBTokens, note = "" }) {
  const profile = readJsonFile(ownerPath, { version: 1, rankings: [], designPreferences: [], updatedAt: null });
  const now = new Date().toISOString();
  profile.rankings = Array.isArray(profile.rankings) ? profile.rankings : [];
  profile.rankings.push({
    time: now,
    runId: String(runId || ""),
    winner: String(winner).toUpperCase(),
    teamATokens: Number(teamATokens) || 0,
    teamBTokens: Number(teamBTokens) || 0,
    note: redactSecrets(String(note || "")).slice(0, 300),
  });
  if (profile.rankings.length > 100) profile.rankings = profile.rankings.slice(-100);
  profile.updatedAt = now;
  writeJsonFile(ownerPath, profile);
  return profile;
}

export function addOwnerDesignPreference(ownerPath, text) {
  const profile = readJsonFile(ownerPath, { version: 1, rankings: [], designPreferences: [], updatedAt: null });
  const cleaned = redactSecrets(String(text || "").trim()).slice(0, 260);
  if (!cleaned) return { ok: false, reason: "empty preference" };
  profile.designPreferences = Array.isArray(profile.designPreferences) ? profile.designPreferences : [];
  if (!profile.designPreferences.includes(cleaned)) {
    profile.designPreferences.push(cleaned);
  }
  profile.updatedAt = new Date().toISOString();
  writeJsonFile(ownerPath, profile);
  return { ok: true, profile };
}

export function pruneStaleLessons(storePath, { maxAgeDays = 60 } = {}) {
  const store = readJsonFile(storePath, emptyStore("global"));
  const cutoff = Date.now() - maxAgeDays * 86_400_000;
  const before = (store.lessons ?? []).length;
  store.lessons = (store.lessons ?? []).filter((l) => {
    if (l.status === "verified" || l.promoted) return true;
    const ts = Date.parse(l.lastUsed || l.createdAt || 0);
    return Number.isFinite(ts) && ts >= cutoff;
  });
  const removed = before - store.lessons.length;
  if (removed > 0) {
    store.updatedAt = new Date().toISOString();
    writeJsonFile(storePath, store);
  }
  return { before, after: store.lessons.length, removed };
}

export function getMemoryStats({ kitDir, projectDir, memoryDir } = {}) {
  const { seedPath, personalDir, globalPath, projectPath, ownerPath } = getMemoryPaths({ kitDir, projectDir, memoryDir });
  const seedLessons = seedPath ? readJsonFile(seedPath, emptyStore("seed")).lessons ?? [] : [];
  const globalLessons = readJsonFile(globalPath, emptyStore("global")).lessons ?? [];
  const projectLessons = projectPath ? readJsonFile(projectPath, emptyStore("project")).lessons ?? [] : [];
  const owner = readJsonFile(ownerPath, { rankings: [], designPreferences: [] });

  const tally = (list) => ({
    total: list.length,
    verified: list.filter((l) => l.status === "verified").length,
    candidate: list.filter((l) => l.status === "candidate").length,
    rejected: list.filter((l) => l.status === "rejected").length,
    promoted: list.filter((l) => l.promoted).length,
    teamA: list.filter((l) => l.team === "A").length,
    teamB: list.filter((l) => l.team === "B").length,
  });

  return {
    personalDir,
    seed: tally(seedLessons),
    personal: tally(globalLessons),
    project: tally(projectLessons),
    ownerRankings: (owner.rankings ?? []).length,
    ownerDesignPrefs: (owner.designPreferences ?? []).length,
  };
}
