// A plain MIN sees overdue rows skipped by FOR UPDATE SKIP LOCKED.
// Poll those at a bounded rate, still allowing a local commit to wake us.
export function nextScanDelayMs(untilDueMs: number | null) {
  if (untilDueMs !== null && untilDueMs <= 0) return 500;
  // Rescan occasionally for commits made by another instance during deployment.
  return Math.min(untilDueMs ?? 600_000, 600_000);
}

export function databaseRetryDelayMs(previousMs: number) {
  return Math.min(5000, Math.max(250, previousMs * 2));
}
