import * as Y from "yjs";

// The state vector alone misses deletions. Yjs snapshots also encode the
// delete set, independently of which deleted items an undo stack retains.
export function documentSnapshot(doc: Y.Doc) {
  return new Uint8Array(Y.encodeSnapshot(Y.snapshot(doc)));
}
