import { ApiError, isUncertain } from "./transport";

export type ReviewAction = "apply" | "reject";
// Older versions persisted only the run ID.
export type PendingReview = { id: string; action?: ReviewAction };

// A retry's rejection tells us nothing about the original request.
export function canDismissAfterError(error: unknown, retry: boolean) {
  return (
    !retry &&
    error instanceof ApiError &&
    !isUncertain(error) &&
    error.status !== 408 &&
    error.status !== 409
  );
}

export function rememberDecision(
  pending: PendingReview | null,
  id: string,
  action: ReviewAction,
  retry: boolean,
): PendingReview {
  if (pending) {
    if (
      !retry ||
      pending.id !== id ||
      (pending.action && pending.action !== action)
    )
      throw new Error("还有一条操作待核对，请先查看它的结果。");
  } else if (retry) {
    throw new Error("操作状态已更新，请重新查看建议。");
  }
  return { id, action };
}

const finalStatuses = new Set([
  "applied",
  "rejected",
  "undone",
  "failed",
  "cancelled",
]);
const delays = [500, 1500];

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

// A GET can also beat the POST to the run lock. Only poll reads. Even after
// the last ready response, keep the saved decision until the user retries.
export async function checkPendingReview<
  T extends { id: string; status: string },
>(
  id: string,
  signal: AbortSignal,
  read: () => Promise<T>,
  show: (run: T) => void,
  clear: (id: string) => Promise<void>,
) {
  for (let attempt = 0; !signal.aborted; attempt++) {
    let run: T;
    try {
      run = await read();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) {
        await clear(id);
        return "missing";
      }
      if (!isUncertain(error) || attempt >= delays.length) throw error;
      await pause(delays[attempt], signal);
      continue;
    }
    if (signal.aborted) return;
    if (run.id !== id) throw new Error("返回的建议不匹配，请重新核对。");
    if (finalStatuses.has(run.status)) {
      show(run);
      await clear(id);
      return "settled";
    }
    if (attempt >= delays.length) {
      show(run);
      return run.status === "ready" ? "ready" : "pending";
    }
    await pause(delays[attempt], signal);
  }
}
