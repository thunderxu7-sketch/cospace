-- Existing runs have no recorded measurements. Leave their values unknown.
ALTER TABLE runs
  ADD COLUMN IF NOT EXISTS provider text,
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS ttft_ms integer,
  ADD COLUMN IF NOT EXISTS latency_ms integer,
  ADD COLUMN IF NOT EXISTS prompt_tokens integer,
  ADD COLUMN IF NOT EXISTS completion_tokens integer,
  ADD COLUMN IF NOT EXISTS estimated_cost_usd double precision,
  ADD COLUMN IF NOT EXISTS retry_count integer;

CREATE INDEX IF NOT EXISTS runs_workspace_created_at_idx
  ON runs (workspace_id, created_at DESC);
