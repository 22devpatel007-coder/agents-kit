import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "./secret-guard.mjs";

/**
 * ACE (Agentic Context Engineering, ICLR 2026) + Reflexion persistent memory store.
 *
 * Design guarantees:
 * - Incremental structured deltas (NEVER monolithic prompt rewrites -> prevents Context Collapse).
 * - Strict scoping by `team` ("A" | "B" | "both"), `layer` ("layer0" | "team-a" | "team-b" | "super"),
 *   and `scope` ("global" | "project") so Team A and Team B never cross-pollute each other.
 * - Immutable read snapshot at run start so parallel teams see a consistent baseline.
 * - Secret redaction on every write, dedup by normalized trigger, helpful/harmful tracking,
 *   and human/eval gating before global playbook promotion.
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

export function getMemoryPaths({ kitDir, projectDir }) {
  return {
    globalPath: path.join(kitDir, "memory", "playbook-deltas.json"),
    ownerPath: path.join(kitDir, "memory", "owner-profile.json"),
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

function makeLessonId(scope, ruleId, trigger) {
  const hash = crypto.createHash("sha256").update(`${scope}|${ruleId}|${normalizeKey(trigger)}`).digest("hex").slice(0, 8).toUpperCase();
  return `MEM-${hash}`;
}

export function recordLesson(storePath, rawLesson, { scope = "project" } = {}) {
  const store = readJsonFile(storePath, emptyStore(scope));
  if (!Array.isArray(store.lessons)) store.lessons = [];

  const type = ALLOWED_TYPES.has(rawLesson.type) ? rawLesson.type : "fix_recipe";
  const team = ["A", "B", "both"].includes(rawLesson.team) ? rawLesson.team : "A";
  const layer = ["layer0", "team-a", "team-b", "super"].includes(rawLesson.layer) ? rawLesson.layer : team === "B" ? "team-b" : "team-a";
  const stack = String(rawLesson.stack || "all").trim().toLowerCase();
  const role = String(rawLesson.role || "all").trim().toLowerCase();
  const ruleId = String(rawLesson.ruleId || "GENERAL").trim();
  const trigger = redactSecrets(String(rawLesson.trigger || "").trim()).slice(0, 220);
  const lessonText = redactSecrets(String(rawLesson.lesson || "").trim()).slice(0, 420);
  const evidence = redactSecrets(String(rawLesson.evidence || "").trim()).slice(0, 200);

  if (!lessonText) return { added: false, reason: "empty lesson text" };

  const dedupKey = `${team}|${layer}|${stack}|${type}|${ruleId}|${normalizeKey(trigger || lessonText)}`;
  const now = new Date().toISOString();

  const existing = store.lessons.find((l) => l.dedupKey === dedupKey);
  if (existing) {
    existing.helpfulCount = (existing.helpfulCount || 1) + (rawLesson.markHarmful ? 0 : 1);
    existing.harmfulCount = (existing.harmfulCount || 0) + (rawLesson.markHarmful ? 1 : 0);
    existing.lastUsed = now;
    if (evidence) existing.evidence = evidence;
    if (rawLesson.status === "verified") existing.status = "verified";
    store.updatedAt = now;
    writeJsonFile(storePath, store);
    return { added: false, updated: true, lesson: existing };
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
  return { added: true, updated: false, lesson: entry };
}

/**
 * Loads an IMMUTABLE read-only snapshot of memories at run start so parallel
 * teams and layers cannot affect each other during execution.
 */
export function snapshotMemories({ kitDir, projectDir }) {
  const { globalPath, projectPath, ownerPath } = getMemoryPaths({ kitDir, projectDir });
  const globalStore = readJsonFile(globalPath, emptyStore("global"));
  const projectStore = projectPath ? readJsonFile(projectPath, emptyStore("project")) : emptyStore("project");
  const ownerProfile = readJsonFile(ownerPath, {
    version: 1,
    rankings: [],
    designPreferences: [],
    updatedAt: null,
  });

  const all = [
    ...(Array.isArray(projectStore.lessons) ? projectStore.lessons : []),
    ...(Array.isArray(globalStore.lessons) ? globalStore.lessons : []),
  ];

  return Object.freeze({
    capturedAt: new Date().toISOString(),
    lessons: Object.freeze(all.map((l) => Object.freeze({ ...l }))),
    ownerProfile: Object.freeze({
      ...ownerProfile,
      designPreferences: Object.freeze([...(ownerProfile.designPreferences ?? [])]),
      rankings: Object.freeze([...(ownerProfile.rankings ?? [])]),
    }),
  });
}

/**
 * Retrieves top relevant lessons strictly scoped to one team + layer + stack + role.
 * Never injects unverified candidates (except same-project `failed_approach` so an
 * agent does not repeat an edit that already deterministically rolled back).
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

    // Strict gating: only verified lessons enter prompts, EXCEPT deterministic per-project failed_approach
    if (l.status === "verified") return true;
    if (l.status === "candidate" && l.scope === "project" && l.type === "failed_approach") return true;
    return false;
  });

  eligible.sort((a, b) => {
    const scoreA = (a.scope === "project" ? 3 : 0) + (a.status === "verified" ? 4 : 0) + (a.helpfulCount || 0) * 2 - (a.harmfulCount || 0) * 3;
    const scoreB = (b.scope === "project" ? 3 : 0) + (b.status === "verified" ? 4 : 0) + (b.helpfulCount || 0) * 2 - (b.harmfulCount || 0) * 3;
    if (scoreB !== scoreA) return scoreB - scoreA;
    return String(b.lastUsed || "").localeCompare(String(a.lastUsed || ""));
  });

  return eligible.slice(0, limit);
}

export function renderMemoryBlock(lessons, ownerPreferences = [], maxChars = 1500) {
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
  const profile = readJsonFile(ownerPath, {
    version: 1,
    rankings: [],
    designPreferences: [],
    updatedAt: null,
  });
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

export function getMemoryStats({ kitDir, projectDir }) {
  const { globalPath, projectPath, ownerPath } = getMemoryPaths({ kitDir, projectDir });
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
    global: tally(globalLessons),
    project: tally(projectLessons),
    ownerRankings: (owner.rankings ?? []).length,
    ownerDesignPrefs: (owner.designPreferences ?? []).length,
  };
}
