/**
 * Exact, cache-aware token ledger for multi-CLI agent runs.
 * Verified output schemas:
 * - claude:  .usage.{input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens}, .total_cost_usd
 * - codex:   JSONL turn.completed.{usage.{input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens}}
 * - agy:     .usage.{input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens}
 * - gemini:  .stats.models[*].tokens.{prompt, candidates, cached, thoughts, total}
 * - api:     usage.{prompt_tokens, completion_tokens, total_tokens}
 */

export function estimateTokens(text) {
  const str = typeof text === "string" ? text : JSON.stringify(text ?? "");
  return Math.max(0, Math.ceil(str.length / 4));
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

export function extractUsageFromOutput({ adapter, raw, promptText = "", apiUsage = null, mockUsage = null }) {
  if (mockUsage && typeof mockUsage === "object") {
    const inputTokens = toNum(mockUsage.inputTokens ?? mockUsage.input_tokens);
    const outputTokens = toNum(mockUsage.outputTokens ?? mockUsage.output_tokens);
    const cachedTokens = toNum(mockUsage.cachedTokens ?? mockUsage.cached_tokens);
    const thinkingTokens = toNum(mockUsage.thinkingTokens ?? mockUsage.thinking_tokens);
    const totalTokens = toNum(mockUsage.totalTokens ?? mockUsage.total_tokens) || inputTokens + outputTokens;
    return {
      inputTokens,
      outputTokens,
      cachedTokens,
      thinkingTokens,
      totalTokens,
      costUsd: typeof mockUsage.costUsd === "number" ? mockUsage.costUsd : null,
      source: "exact",
    };
  }

  if (adapter === "api" && apiUsage && typeof apiUsage === "object") {
    const inputTokens = toNum(apiUsage.prompt_tokens ?? apiUsage.input_tokens);
    const outputTokens = toNum(apiUsage.completion_tokens ?? apiUsage.output_tokens);
    const cachedTokens = toNum(apiUsage.prompt_tokens_details?.cached_tokens);
    const totalTokens = toNum(apiUsage.total_tokens) || inputTokens + outputTokens;
    return { inputTokens, outputTokens, cachedTokens, thinkingTokens: 0, totalTokens, costUsd: null, source: "exact" };
  }

  const text = typeof raw === "string" ? raw.trim() : JSON.stringify(raw ?? "");

  if (adapter === "codex" && text) {
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let thinkingTokens = 0;
    let found = false;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const evt = JSON.parse(trimmed);
        if (evt?.type === "turn.completed" && evt.usage) {
          found = true;
          // Per OpenAI Codex docs: input_tokens ALREADY includes cached_input_tokens
          inputTokens += toNum(evt.usage.input_tokens);
          cachedTokens += toNum(evt.usage.cached_input_tokens);
          outputTokens += toNum(evt.usage.output_tokens);
          thinkingTokens += toNum(evt.usage.reasoning_output_tokens);
        }
      } catch {
        // skip non-JSON lines
      }
    }
    if (found) {
      return {
        inputTokens,
        outputTokens,
        cachedTokens,
        thinkingTokens,
        totalTokens: inputTokens + outputTokens,
        costUsd: null,
        source: "exact",
      };
    }
  }

  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);

      if (adapter === "claude" && obj?.usage) {
        const uncached = toNum(obj.usage.input_tokens);
        const cacheCreate = toNum(obj.usage.cache_creation_input_tokens);
        const cacheRead = toNum(obj.usage.cache_read_input_tokens);
        const inputTokens = uncached + cacheCreate + cacheRead;
        const outputTokens = toNum(obj.usage.output_tokens);
        return {
          inputTokens,
          outputTokens,
          cachedTokens: cacheRead,
          thinkingTokens: 0,
          totalTokens: inputTokens + outputTokens,
          costUsd: typeof obj.total_cost_usd === "number" ? Number(obj.total_cost_usd.toFixed(6)) : null,
          source: "exact",
        };
      }

      if (adapter === "agy" && obj?.usage) {
        const inputTokens = toNum(obj.usage.input_tokens);
        const cachedTokens = toNum(obj.usage.cache_read_tokens);
        const outputTokens = toNum(obj.usage.output_tokens);
        const thinkingTokens = toNum(obj.usage.thinking_tokens);
        const totalTokens = toNum(obj.usage.total_tokens) || inputTokens + outputTokens;
        return { inputTokens, outputTokens, cachedTokens, thinkingTokens, totalTokens, costUsd: null, source: "exact" };
      }

      if (adapter === "gemini" && obj?.stats?.models && typeof obj.stats.models === "object") {
        let inputTokens = 0;
        let outputTokens = 0;
        let cachedTokens = 0;
        let thinkingTokens = 0;
        let totalTokens = 0;
        for (const m of Object.values(obj.stats.models)) {
          const t = m?.tokens;
          if (!t) continue;
          inputTokens += toNum(t.prompt ?? t.input);
          outputTokens += toNum(t.candidates ?? t.output);
          cachedTokens += toNum(t.cached);
          thinkingTokens += toNum(t.thoughts ?? t.thinking);
          totalTokens += toNum(t.total);
        }
        return {
          inputTokens,
          outputTokens,
          cachedTokens,
          thinkingTokens,
          totalTokens: totalTokens || inputTokens + outputTokens,
          costUsd: null,
          source: "exact",
        };
      }
    } catch {
      // fall through to estimate
    }
  }

  const inputTokens = estimateTokens(promptText);
  const outputTokens = estimateTokens(text);
  return {
    inputTokens,
    outputTokens,
    cachedTokens: 0,
    thinkingTokens: 0,
    totalTokens: inputTokens + outputTokens,
    costUsd: null,
    source: "estimated",
  };
}

export function createTokenLedger({ maxTokens = null } = {}) {
  const entries = [];

  function summarize(filterFn = () => true) {
    const subset = entries.filter(filterFn);
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedTokens = 0;
    let thinkingTokens = 0;
    let totalTokens = 0;
    let costUsd = 0;
    let hasCost = false;
    let exactCalls = 0;
    let estimatedCalls = 0;

    for (const e of subset) {
      inputTokens += e.inputTokens;
      outputTokens += e.outputTokens;
      cachedTokens += e.cachedTokens;
      thinkingTokens += e.thinkingTokens;
      totalTokens += e.totalTokens;
      if (typeof e.costUsd === "number") {
        costUsd += e.costUsd;
        hasCost = true;
      }
      if (e.source === "exact") exactCalls++;
      else estimatedCalls++;
    }

    const cacheHitPct = inputTokens > 0 ? Number(((cachedTokens / inputTokens) * 100).toFixed(1)) : 0;
    const source =
      subset.length === 0 ? "none" : estimatedCalls === 0 ? "exact" : exactCalls === 0 ? "estimated" : "mixed";

    return {
      calls: subset.length,
      inputTokens,
      outputTokens,
      cachedTokens,
      thinkingTokens,
      totalTokens,
      cacheHitPct,
      costUsd: hasCost ? Number(costUsd.toFixed(6)) : null,
      source,
    };
  }

  return {
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : null,
    record({ team, role, adapter, attempt = 1, durationMs = 0, usage }) {
      const entry = {
        time: new Date().toISOString(),
        team,
        role,
        adapter,
        attempt,
        durationMs,
        ...usage,
      };
      entries.push(entry);
      return entry;
    },
    checkBudget() {
      if (!this.maxTokens) return { ok: true, used: summarize().totalTokens, limit: null };
      const used = summarize().totalTokens;
      return {
        ok: used <= this.maxTokens,
        used,
        limit: this.maxTokens,
      };
    },
    forTeam(team) {
      return summarize((e) => e.team === team);
    },
    totals() {
      return summarize();
    },
    snapshot() {
      return {
        maxTokens: this.maxTokens,
        totals: summarize(),
        byTeam: {
          A: summarize((e) => e.team === "A"),
          B: summarize((e) => e.team === "B"),
          super: summarize((e) => e.team === "super"),
        },
        entries: [...entries],
      };
    },
  };
}
