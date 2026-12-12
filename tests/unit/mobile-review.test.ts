import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canDismissAfterError,
  checkPendingReview,
  rememberDecision,
} from "../../apps/mobile/src/core/review";
import {
  ApiError,
  ConnectionError,
} from "../../apps/mobile/src/core/transport";

const ready = { id: "same-run", status: "ready" };

afterEach(() => {
  vi.useRealTimers();
});

describe("mobile decision checks", () => {
  it("keeps uncertain submissions and a retry's rejection pending", () => {
    expect(canDismissAfterError(new ConnectionError(), false)).toBe(false);
    for (const status of [408, 409, 500, 503]) {
      expect(
        canDismissAfterError(new ApiError("unconfirmed", status), false),
      ).toBe(false);
    }
    expect(canDismissAfterError(new ApiError("forbidden", 403), false)).toBe(
      true,
    );
    expect(canDismissAfterError(new ApiError("forbidden", 403), true)).toBe(
      false,
    );
  });

  it("polls only reads through a timeout and ready, then publishes the receipt once", async () => {
    vi.useFakeTimers();
    const receipt = {
      ...ready,
      status: "applied",
      result: { taskIds: ["a", "b"] },
    };
    const read = vi
      .fn()
      .mockRejectedValueOnce(new ConnectionError())
      .mockResolvedValueOnce(ready)
      .mockResolvedValueOnce(receipt);
    const show = vi.fn();
    const clear = vi.fn();
    const check = checkPendingReview(
      ready.id,
      new AbortController().signal,
      read,
      show,
      clear,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
    expect(clear).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(await check).toBe("settled");
    expect(show).toHaveBeenCalledExactlyOnceWith(receipt);
    expect(clear).toHaveBeenCalledExactlyOnceWith(ready.id);
  });

  it("bounds checks and permits only an explicit same-run, same-action retry", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async () => ready);
    const clear = vi.fn();
    const check = checkPendingReview(
      ready.id,
      new AbortController().signal,
      read,
      vi.fn(),
      clear,
    );
    await vi.runAllTimersAsync();
    expect(await check).toBe("ready");
    expect(read).toHaveBeenCalledTimes(3);
    expect(clear).not.toHaveBeenCalled();
    const pending = rememberDecision(null, ready.id, "reject", false);
    expect(() => rememberDecision(pending, ready.id, "apply", true)).toThrow();
    expect(() => rememberDecision(pending, "other", "reject", true)).toThrow();
    expect(() =>
      rememberDecision(pending, ready.id, "reject", false),
    ).toThrow();
    expect(() => rememberDecision(null, ready.id, "reject", true)).toThrow();
    expect(rememberDecision(pending, ready.id, "reject", true)).toEqual(
      pending,
    );
    expect(
      rememberDecision({ id: ready.id }, ready.id, "reject", true),
    ).toEqual(pending);
  });

  it("does not offer a write for a nonfinal status or clear when the final lookup fails", async () => {
    vi.useFakeTimers();
    const clear = vi.fn();
    const signal = new AbortController().signal;
    const check = checkPendingReview(
      ready.id,
      signal,
      async () => ({ ...ready, status: "running" }),
      vi.fn(),
      clear,
    );
    await vi.runAllTimersAsync();
    expect(await check).toBe("pending");
    const failed = checkPendingReview(
      ready.id,
      signal,
      vi
        .fn()
        .mockResolvedValueOnce(ready)
        .mockRejectedValue(new ConnectionError()),
      vi.fn(),
      clear,
    );
    const rejection = expect(failed).rejects.toBeInstanceOf(ConnectionError);
    await vi.runAllTimersAsync();
    await rejection;
    expect(clear).not.toHaveBeenCalled();
  });

  it("ignores a late terminal response after leaving the screen and reports a failed cleanup", async () => {
    const controller = new AbortController();
    const rejected = { ...ready, status: "rejected" };
    const show = vi.fn();
    const clear = vi.fn().mockRejectedValue(new Error("locked"));
    const check = checkPendingReview(
      ready.id,
      controller.signal,
      async () => rejected,
      show,
      clear,
    );
    controller.abort();
    await check;
    expect(show).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    await expect(
      checkPendingReview(
        ready.id,
        new AbortController().signal,
        async () => rejected,
        show,
        clear,
      ),
    ).rejects.toThrow("locked");
    expect(show).toHaveBeenCalledExactlyOnceWith(rejected);
  });
});
