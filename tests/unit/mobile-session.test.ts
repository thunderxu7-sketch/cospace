import { describe, expect, it, vi } from "vitest";
import {
  initialSession,
  SessionStore,
} from "../../apps/mobile/src/core/session-store";
import { checkPendingReview } from "../../apps/mobile/src/core/review";

const session = {
  token: "test-phone",
  expiresAt: "2099-01-01T00:00:00Z",
  user: { id: "lin", name: "Lin", role: "editor" as const, color: "#123456" },
};

function phone() {
  let raw: string | null = JSON.stringify({ session, pendingReview: null });
  let blocked = false;
  const storage = {
    read: vi.fn(async () => raw),
    write: vi.fn(async (value: string) => {
      raw = value;
    }),
    remove: vi.fn(async () => {
      raw = null;
    }),
    block: vi.fn(() => {
      blocked = true;
    }),
    isBlocked: vi.fn(() => blocked),
    unblock: vi.fn(() => {
      blocked = false;
    }),
  };
  async function start() {
    let state = initialSession;
    const store = new SessionStore(storage, (next) => {
      state = next;
    });
    await store.restore();
    return {
      store,
      get state() {
        return state;
      },
    };
  }
  return { start, storage };
}

describe("mobile session recovery", () => {
  it("locks immediately on offline disconnect, survives a full SecureStore outage and only pairs after cleanup", async () => {
    const { storage, start } = phone();
    const app = await start();
    await app.store.rememberReview(session.token, "run", "apply", false);
    const offline = vi.fn().mockRejectedValue(new Error("offline"));
    const locked = new Error("keychain locked");
    storage.remove.mockRejectedValueOnce(locked).mockRejectedValueOnce(locked);
    storage.write.mockRejectedValueOnce(locked).mockRejectedValueOnce(locked);

    const clearing = app.store.disconnect(session.token, offline);
    expect(app.state).toMatchObject({ phase: "clearing", account: null });
    expect(app.store.canConnect).toBe(false);
    expect(storage.block).toHaveBeenCalledOnce();
    await clearing;
    expect(offline).toHaveBeenCalledWith(session.token);
    expect(storage.write).toHaveBeenLastCalledWith("null");
    expect(app.state).toMatchObject({ phase: "locked", account: null });
    expect(app.state.notice).toContain("重试清除");

    const restarted = await start();
    expect(storage.read).toHaveBeenCalledOnce();
    expect(restarted.state.phase).toBe("locked");
    expect(restarted.store.account).toBeNull();
    expect(restarted.store.canConnect).toBe(false);
    await expect(restarted.store.pair(session)).rejects.toThrow("尚未清除");
    await restarted.store.retry();
    expect(restarted.state.phase).toBe("locked");
    expect(storage.unblock).not.toHaveBeenCalled();
    await Promise.all([restarted.store.retry(), restarted.store.retry()]);
    expect(storage.remove).toHaveBeenCalledTimes(3);
    expect(storage.unblock).toHaveBeenCalledOnce();
    expect(restarted.store.canConnect).toBe(true);
    expect((await start()).store.account).toBeNull();
  });

  it("falls back to overwriting the account and ignores a stale 401 after re-pairing", async () => {
    const { storage, start } = phone();
    const { store } = await start();
    storage.remove.mockRejectedValueOnce(new Error("cannot delete"));
    await store.forget(session.token);
    expect(storage.write).toHaveBeenCalledWith("null");
    expect((await start()).store.canConnect).toBe(true);
    const next = { ...session, token: "another-phone" };
    await store.pair(next);
    await store.forget(session.token);
    expect((await start()).store.account).toEqual({
      session: next,
      pendingReview: null,
    });
  });

  it("verifies the keychain even when delete and overwrite report success", async () => {
    const { storage, start } = phone();
    const app = await start();
    storage.remove.mockResolvedValueOnce(undefined);
    storage.write.mockResolvedValueOnce(undefined);
    await app.store.forget(session.token);
    expect(storage.write).toHaveBeenCalledWith("null");
    expect(storage.unblock).not.toHaveBeenCalled();
    expect((await start()).state.phase).toBe("locked");
    await app.store.retry();
    expect((await start()).store.canConnect).toBe(true);
  });

  it("warns if neither store accepted a change, blocks access and lets the user retry offline", async () => {
    const { storage, start } = phone();
    const app = await start();
    const unavailable = () => {
      throw new Error("storage unavailable");
    };
    storage.block
      .mockImplementationOnce(unavailable)
      .mockImplementationOnce(unavailable);
    storage.remove.mockImplementationOnce(unavailable);
    storage.write.mockImplementationOnce(unavailable);
    await app.store.disconnect(
      session.token,
      vi.fn().mockRejectedValue(new Error("offline")),
    );
    expect(app.state).toMatchObject({ phase: "locked", account: null });
    expect(app.state.notice).toContain("重启后可能恢复旧账号");
    expect(app.store.canConnect).toBe(false);
    storage.isBlocked.mockImplementationOnce(unavailable);
    expect((await start()).state.phase).toBe("unreadable");
    await app.store.retry();
    expect(app.store.canConnect).toBe(true);
    expect((await start()).store.account).toBeNull();
  });

  it("persists a second marker attempt if the first fails along with credential cleanup", async () => {
    const { storage, start } = phone();
    const app = await start();
    storage.block.mockImplementationOnce(() => {
      throw new Error("disk busy");
    });
    storage.remove.mockRejectedValueOnce(new Error("locked"));
    storage.write.mockRejectedValueOnce(new Error("locked"));
    await app.store.forget(session.token);
    expect(storage.block).toHaveBeenCalledTimes(2);
    expect((await start()).state.phase).toBe("locked");
  });

  it("keeps the lock through an earlier in-flight review write and serializes the final erase", async () => {
    const { storage, start } = phone();
    const app = await start();
    let finish!: () => void;
    const write = storage.write.getMockImplementation()!;
    storage.write.mockImplementationOnce(async (value) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      await write(value);
    });
    const saving = app.store.rememberReview(
      session.token,
      "run",
      "reject",
      false,
    );
    await Promise.resolve();
    const leaving = app.store.forget(session.token);
    expect(app.store.account).toBeNull();
    expect((await start()).state.phase).toBe("locked");
    expect(storage.remove).not.toHaveBeenCalled();
    finish();
    await expect(saving).rejects.toThrow();
    await leaving;
    expect(app.store.canConnect).toBe(true);
    expect((await start()).store.account).toBeNull();
  });

  it("fails closed on a marker read error and rechecks the guard before restoring", async () => {
    const { storage, start } = phone();
    storage.block();
    storage.isBlocked.mockImplementationOnce(() => {
      throw new Error("unavailable");
    });
    const app = await start();
    expect(app.state.phase).toBe("unreadable");
    expect(app.store.canConnect).toBe(false);
    await app.store.retry();
    expect(app.state.phase).toBe("locked");
    expect(storage.read).not.toHaveBeenCalled();
  });

  it("allows cleanup of unreadable account data and keeps pairing closed until the flag is removed", async () => {
    const { storage, start } = phone();
    await storage.write("{");
    const app = await start();
    expect(app.state.phase).toBe("locked");
    storage.unblock.mockImplementationOnce(() => {
      throw new Error("read-only");
    });
    await app.store.retry();
    expect(app.state.notice).toContain("退出标记尚未清理");
    expect(app.store.canConnect).toBe(false);
    const restarted = await start();
    expect(restarted.state.phase).toBe("locked");
    await restarted.store.retry();
    expect(restarted.store.canConnect).toBe(true);
  });

  it("restores the pending action after a ready read, then presents the committed receipt before removing the marker", async () => {
    const { start } = phone();
    const { store } = await start();
    const id = "pending-run";
    await store.rememberReview(session.token, id, "apply", false);
    const closing = new AbortController();
    const read = vi.fn(async () => ({ id, status: "ready" }));
    const check = checkPendingReview(
      id,
      closing.signal,
      read,
      vi.fn(),
      (runId) => store.clearReview(session.token, runId),
    );
    await Promise.resolve();
    closing.abort();
    await check;
    expect(read).toHaveBeenCalledOnce();

    const receipt = {
      id,
      status: "applied",
      result: { taskIds: ["first", "second"] },
    };
    const restarted = await start();
    expect(restarted.store.account?.pendingReview).toEqual({
      id,
      action: "apply",
    });
    const show = vi.fn(() => {
      expect(restarted.store.account?.pendingReview?.id).toBe(id);
    });
    await checkPendingReview(
      id,
      new AbortController().signal,
      async () => receipt,
      show,
      (runId) => restarted.store.clearReview(session.token, runId),
    );
    expect(show).toHaveBeenCalledWith(receipt);
    expect((await start()).store.account?.pendingReview).toBeNull();
  });
});
