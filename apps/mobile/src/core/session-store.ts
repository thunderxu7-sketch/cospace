import type { MobileSession } from "../../../../packages/contracts/src";
import {
  rememberDecision,
  type PendingReview,
  type ReviewAction,
} from "./review";

type Account = { session: MobileSession; pendingReview: PendingReview | null };

export type SessionState = {
  phase: "restoring" | "ready" | "clearing" | "locked" | "unreadable";
  account: Account | null;
  notice: string;
};

export const expiredMessage = "连接已失效，请用网页上生成的新配对码重新连接。";
const storageError = "手机安全存储不可用，请解锁手机后重试。";
const lockedMessage =
  "旧连接尚未清除。请解锁手机后重试清除，完成前无法使用工作区或重新配对。";
const unsavedMessage =
  "无法清除旧连接，也无法保存退出标记。重启后可能恢复旧账号。请勿关闭应用或交还手机，解锁手机或释放存储空间后重试清除。";

type Storage = {
  read: () => Promise<string | null>;
  write: (value: string) => Promise<void>;
  remove: () => Promise<void>;
  isBlocked: () => boolean;
  block: () => void;
  unblock: () => void;
};

export const initialSession: SessionState = {
  phase: "restoring",
  account: null,
  notice: "",
};

export class SessionStore {
  private state = initialSession;
  private writes = Promise.resolve();

  constructor(
    private readonly storage: Storage,
    private readonly publish: (next: SessionState) => void,
  ) {}

  get account() {
    return this.state.account;
  }

  get canConnect() {
    return this.state.phase === "ready" && !this.account;
  }

  private set(
    phase: SessionState["phase"],
    account: Account | null,
    notice = "",
  ) {
    this.state = { phase, account, notice };
    this.publish(this.state);
  }

  private enqueue(work: () => Promise<void>) {
    const write = this.writes.then(work);
    this.writes = write.catch(() => undefined);
    return write;
  }

  restore() {
    return this.enqueue(async () => {
      if (this.state.phase !== "restoring") return;
      try {
        // Check the independent flag before touching any saved credential.
        if (this.storage.isBlocked()) {
          this.set("locked", null, lockedMessage);
          return;
        }
        const raw = await this.storage.read();
        let saved: Account | null;
        try {
          saved = raw === null ? null : JSON.parse(raw);
        } catch {
          this.set("locked", null, "保存的连接已损坏，请清除后重新配对。");
          return;
        }
        if (
          saved &&
          (!saved.session?.token ||
            !(Date.parse(saved.session.expiresAt) > Date.now()))
        ) {
          await this.erase(expiredMessage, this.beginClear());
          return;
        }
        this.set("ready", saved);
      } catch {
        this.set("unreadable", null, storageError);
      }
    });
  }

  private save(change: (before: Account | null) => Account | null) {
    return this.enqueue(async () => {
      const before = this.state;
      if (before.phase !== "ready") throw new Error(lockedMessage);
      const next = change(before.account);
      if (!next || next === before.account) return;
      try {
        await this.storage.write(JSON.stringify(next));
      } catch {
        throw new Error(storageError);
      }
      // Disconnect invalidates memory immediately, even during a slow write.
      if (this.state !== before) throw new Error(lockedMessage);
      this.set("ready", next);
    });
  }

  pair(session: MobileSession) {
    return this.save((before) => {
      if (before) throw new Error("手机已连接，请先断开。");
      return { session, pendingReview: null };
    });
  }

  rememberReview(
    token: string,
    id: string,
    action: ReviewAction,
    retry: boolean,
  ) {
    return this.save((before) => {
      if (before?.session.token !== token) throw new Error(expiredMessage);
      const pendingReview = rememberDecision(
        before.pendingReview,
        id,
        action,
        retry,
      );
      return before.pendingReview?.action === action
        ? before
        : { ...before, pendingReview };
    });
  }

  clearReview(token: string, id: string) {
    return this.save((before) =>
      before?.session.token === token && before.pendingReview?.id === id
        ? { ...before, pendingReview: null }
        : before,
    );
  }

  private beginClear() {
    this.set("clearing", null);
    return this.blockRestore();
  }

  private blockRestore() {
    try {
      this.storage.block();
      return this.storage.isBlocked();
    } catch {
      return false;
    }
  }

  private async verifyErased() {
    // A native delete can resolve without reporting a keychain failure.
    const raw = await this.storage.read();
    if (raw !== null && raw !== "null") throw new Error(storageError);
  }

  private async erase(notice: string, blocked: boolean) {
    let erased = false;
    try {
      try {
        await this.storage.remove();
        await this.verifyErased();
      } catch {
        await this.storage.write("null");
        await this.verifyErased();
      }
      erased = true;
      this.storage.unblock();
      if (this.storage.isBlocked()) throw new Error(storageError);
      this.set("ready", null, notice);
    } catch {
      if (erased) {
        this.set(
          "locked",
          null,
          "旧凭据已清除，退出标记尚未清理。请重试清除。",
        );
        return;
      }
      // Retry the independent write once if it also failed. If neither store
      // accepted a change, the next process cannot know a logout was requested.
      const persisted = blocked || this.blockRestore();
      this.set("locked", null, persisted ? lockedMessage : unsavedMessage);
    }
  }

  async forget(token: string, notice = "") {
    if (this.account?.session.token !== token) return;
    const blocked = this.beginClear();
    await this.enqueue(() => this.erase(notice, blocked));
  }

  async disconnect(token: string, revoke: (token: string) => Promise<unknown>) {
    if (this.account?.session.token !== token) return;
    const clearing = this.forget(token);
    void revoke(token).catch(() => undefined);
    await clearing;
  }

  async retry() {
    if (this.state.phase === "unreadable") {
      this.set("restoring", null);
      await this.restore();
    } else if (this.state.phase === "locked") {
      const blocked = this.beginClear();
      await this.enqueue(() => this.erase("", blocked));
    }
  }
}
