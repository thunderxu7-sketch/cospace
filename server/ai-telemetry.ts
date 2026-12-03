import type { Pool } from "pg";

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[index]);
}

export interface MetricBucket {
  totalRuns: number;
  readyRuns: number;
  appliedRuns: number;
  rejectedRuns: number;
  undoneRuns: number;
  failedRuns: number;
  cancelledRuns: number;
  errorRate: number;
  acceptRate: number | null;
  undoRate: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;
  totalPromptTokens: number | null;
  totalCompletionTokens: number | null;
  totalEstimatedCostUsd: number | null;
  knownEstimatedCostUsd: number;
  costedRuns: number;
  totalRetries: number | null;
}

type BucketRow = Omit<MetricBucket, "errorRate" | "acceptRate" | "undoRate"> & {
  kind: number;
  name: string;
};

export async function readMetrics(db: Pool, workspaceId: string, days: number) {
  // Return only the aggregate rows to the API process, even for a 90-day window.
  const { rows } = await db.query<BucketRow>(
    `
    SELECT grouping(mode, provider) AS kind, coalesce(mode, provider, 'unknown') AS name,
      count(*)::int AS "totalRuns",
      (count(*) FILTER (WHERE status='ready'))::int AS "readyRuns",
      (count(*) FILTER (WHERE status='applied'))::int AS "appliedRuns",
      (count(*) FILTER (WHERE status='rejected'))::int AS "rejectedRuns",
      (count(*) FILTER (WHERE status='undone'))::int AS "undoneRuns",
      (count(*) FILTER (WHERE status='failed'))::int AS "failedRuns",
      (count(*) FILTER (WHERE status='cancelled'))::int AS "cancelledRuns",
      percentile_disc(0.5) WITHIN GROUP (ORDER BY latency_ms) AS "p50LatencyMs",
      percentile_disc(0.95) WITHIN GROUP (ORDER BY latency_ms) AS "p95LatencyMs",
      percentile_disc(0.5) WITHIN GROUP (ORDER BY ttft_ms) AS "p50TtftMs",
      percentile_disc(0.95) WITHIN GROUP (ORDER BY ttft_ms) AS "p95TtftMs",
      CASE WHEN count(prompt_tokens)=count(*) THEN coalesce(sum(prompt_tokens),0)::float8 END AS "totalPromptTokens",
      CASE WHEN count(completion_tokens)=count(*) THEN coalesce(sum(completion_tokens),0)::float8 END AS "totalCompletionTokens",
      CASE WHEN count(estimated_cost_usd)=count(*) THEN coalesce(sum(estimated_cost_usd),0) END AS "totalEstimatedCostUsd",
      coalesce(sum(estimated_cost_usd),0) AS "knownEstimatedCostUsd",
      count(estimated_cost_usd)::int AS "costedRuns",
      CASE WHEN count(retry_count)=count(*) AND count(latency_ms)=count(*) THEN coalesce(sum(retry_count),0)::float8 END AS "totalRetries"
    FROM runs WHERE workspace_id=$1 AND created_at BETWEEN now() - make_interval(days => $2) AND now()
    GROUP BY GROUPING SETS ((), (mode), (provider))
  `,
    [workspaceId, days],
  );
  const modes = new Map<string, MetricBucket>();
  const providers = new Map<string, MetricBucket>();
  let summary: MetricBucket | undefined;
  for (const { kind, name, ...counts } of rows) {
    const applied = counts.appliedRuns + counts.undoneRuns;
    const decided = applied + counts.rejectedRuns;
    const bucket = {
      ...counts,
      errorRate: counts.totalRuns
        ? Number((counts.failedRuns / counts.totalRuns).toFixed(4))
        : 0,
      acceptRate: decided ? Number((applied / decided).toFixed(4)) : null,
      undoRate: applied
        ? Number((counts.undoneRuns / applied).toFixed(4))
        : null,
    };
    if (kind === 3) summary = bucket;
    else if (kind === 1) modes.set(name, bucket);
    else providers.set(name, bucket);
  }
  if (!summary) throw new Error("Missing AI metrics aggregate");
  return {
    summary,
    byMode: Object.fromEntries(modes),
    byProvider: Object.fromEntries(providers),
  };
}

export function toPrometheusMetrics({
  byMode,
}: Pick<Awaited<ReturnType<typeof readMetrics>>, "byMode">) {
  const series = [
    ["runs", "totalRuns"],
    ["runs_failed", "failedRuns"],
    ["runs_applied", "appliedRuns"],
    ["runs_undone", "undoneRuns"],
    ["latency_p95_ms", "p95LatencyMs"],
    ["estimated_cost_usd", "totalEstimatedCostUsd"],
    ["known_estimated_cost_usd", "knownEstimatedCostUsd"],
    ["costed_runs", "costedRuns"],
  ] as const;
  const lines: string[] = [];
  for (const [name, field] of series) {
    const metric = "cospace_ai_" + name;
    lines.push(`# TYPE ${metric} gauge`);
    for (const [mode, bucket] of Object.entries(byMode)) {
      const label = mode
        .replaceAll("\\", "\\\\")
        .replaceAll("\n", "\\n")
        .replaceAll('"', '\\"');
      if (bucket[field] !== null)
        lines.push(`${metric}{mode="${label}"} ${bucket[field]}`);
    }
  }
  return lines.join("\n") + "\n";
}
