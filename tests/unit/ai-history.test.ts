import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunDetail } from "../../packages/contracts/src";
import { readHistoryRun } from "../../src/lib/ai-history";

const blocks = ["表格第一行\n表格第二行", "需要改写的原段落", "另一段"];
const doc = { hash: "version-a", text: blocks.join("\n"), blocks };
const rewrite = {
  type: "replace_paragraph",
  documentId: "notes",
  blockIndex: 1,
  baseHash: doc.hash,
  text: "改写后的文字",
} as const;
const run: RunDetail = {
  id: "saved-run",
  documentTitle: "团队随手记",
  mode: "rewrite",
  status: "ready",
  proposal: rewrite,
  sources: [{ id: "notes", text: doc.text }],
  output: rewrite.text,
  result: null,
  created_at: "2026-12-01T00:00:00Z",
  error: null,
};

async function review(saved: RunDetail, current = doc) {
  vi.stubGlobal("fetch", async (path: string) => {
    if (path === "/api/runs/saved-run") return Response.json(saved);
    if (path === "/api/documents/notes/context") return Response.json(current);
    throw new Error("Unexpected request " + path);
  });
  const result = await readHistoryRun(
    run.id,
    undefined,
    new AbortController().signal,
  );
  return result.historySource;
}

describe("demo AI history", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the top-level block index even after a multiline block", async () => {
    expect(await review(run)).toEqual({
      title: run.documentTitle,
      selectedText: blocks[1],
    });
  });

  it("blocks unverified rewrites without guessing a paragraph", async () => {
    for (const saved of [
      { ...run, documentTitle: null },
      { ...run, sources: [] },
      { ...run, sources: [{ id: "launch", text: doc.text }] },
      { ...run, sources: [{ id: "notes", text: "无关快照" }] },
      { ...run, proposal: { ...rewrite, blockIndex: blocks.length } },
    ]) {
      const source = await review(saved);
      expect(source.issue).toBeTruthy();
      expect(source.selectedText).toBeUndefined();
    }
    expect(
      (await review(run, { ...doc, hash: "version-b" })).issue,
    ).toBeTruthy();
  });

  it("distinguishes snapshot-based tasks from standalone team tasks", async () => {
    const tasks: RunDetail = {
      ...run,
      mode: "tasks",
      proposal: {
        type: "create_tasks",
        tasks: [{ title: "核对", assignee: "lin" }],
      },
    };
    expect(await review(tasks)).toEqual({ title: run.documentTitle });
    expect(
      await review({ ...tasks, sources: [], documentTitle: null }),
    ).toEqual({
      title: "团队任务（未关联文档）",
    });
    expect(
      (await review({ ...tasks, documentTitle: null })).issue,
    ).toBeTruthy();
  });
});
