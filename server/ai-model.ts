import { setTimeout as delay } from "node:timers/promises";

export type Provider = "Ollama" | "Groq";
export type ModelMessage = { role: "system" | "user"; content: string };

// Groq standard-tier USD per million tokens, including discounted cached input.
// https://console.groq.com/docs/model/openai/gpt-oss-20b
export function estimateCostUsd(
  provider: Provider,
  model: string,
  promptTokens: number | null,
  completionTokens: number | null,
  cachedTokens = 0,
): number | null {
  if (provider === "Ollama") return 0;
  if (
    model !== "openai/gpt-oss-20b" ||
    promptTokens === null ||
    completionTokens === null ||
    cachedTokens > promptTokens
  )
    return null;
  return (
    ((promptTokens - cachedTokens) * 17 +
      cachedTokens * 9 +
      completionTokens * 36) /
    100_000_000
  );
}

export class ModelCall {
  readonly startedAt = performance.now();
  ttftMs: number | null = null;
  promptTokens: number | null = null;
  completionTokens: number | null = null;
  cachedTokens = 0;
  retryCount = 0;

  constructor(
    readonly provider: Provider,
    readonly model: string,
  ) {}

  elapsedMs() {
    return Math.round(performance.now() - this.startedAt);
  }

  telemetry() {
    return {
      provider: this.provider,
      model: this.model,
      ttftMs: this.ttftMs,
      latencyMs: this.elapsedMs(),
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      retryCount: this.retryCount,
      estimatedCostUsd: estimateCostUsd(
        this.provider,
        this.model,
        this.promptTokens,
        this.completionTokens,
        this.cachedTokens,
      ),
    };
  }
}

export class RetryableHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number | null,
  ) {
    super(message);
  }
}

export function parseRetryAfterMs(header: string | null): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.ceil(Number(value) * 1000);
  if (!/[a-z]/i.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? Math.max(0, timestamp - Date.now())
    : null;
}

export async function withExponentialBackoff<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    signal?: AbortSignal;
    jitter?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<T> {
  const maxDelay = options.maxDelayMs ?? 6000;
  const sleep =
    options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await operation(attempt);
    } catch (error) {
      if (
        !(error instanceof RetryableHttpError) ||
        (error.status !== 429 && error.status < 500) ||
        attempt >= (options.maxRetries ?? 2)
      )
        throw error;
      const wait = error.retryAfterMs;
      // If the provider asks for more time than our retry budget, surface the error.
      if (wait !== null && wait > maxDelay) throw error;
      const jitter = (options.jitter ?? Math.random)();
      await sleep(
        wait ??
          Math.min(
            maxDelay,
            Math.round(
              (options.baseDelayMs ?? 600) *
                2 ** attempt *
                (0.75 + jitter * 0.5),
            ),
          ),
        options.signal,
      );
    }
  }
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

type ModelOptions = {
  apiKey?: string;
  structured: boolean;
  temperature: number;
  signal: AbortSignal;
  onText?: (text: string) => void;
};

export async function requestModel(
  call: ModelCall,
  messages: ModelMessage[],
  options: ModelOptions,
): Promise<string> {
  const { signal, structured, temperature } = options;
  let output = "";
  function append(text: string) {
    if (!text) return;
    if (output.length + text.length > 16_000)
      throw new Error("模型输出超过限制，请缩小任务。");
    output += text;
    options.onText?.(text);
  }
  if (call.provider === "Groq") {
    if (!options.apiKey) throw new Error("缺少环境变量 COSPACE_GROQ_API_KEY");
    await withExponentialBackoff(
      async (attempt) => {
        call.retryCount = attempt;
        const response = await fetch(
          "https://api.groq.com/openai/v1/chat/completions",
          {
            method: "POST",
            redirect: "error",
            signal,
            headers: {
              Authorization: "Bearer " + options.apiKey,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: call.model,
              messages,
              ...(structured
                ? { response_format: { type: "json_object" } }
                : {}),
              max_completion_tokens: 2000,
              temperature,
            }),
          },
        );
        if (!response.ok) {
          await response.body?.cancel();
          const message =
            response.status === 429
              ? "模型服务的额度或请求频率达到限制，请稍后重试。"
              : `模型服务暂时不可用（${response.status}），请稍后重试。`;
          throw new RetryableHttpError(
            message,
            response.status,
            parseRetryAfterMs(response.headers.get("retry-after")),
          );
        }
        const result = await response.json();
        call.promptTokens = tokenCount(result.usage?.prompt_tokens);
        call.completionTokens = tokenCount(result.usage?.completion_tokens);
        call.cachedTokens =
          tokenCount(result.usage?.prompt_tokens_details?.cached_tokens) ?? 0;
        const choice = result.choices?.[0];
        if (
          choice?.finish_reason !== "stop" ||
          typeof choice.message?.content !== "string"
        )
          throw new Error("模型未返回完整内容，请重试。");
        // This provider returns one buffered response; time to first token is unobserved.
        append(choice.message.content);
      },
      { maxDelayMs: 5000, signal },
    );
  } else {
    const response = await fetch(
      (process.env.OLLAMA_URL || "http://127.0.0.1:11434") + "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          model: call.model,
          stream: true,
          think: false,
          ...(structured ? { format: "json" } : {}),
          options: { temperature, num_predict: 1300, num_ctx: 8192 },
          messages,
        }),
      },
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`本地模型不可用（${response.status}），请检查 Ollama。`);
    }
    const reader = response.body
      .pipeThrough(new TextDecoderStream())
      .getReader();
    let buffer = "";
    let done = false;
    function consume(line: string) {
      if (!line.trim()) return;
      const event = JSON.parse(line);
      if (event.error) throw new Error(event.error);
      if (event.done === true) {
        done = true;
        call.promptTokens = tokenCount(event.prompt_eval_count);
        call.completionTokens = tokenCount(event.eval_count);
        if (event.done_reason && event.done_reason !== "stop")
          throw new Error("模型未返回完整内容，请重试。");
      }
      if (typeof event.message?.content === "string" && event.message.content) {
        call.ttftMs ??= call.elapsedMs();
        append(event.message.content);
      }
    }
    try {
      while (!done) {
        const chunk = await reader.read();
        if (chunk.done) {
          consume(buffer);
          break;
        }
        buffer += chunk.value;
        let i: number;
        while (!done && (i = buffer.indexOf("\n")) >= 0) {
          consume(buffer.slice(0, i));
          buffer = buffer.slice(i + 1);
        }
        if (buffer.length > 100_000)
          throw new Error("模型输出超过限制，请缩小任务。");
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    if (!done) throw new Error("模型连接提前结束，请重试。");
  }
  if (!output.trim()) throw new Error("模型没有返回内容，请重试。");
  return output;
}
