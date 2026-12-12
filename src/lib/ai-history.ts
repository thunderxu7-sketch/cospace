import type { RunDetail } from "@cospace/contracts";
import { api } from "./api";
import type { DocContext } from "./types";

export type HistorySource = {
  title?: string;
  selectedText?: string;
  issue?: string;
};

const unverifiable = "无法核对建议的来源或应用对象，请重新生成。";

export async function readHistoryRun(
  id: string,
  workspaceId: string | undefined,
  signal: AbortSignal,
) {
  const options = { workspaceId, signal, cache: "no-store" } as const;
  const run = await api<RunDetail>(`/runs/${encodeURIComponent(id)}`, options);
  if (run.id !== id || !Array.isArray(run.sources))
    throw new Error(unverifiable);
  const { mode, proposal, sources } = run;
  const title = run.documentTitle?.trim();
  const invalid = { issue: unverifiable };

  async function verify(): Promise<HistorySource> {
    if (!proposal) return { title };
    if (workspaceId && mode !== "tasks") return invalid;
    if (mode === "schedule")
      return proposal.type === "schedule_tasks" ? {} : invalid;
    if (mode === "summary") {
      if (proposal.type !== "append_document" || !proposal.documentId || !title)
        return invalid;
      return { title };
    }

    // Demo task runs store the document ID only in their source snapshot.
    const demoTasks =
      !workspaceId && mode === "tasks" && proposal.type === "create_tasks";
    if (
      demoTasks &&
      proposal.documentId === undefined &&
      proposal.documentRevision === undefined &&
      !title &&
      sources.length === 0
    )
      return { title: "团队任务（未关联文档）" };

    const source = sources[0];
    const documentId =
      proposal.documentId ?? (demoTasks ? source?.id : undefined);
    if (
      !title ||
      sources.length !== 1 ||
      !documentId ||
      source?.id !== documentId ||
      !source.text
    )
      return invalid;

    if (mode === "tasks") {
      if (proposal.type !== "create_tasks") return invalid;
      if (!workspaceId || run.status !== "ready") return { title };
    } else if (mode !== "rewrite" || proposal.type !== "replace_paragraph") {
      return invalid;
    }

    const doc = await api<DocContext & { blocks: string[] }>(
      `/documents/${encodeURIComponent(documentId)}/context`,
      options,
    ).catch(() => null);
    if (!doc) return { title, issue: unverifiable };
    if (mode === "tasks") {
      return Number.isInteger(proposal.documentRevision) &&
        proposal.documentRevision === doc.revision &&
        source.text === doc.text
        ? { title }
        : { title, issue: "来源文档已变更，请重新提取行动项。" };
    }

    // A top-level block (e.g. a table) can itself contain several newlines.
    const index = proposal.blockIndex;
    if (
      proposal.baseHash &&
      doc.hash === proposal.baseHash &&
      doc.text === source.text &&
      index !== undefined &&
      Number.isInteger(index) &&
      index >= 0 &&
      Array.isArray(doc.blocks) &&
      doc.blocks.join("\n") === source.text &&
      typeof doc.blocks[index] === "string" &&
      doc.blocks[index]
    )
      return { title, selectedText: doc.blocks[index] };
    return { title, issue: "无法核对原段落，请查看生成时的文档快照。" };
  }

  return { ...run, historySource: await verify() };
}
