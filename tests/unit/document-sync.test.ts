import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Document } from "@hocuspocus/server";
import * as Y from "yjs";
import { documentSnapshot } from "../../packages/contracts/src/document-snapshot";
import { trackDocumentSync } from "../../src/lib/document-sync";
import {
  closeDocumentConnections,
  collab,
  readSavedDoc,
} from "../../server/collab";
import { workspaceSql } from "../../server/db";
import { digest } from "../../server/domain";

// Exercise the real store/read hooks with no listener, credentials or database.
vi.mock("@hocuspocus/server", () => ({
  Server: class {
    hocuspocus = { documents: new Map() };
    constructor(public configuration: unknown) {}
  },
}));
vi.mock("../../server/config", () => ({ pilot: true, collabPort: 0 }));
vi.mock("../../server/session", () => ({ fail: vi.fn() }));
vi.mock("../../server/db", () => ({ workspaceSql: vi.fn() }));

const scope = { workspaceId: "space", userId: "author", documentId: "doc" };
const confirm = vi.fn(() => false);
const alert = vi.fn();
const drafts = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal("window", Object.assign(new EventTarget(), { confirm, alert }));
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => drafts.get(key),
    setItem: (key: string, data: string) => drafts.set(key, data),
    removeItem: (key: string) => drafts.delete(key),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  drafts.clear();
  collab.hocuspocus.documents.clear();
});

function receipt(doc: Y.Doc, revision: number) {
  return { savedHash: digest(documentSnapshot(doc)), revision };
}

function beforeUnload() {
  const event = new Event("beforeunload", { cancelable: true });
  // Node's generic Event has no setter, unlike the browser's BeforeUnloadEvent.
  Object.defineProperty(event, "returnValue", { writable: true });
  return window.dispatchEvent(event);
}

it("identifies pure deletions even when the undo stack and garbage collector encode them differently", () => {
  const author = new Y.Doc();
  const server = new Y.Doc();
  const text = author.getText();
  text.insert(0, "Draft12345");
  const undo = new Y.UndoManager(text);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(author));
  const before = documentSnapshot(server);
  text.delete(9, 1);
  expect(Y.encodeStateVector(author)).toEqual(Y.encodeStateVector(server));
  expect(documentSnapshot(author)).not.toEqual(before);
  Y.applyUpdate(
    server,
    Y.encodeStateAsUpdate(author, Y.encodeStateVector(server)),
  );
  expect(Y.encodeStateAsUpdate(author)).not.toEqual(
    Y.encodeStateAsUpdate(server),
  );
  expect(documentSnapshot(author)).toEqual(documentSnapshot(server));
  undo.undo();
  expect(text.toString()).toBe("Draft12345");
  expect(documentSnapshot(author)).not.toEqual(documentSnapshot(server));
  undo.destroy();
  author.destroy();
  server.destroy();
});

it("broadcasts the snapshot sent to storage even if a new edit arrives while the write is pending", async () => {
  const document = Object.assign(new Y.Doc({ gc: false }), {
    broadcastStateless: vi.fn(),
  });
  const text = document.getText("notes");
  text.insert(0, "abc");
  text.delete(2, 1);
  const expected = receipt(document, 1);
  const db = vi.mocked(workspaceSql);
  db.mockResolvedValueOnce([{ revision: 1 }]);
  const storing = collab.configuration.onStoreDocument!({
    document: document as unknown as Document,
    documentName: "doc",
    lastContext: { identity: { workspace_id: "space" } },
    clientsCount: 1,
    instance: collab.hocuspocus,
    lastTransactionOrigin: null,
  });
  text.insert(2, "later");
  await storing;
  expect(document.broadcastStateless).toHaveBeenCalledWith(
    JSON.stringify(expected),
  );
  const state = db.mock.calls[0][2]![1];
  db.mockResolvedValueOnce([{ revision: 1, state }]);
  await expect(readSavedDoc("space", "doc")).resolves.toMatchObject(expected);
  expect(receipt(document, 1)).not.toEqual(expected);
  document.destroy();
});

it("guards only local edits, ignores stale receipts and clears the guard on matching persistence", async () => {
  const remote = new Y.Doc();
  remote.getText().insert(0, "abc");
  const doc = new Y.Doc();
  const revision = vi.fn();
  const sync = trackDocumentSync(doc, scope, revision);
  expect(sync.canLeave()).toBe(true);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
  expect(sync.canLeave()).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  const old = receipt(remote, 1);
  sync.acceptSaved(old);
  doc.getText().delete(2, 1);
  await sync.acceptSaved(old);
  expect(revision).toHaveBeenLastCalledWith(null);
  expect(sync.canLeave()).toBe(false);
  expect(beforeUnload()).toBe(false);
  expect(drafts.size).toBe(1);
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
  await sync.acceptSaved(receipt(remote, 2));
  expect(revision).toHaveBeenLastCalledWith(2);
  expect(revision).not.toHaveBeenCalledWith(1);
  sync.acceptSaved(old);
  expect(revision).toHaveBeenLastCalledWith(2);
  expect(sync.canLeave()).toBe(true);
  expect(drafts.size).toBe(0);
  expect(beforeUnload()).toBe(true);
  sync.destroy();
  remote.destroy();
  doc.destroy();
});

it("restores only the matching tab draft, merges concurrent changes and retains it until saved", async () => {
  const original = new Y.Doc();
  const shared = new Y.Doc();
  shared.getText().insert(0, "Draft12345");
  const sync = trackDocumentSync(original, scope, vi.fn());
  Y.applyUpdate(original, Y.encodeStateAsUpdate(shared));
  original.getText().delete(9, 1);
  original.getText().insert(9, "-offline");
  confirm.mockReturnValueOnce(true);
  expect(sync.canLeave()).toBe(true);
  sync.destroy();
  original.destroy();
  expect(drafts.size).toBe(1);

  shared.getText().insert(0, "B-");
  for (const difference of [
    { workspaceId: "other" },
    { userId: "peer" },
    { documentId: "next" },
  ]) {
    const other = new Y.Doc();
    const clean = trackDocumentSync(
      other,
      { ...scope, ...difference },
      vi.fn(),
    );
    Y.applyUpdate(other, Y.encodeStateAsUpdate(shared));
    clean.restore();
    expect(other.getText().toString()).toBe("B-Draft12345");
    expect(clean.canLeave()).toBe(true);
    clean.destroy();
    other.destroy();
  }

  const reopened = new Y.Doc();
  const revision = vi.fn();
  const recovered = trackDocumentSync(reopened, scope, revision);
  Y.applyUpdate(reopened, Y.encodeStateAsUpdate(shared));
  recovered.restore();
  recovered.restore();
  expect(reopened.getText().toString()).toBe("B-Draft1234-offline");
  expect(recovered.canLeave()).toBe(false);
  expect(drafts.size).toBe(1);
  await recovered.acceptSaved(receipt(reopened, 3));
  expect(revision).toHaveBeenLastCalledWith(3);
  expect(drafts.size).toBe(0);
  recovered.destroy();
  shared.destroy();
  reopened.destroy();
});

it("does not acknowledge a recovered edit that still needs a remote dependency", async () => {
  const base = new Y.Doc();
  base.getText().insert(0, "base");
  const author = new Y.Doc();
  Y.applyUpdate(author, Y.encodeStateAsUpdate(base));
  const writer = trackDocumentSync(author, scope, vi.fn());
  author.getText().insert(4, "-offline");
  writer.destroy();
  author.destroy();

  const reopened = new Y.Doc();
  const revision = vi.fn();
  const sync = trackDocumentSync(reopened, scope, revision);
  sync.restore();
  expect(reopened.getText().toString()).toBe("");
  await sync.acceptSaved(receipt(reopened, 0));
  expect(revision).toHaveBeenLastCalledWith(null);
  expect(sync.canLeave()).toBe(false);
  expect(drafts.size).toBe(1);
  Y.applyUpdate(reopened, Y.encodeStateAsUpdate(base));
  expect(reopened.getText().toString()).toBe("base-offline");
  await sync.acceptSaved(receipt(reopened, 1));
  expect(sync.canLeave()).toBe(true);
  expect(drafts.size).toBe(0);
  sync.destroy();
  base.destroy();
  reopened.destroy();
});

it("keeps the active editor when storage is full and releases the unload handler on teardown", () => {
  const doc = new Y.Doc();
  const sync = trackDocumentSync(doc, scope, vi.fn());
  doc.getText().insert(0, "keep me");
  confirm.mockReturnValueOnce(true);
  vi.stubGlobal("sessionStorage", {
    setItem: () => {
      throw new Error("quota");
    },
  });
  expect(sync.canLeave()).toBe(false);
  expect(alert).toHaveBeenCalledOnce();
  expect(doc.getText().toString()).toBe("keep me");
  sync.destroy();
  expect(beforeUnload()).toBe(true);
  doc.destroy();
});

it("can close one credential or all of a member's document connections", () => {
  const connection = (
    workspace_id: string,
    id: string,
    session_hash: string,
  ) => ({
    context: { identity: { workspace_id, id, session_hash } },
    close: vi.fn(),
  });
  const current = connection("space", "author", "a");
  const second = connection("space", "author", "c");
  const peer = connection("space", "peer", "b");
  const other = connection("other", "author", "a");
  collab.hocuspocus.documents.set("doc", {
    getConnections: () => [current, second, peer, other],
  } as unknown as Document);
  closeDocumentConnections("space", "author", "a");
  expect(current.close).toHaveBeenCalledOnce();
  expect(second.close).not.toHaveBeenCalled();
  closeDocumentConnections("space", "author");
  expect(second.close).toHaveBeenCalledOnce();
  expect(peer.close).not.toHaveBeenCalled();
  expect(other.close).not.toHaveBeenCalled();
});
