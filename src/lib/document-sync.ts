import * as Y from "yjs";
import { documentSnapshot } from "../../packages/contracts/src/document-snapshot";

type Checkpoint = { savedHash?: string; revision?: number };

export function trackDocumentSync(
  doc: Y.Doc,
  scope: { workspaceId?: string; userId: string; documentId: string },
  setRevision: (revision: number | null) => void,
) {
  const key =
    "cospace-draft:" +
    JSON.stringify([scope.workspaceId, scope.userId, scope.documentId]);
  let pending: Uint8Array[] = [];
  let approved = false;
  let restored = false;
  let replay: Uint8Array | undefined;
  let saved: Required<Checkpoint> | undefined;
  let generation = 0;
  let active = true;

  function checkSaved() {
    const checkpoint = saved;
    const check = ++generation;
    setRevision(null);
    if (!checkpoint) return;
    if (replay) {
      // Yjs can queue a draft until a missing dependency arrives. A receipt
      // for the base document must not clear that still-unapplied update.
      if (!Y.snapshotContainsUpdate(Y.snapshot(doc), replay)) return;
      replay = undefined;
    }
    return crypto.subtle
      .digest("SHA-256", documentSnapshot(doc))
      .then((bytes) => {
        if (!active || check !== generation) return;
        const hash = Array.from(new Uint8Array(bytes), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        if (hash !== checkpoint.savedHash) return;
        if (pending.length) {
          pending = [];
          approved = false;
          window.removeEventListener("beforeunload", beforeUnload);
          try {
            sessionStorage.removeItem(key);
          } catch {
            // A previously stored update is safe to replay: Yjs is idempotent.
          }
        }
        setRevision(checkpoint.revision);
      })
      .catch(() => {});
  }

  function queue(update: Uint8Array) {
    if (!pending.length) window.addEventListener("beforeunload", beforeUnload);
    pending.push(update);
    approved = false;
  }

  function acceptSaved({ savedHash, revision }: Checkpoint) {
    if (
      !active ||
      !savedHash ||
      revision === undefined ||
      !Number.isInteger(revision) ||
      (saved && saved.revision > revision)
    )
      return;
    saved = { savedHash, revision };
    return checkSaved();
  }

  function changed(
    update: Uint8Array,
    _origin: unknown,
    _doc: Y.Doc,
    transaction: Y.Transaction,
  ) {
    if (transaction.local) {
      queue(update);
      // A local edit always supersedes the previous receipt.
      generation++;
      setRevision(null);
    } else {
      // A context response can arrive before its corresponding remote edit.
      checkSaved();
    }
  }

  // Keep only unacknowledged local updates, and only in the current tab.
  function retain() {
    if (!pending.length || approved) return true;
    try {
      const update = Y.mergeUpdates(pending);
      const data = Array.from(update, (byte) => String.fromCharCode(byte)).join(
        "",
      );
      sessionStorage.setItem(key, btoa(data));
      pending = [update];
      return true;
    } catch {
      return false;
    }
  }

  function restore() {
    if (restored) return;
    restored = true;
    try {
      const data = sessionStorage.getItem(key);
      if (!data) return;
      const update = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      Y.applyUpdate(doc, update);
      queue(update);
      replay = update;
      checkSaved();
    } catch {
      // Storage may be unavailable. Leave any existing draft intact.
    }
  }

  function canLeave() {
    if (!pending.length || approved) return true;
    if (
      !window.confirm(
        "文档还有未同步的更改。离开后请在当前标签页重新打开这份文档，联网后继续同步。确定离开吗？",
      )
    )
      return false;
    approved = retain();
    if (!approved)
      window.alert(
        "无法暂存未同步的更改。请保留此页面，等待同步或先复制文档内容。",
      );
    return approved;
  }

  function beforeUnload(event: BeforeUnloadEvent) {
    if (!pending.length || approved) return;
    retain();
    event.preventDefault();
    event.returnValue = true;
  }

  doc.on("update", changed);
  window.addEventListener("pagehide", retain);
  return {
    acceptSaved,
    canLeave,
    restore,
    destroy() {
      active = false;
      retain();
      window.removeEventListener("pagehide", retain);
      window.removeEventListener("beforeunload", beforeUnload);
      doc.off("update", changed);
    },
  };
}
