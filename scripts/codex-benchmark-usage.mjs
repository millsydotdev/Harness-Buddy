// Codex exec --json emits turn.completed with cumulative usage for a completed turn.
// This one-prompt benchmark expects one completed turn. Fail closed on ambiguous,
// unfamiliar or truncated streams rather than estimating from prompt/output bytes.
export function codexBenchmarkUsage(stdout, status) {
  const unknown = { inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, usageSource: 'unavailable' };
  if (status !== 0 || typeof stdout !== 'string') return unknown;
  try {
    const turns = stdout.split('\n').filter(line => line.trim()).map(line => JSON.parse(line))
      .filter(event => event?.type === 'turn.completed');
    if (turns.length !== 1) return unknown;
    const usage = turns[0]?.usage;
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const inputTokens = count(usage?.input_tokens);
    const outputTokens = count(usage?.output_tokens);
    const cacheReadTokens = count(usage?.cached_input_tokens);
    if (inputTokens === null || outputTokens === null || (cacheReadTokens !== null && cacheReadTokens > inputTokens)) return unknown;
    // Cached reads are a subset of input; never add cache counters to total.
    // Older or unsupported streams can omit the cache-write counter.
    const cacheWriteTokens = count(usage?.cache_write_input_tokens);
    return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, usageSource: 'codex-cli-json' };
  } catch { return unknown; }
}
