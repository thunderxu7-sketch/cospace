import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ModelCall,
  requestModel,
  estimateCostUsd,
  parseRetryAfterMs,
  RetryableHttpError,
  withExponentialBackoff,
} from "../../server/ai-model";
import { percentile } from "../../server/ai-telemetry";
import { validateScheduleProposal } from "../../server/domain";

afterEach(() => vi.unstubAllGlobals());
describe("AI telemetry cost, percentiles, and metrics aggregation", () => {
  it("estimates zero cost for Ollama and token-based USD for Groq", () => {
    expect(estimateCostUsd("Ollama", "qwen3:14b", 1000, 500)).toBe(0);
    expect(estimateCostUsd("Groq", "openai/gpt-oss-20b", 100_000, 20_000)).toBe(
      0.0242,
    );
  });

  it("computes P50/P95 percentiles accurately", () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([100, 200, 300, 400, 500], 50)).toBe(300);
    expect(percentile([100, 200, 300, 400, 500], 95)).toBe(500);
  });

  it("retains tiny estimates and distinguishes missing usage, negotiated rates and cached input", () => {
    expect(estimateCostUsd("Groq", "openai/gpt-oss-20b", 1, 0)).toBe(
      0.00000017,
    );
    expect(estimateCostUsd("Groq", "openai/gpt-oss-20b", 100, 0, 100)).toBe(
      0.000009,
    );
    expect(estimateCostUsd("Groq", "openai/gpt-oss-20b", null, 0)).toBeNull();
    expect(estimateCostUsd("Groq", "enterprise-model", 100, 20)).toBeNull();
  });
});

describe("online and offline model transport", () => {
  const options = {
    structured: true,
    temperature: 0,
    apiKey: "test-only",
    signal: new AbortController().signal,
  };
  it("records retries and usage even for a truncated buffered response, leaving TTFT unobserved", async () => {
    const call = new ModelCall("Groq", "openai/gpt-oss-20b");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "retry-after": "0" } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            { finish_reason: "length", message: { content: "partial" } },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 50,
            prompt_tokens_details: { cached_tokens: 40 },
          },
        }),
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(requestModel(call, [], options)).rejects.toThrow("完整");
    expect(call.telemetry()).toMatchObject({
      ttftMs: null,
      retryCount: 1,
      promptTokens: 100,
      completionTokens: 50,
      estimatedCostUsd: 0.0000318,
    });
  });
  it("keeps the actual retry count at exhaustion and respects long Retry-After", async () => {
    const call = new ModelCall("Groq", "unknown");
    const fetcher = vi.fn(
      async () =>
        new Response(null, { status: 503, headers: { "retry-after": "0" } }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(requestModel(call, [], options)).rejects.toThrow("503");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(call.telemetry()).toMatchObject({
      retryCount: 2,
      ttftMs: null,
      estimatedCostUsd: null,
    });
    const sleep = vi.fn();
    await expect(
      withExponentialBackoff(
        async () => {
          throw new RetryableHttpError("rate limit", 429, 60_000);
        },
        { sleep },
      ),
    ).rejects.toThrow("rate limit");
    expect(sleep).not.toHaveBeenCalled();
  });
  it("parses a final Ollama record without a newline and rejects an unfinished stream", async () => {
    const partial = JSON.stringify({ message: { content: "中文" } });
    const finish = JSON.stringify({
      done: true,
      prompt_eval_count: 9,
      eval_count: 3,
    });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(partial + "\n" + finish))
        .mockResolvedValueOnce(new Response(partial))
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              done: true,
              done_reason: "length",
              eval_count: 20,
            }),
          ),
        ),
    );
    const call = new ModelCall("Ollama", "qwen");
    await expect(requestModel(call, [], options)).resolves.toBe("中文");
    expect(call.telemetry()).toMatchObject({
      ttftMs: expect.any(Number),
      promptTokens: 9,
      completionTokens: 3,
      estimatedCostUsd: 0,
    });
    await expect(
      requestModel(new ModelCall("Ollama", "qwen"), [], options),
    ).rejects.toThrow("提前结束");
    await expect(
      requestModel(new ModelCall("Ollama", "qwen"), [], options),
    ).rejects.toThrow("完整");
  });
});

describe("Groq exponential backoff retry helper", () => {
  it("retries 429 and 503 up to maxRetries and succeeds", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    let calls = 0;
    const result = await withExponentialBackoff(
      async () => {
        calls += 1;
        if (calls === 1) throw new RetryableHttpError("rate limit", 429, 1200);
        if (calls === 2) throw new RetryableHttpError("unavailable", 503, null);
        return "ok";
      },
      { maxRetries: 2, baseDelayMs: 500, jitter: () => 0.5, sleep },
    );

    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(sleep).toHaveBeenNthCalledWith(1, 1200, undefined);
    expect(sleep).toHaveBeenNthCalledWith(2, 1000, undefined);
  });

  it("does not retry non-retryable errors or aborted signals", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    await expect(
      withExponentialBackoff(
        async () => {
          throw new Error("bad request");
        },
        { maxRetries: 2, sleep },
      ),
    ).rejects.toThrow("bad request");
    expect(sleep).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const operation = vi.fn();
    await expect(
      withExponentialBackoff(operation, { signal: controller.signal, sleep }),
    ).rejects.toThrow("cancelled");
    expect(operation).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("parses Retry-After header without shortening the provider delay", () => {
    expect(parseRetryAfterMs("2")).toBe(2000);
    expect(parseRetryAfterMs("60")).toBe(60000);
    expect(parseRetryAfterMs("-1")).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
  });
});

describe("schedule proposal overlap guard", () => {
  const tasks = [
    {
      id: "t1",
      title: "Task 1",
      assignee: "lin",
      version: 1,
      start_at: null,
      end_at: null,
    },
    {
      id: "t2",
      title: "Task 2",
      assignee: "lin",
      version: 1,
      start_at: null,
      end_at: null,
    },
    {
      id: "t3",
      title: "Existing scheduled",
      assignee: "lin",
      version: 2,
      start_at: "2026-11-23T14:00:00+08:00",
      end_at: "2026-11-23T15:00:00+08:00",
    },
    {
      id: "t4",
      title: "Other owner",
      assignee: "chen",
      version: 1,
      start_at: null,
      end_at: null,
    },
  ];

  it("accepts non-overlapping slots and same-time slots for different assignees", () => {
    const validated = validateScheduleProposal(
      [
        {
          id: "t1",
          start_at: "2026-11-23T09:00:00+08:00",
          end_at: "2026-11-23T10:00:00+08:00",
        },
        {
          id: "t2",
          start_at: "2026-11-23T10:00:00+08:00",
          end_at: "2026-11-23T11:00:00+08:00",
        },
        {
          id: "t4",
          start_at: "2026-11-23T09:00:00+08:00",
          end_at: "2026-11-23T10:00:00+08:00",
        },
      ],
      tasks,
    );
    expect(validated).toHaveLength(3);
  });

  it("rejects overlapping slots within the proposed batch for the same assignee", () => {
    expect(() =>
      validateScheduleProposal(
        [
          {
            id: "t1",
            start_at: "2026-11-23T09:00:00+08:00",
            end_at: "2026-11-23T10:30:00+08:00",
          },
          {
            id: "t2",
            start_at: "2026-11-23T10:00:00+08:00",
            end_at: "2026-11-23T11:00:00+08:00",
          },
        ],
        tasks,
      ),
    ).toThrow("同一成员的时间冲突");
  });

  it("rejects overlap against an existing scheduled task of the same assignee", () => {
    expect(() =>
      validateScheduleProposal(
        [
          {
            id: "t1",
            start_at: "2026-11-23T14:30:00+08:00",
            end_at: "2026-11-23T15:30:00+08:00",
          },
        ],
        tasks,
      ),
    ).toThrow("同一成员的时间冲突");
  });
});
