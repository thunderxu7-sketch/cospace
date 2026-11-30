import { afterEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, readJsonBody } from "../../src/lib/api";

describe("api client error handling and workspace headers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("handles non-JSON proxy error pages without throwing SyntaxError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html><body>502 Bad Gateway</body></html>", {
          status: 502,
          headers: { "Content-Type": "text/html" },
        }),
      ),
    );

    await expect(api("/workspace")).rejects.toMatchObject({
      name: "Error",
      status: 502,
      message: "服务暂时不可用（502），请稍后重试",
    });
  });

  it("preserves structured API error details and forwards X-CoSpace-Workspace", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: "任务已由其他人修改，已获取最新内容。",
          current: { id: "t1", version: 2 },
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    let caught: unknown;
    try {
      await api("/tasks/t1", {
        method: "PATCH",
        workspaceId: "ws-123",
        body: JSON.stringify({ status: "done", version: 1 }),
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(409);
    expect((caught as ApiError).current).toEqual({ id: "t1", version: 2 });

    const [, init] = fetchMock.mock.calls[0];
    const headers = new Headers(init.headers);
    expect(headers.get("X-CoSpace-Workspace")).toBe("ws-123");
    expect(headers.get("Content-Type")).toBe("application/json");
  });

  it("returns null from readJsonBody on empty or malformed payloads", async () => {
    expect(await readJsonBody(new Response(null, { status: 204 }))).toBeNull();
    expect(
      await readJsonBody(new Response("not-json", { status: 500 })),
    ).toBeNull();
  });
});
