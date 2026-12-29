import test from "node:test";
import assert from "node:assert/strict";
import { createTokenLedger, extractUsageFromOutput } from "../lib/token-tracker.mjs";

test("extractUsageFromOutput parses exact Claude, Codex, agy, and Gemini schemas", () => {
  const claudeRaw = JSON.stringify({
    result: '{"agent":"hunter","summary":"ok","tickets":[]}',
    total_cost_usd: 0.0123,
    usage: { input_tokens: 100, cache_creation_input_tokens: 50, cache_read_input_tokens: 350, output_tokens: 80 },
  });
  const c = extractUsageFromOutput({ adapter: "claude", raw: claudeRaw });
  assert.equal(c.source, "exact");
  assert.equal(c.inputTokens, 500);
  assert.equal(c.cachedTokens, 350);
  assert.equal(c.outputTokens, 80);
  assert.equal(c.totalTokens, 580);
  assert.equal(c.costUsd, 0.0123);

  // Codex: input_tokens ALREADY includes cached_input_tokens
  const codexRaw = [
    JSON.stringify({ type: "thread.started" }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, output_tokens: 120, reasoning_output_tokens: 40 } }),
  ].join("\n");
  const x = extractUsageFromOutput({ adapter: "codex", raw: codexRaw });
  assert.equal(x.source, "exact");
  assert.equal(x.inputTokens, 1000);
  assert.equal(x.cachedTokens, 600);
  assert.equal(x.thinkingTokens, 40);
  assert.equal(x.totalTokens, 1120);

  const agyRaw = JSON.stringify({
    status: "SUCCESS",
    response: "{}",
    usage: { input_tokens: 900, cache_read_tokens: 700, output_tokens: 150, thinking_tokens: 110, total_tokens: 1050 },
  });
  const a = extractUsageFromOutput({ adapter: "agy", raw: agyRaw });
  assert.equal(a.source, "exact");
  assert.equal(a.thinkingTokens, 110);
  assert.equal(a.totalTokens, 1050);

  const geminiRaw = JSON.stringify({
    response: "{}",
    stats: { models: { "gemini-pro": { tokens: { prompt: 400, candidates: 60, cached: 100, total: 460 } } } },
  });
  const g = extractUsageFromOutput({ adapter: "gemini", raw: geminiRaw });
  assert.equal(g.source, "exact");
  assert.equal(g.inputTokens, 400);
  assert.equal(g.totalTokens, 460);
});

test("extractUsageFromOutput falls back to labeled estimate and ledger enforces budget", () => {
  const est = extractUsageFromOutput({ adapter: "custom", raw: "12345678", promptText: "123456789012" });
  assert.equal(est.source, "estimated");
  assert.equal(est.inputTokens, 3);
  assert.equal(est.outputTokens, 2);

  const ledger = createTokenLedger({ maxTokens: 500 });
  ledger.record({ team: "A", role: "hunter", adapter: "claude", usage: { inputTokens: 300, outputTokens: 100, cachedTokens: 150, thinkingTokens: 0, totalTokens: 400, costUsd: null, source: "exact" } });
  assert.equal(ledger.checkBudget().ok, true);
  ledger.record({ team: "B", role: "b1", adapter: "agy", usage: { inputTokens: 200, outputTokens: 50, cachedTokens: 0, thinkingTokens: 0, totalTokens: 250, costUsd: null, source: "exact" } });
  assert.equal(ledger.checkBudget().ok, false);
  assert.equal(ledger.forTeam("A").cacheHitPct, 50);
  assert.equal(ledger.forTeam("B").totalTokens, 250);
});
