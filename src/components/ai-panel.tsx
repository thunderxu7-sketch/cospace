"use client";
import { useEffect, useRef, useState } from "react";
import {
  Sparkles,
  X,
  Check,
  Square,
  FileText,
  ListChecks,
  CalendarDays,
  History,
  ChevronRight,
  LoaderCircle,
  RotateCcw,
} from "lucide-react";
import { api, ApiError, readJsonBody, readStream } from "@/lib/api";
import { readHistoryRun, type HistorySource } from "@/lib/ai-history";
import type { DocContext, Member, Run } from "@/lib/types";
import type { ActionItem, RunDetail } from "@cospace/contracts";
const modes = {
  summary: "整理讨论",
  tasks: "提取行动项",
  rewrite: "改写段落",
  schedule: "建议排期",
};
const decisions = {
  apply: { status: "applied", pending: "正在写入工作区…" },
  reject: { status: "rejected", pending: "正在放弃建议…" },
  undo: { status: "undone", pending: "正在撤销修改…" },
};
type Decision = keyof typeof decisions;
type ReviewItem = ActionItem & { selected: boolean };
type PanelRun = Pick<
  Run,
  "id" | "mode" | "status" | "output" | "proposal" | "sources"
> & {
  historySource?: HistorySource;
  documentId?: string;
};
function draft(mode: string): PanelRun {
  return {
    id: "",
    mode,
    status: "idle",
    output: "",
    proposal: null,
    sources: [],
  };
}
const finishedDecisions = new Set(
  Object.values(decisions).map(({ status }) => status),
);
export default function AiPanel({
  initialMode,
  model,
  context,
  documentId,
  workspaceId,
  readonly,
  pilotReview,
  onClose,
  onApplied,
}: {
  initialMode: string;
  model: string;
  context?: DocContext;
  documentId: string;
  workspaceId?: string;
  readonly: boolean;
  pilotReview?: { title: string; members: Member[] };
  onClose: () => void;
  onApplied: (mode: string) => void;
}) {
  const [run, setRun] = useState(() => draft(initialMode));
  const { mode, output, status, id, proposal, sources, historySource } = run;
  const [selectionDocumentId] = useState(documentId);
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [edits, setEdits] = useState<Record<number, Partial<ReviewItem>>>({});
  const [history, setHistory] = useState<Run[] | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const generating = status === "running" && !historySource;
  const targetId =
    run.documentId ?? (mode === "rewrite" ? selectionDocumentId : documentId);
  const documentTitle = historySource
    ? historySource.title
    : (pilotReview?.title ??
      (targetId === "notes" ? "团队随手记" : "CoSpace 1.0 发布方案"));
  const selectedText = historySource
    ? historySource.selectedText
    : context?.selectedText;
  const hasActionItems = proposal?.type === "create_tasks";
  const reviewed = (proposal?.tasks ?? []).map((item, index) => ({
    ...item,
    index,
    selected: true,
    ...edits[index],
  }));
  function editItem(index: number, value: Partial<ReviewItem>) {
    setEdits((all) => ({ ...all, [index]: { ...all[index], ...value } }));
  }
  function setStatus(status: string) {
    setRun((current) => ({ ...current, status }));
  }
  function reset(next: PanelRun) {
    controller.current?.abort();
    controller.current = null;
    setRun(next);
    setError("");
    setHistory(null);
    setEdits({});
  }
  async function openRun(item: Run) {
    reset({ ...draft(item.mode), status: "loading", historySource: {} });
    const request = new AbortController();
    controller.current = request;
    try {
      const saved = await readHistoryRun(item.id, workspaceId, request.signal);
      if (request.signal.aborted) return;
      setRun(saved);
      setError(saved.error || "");
    } catch {
      if (request.signal.aborted) return;
      setRun({
        ...item,
        historySource: { issue: "无法核对运行记录，请重新打开后再试。" },
      });
    } finally {
      if (controller.current === request) controller.current = null;
    }
  }
  useEffect(() => {
    if (
      !id ||
      !hasActionItems ||
      decision ||
      !["ready", "applied"].includes(status)
    )
      return;
    let lookup: AbortController | undefined;
    function refreshStatus() {
      if (document.visibilityState !== "visible") return;
      lookup?.abort();
      const request = new AbortController();
      lookup = request;
      void api<RunDetail>(`/runs/${id}`, {
        cache: "no-store",
        workspaceId,
        signal: request.signal,
      })
        .then((run) => {
          if (
            !request.signal.aborted &&
            run.id === id &&
            finishedDecisions.has(run.status) &&
            run.status !== status
          ) {
            setStatus(run.status);
            setError("");
          }
        })
        .catch(() => {});
    }
    if (!historySource) refreshStatus();
    window.addEventListener("focus", refreshStatus);
    document.addEventListener("visibilitychange", refreshStatus);
    return () => {
      lookup?.abort();
      window.removeEventListener("focus", refreshStatus);
      document.removeEventListener("visibilitychange", refreshStatus);
    };
  }, [id, hasActionItems, status, decision, workspaceId, historySource]);

  async function decide(action: Decision) {
    if (action === "apply" && historySource?.issue) return;
    setDecision(action);
    setError("");
    try {
      await api(`/runs/${id}/${action}`, {
        method: "POST",
        workspaceId,
        ...(pilotReview && action === "apply"
          ? {
              body: JSON.stringify({
                tasks: reviewed
                  .filter((task) => task.selected)
                  .map(({ index, title, assignee, due_at }) => ({
                    index,
                    title,
                    assignee,
                    due_at: due_at ?? null,
                  })),
              }),
            }
          : {}),
      });
      setStatus(decisions[action].status);
      if (action !== "reject") onApplied(mode);
    } catch (cause) {
      if (hasActionItems && cause instanceof ApiError && cause.status === 409) {
        const run = await api<RunDetail>(`/runs/${id}`, {
          cache: "no-store",
          workspaceId,
        }).catch(() => null);
        if (run && finishedDecisions.has(run.status) && run.status !== status) {
          setStatus(run.status);
          return;
        }
      }
      setError(cause instanceof Error ? cause.message : "操作失败，请重试");
    } finally {
      setDecision(null);
    }
  }

  async function generate() {
    if (historySource || targetId !== documentId) return;
    setError("");
    setEdits({});
    setHistory(null);
    setRun({ ...draft(mode), status: "running", documentId: targetId });
    const abort = new AbortController();
    controller.current = abort;
    let terminal = false;
    try {
      const response = await fetch("/api/ai/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(workspaceId ? { "X-CoSpace-Workspace": workspaceId } : {}),
        },
        body: JSON.stringify({
          mode,
          documentId,
          ...(pilotReview ? { documentRevision: context?.revision } : {}),
          prompt,
          ...(mode === "rewrite"
            ? {
                selectedText: context?.selectedText,
                blockIndex: context?.blockIndex,
                baseHash: context?.hash,
              }
            : {}),
        }),
        signal: abort.signal,
      });
      if (!response.ok || !response.body) {
        const body = await readJsonBody(response);
        throw new Error(
          body?.error || `生成失败（${response.status}），请稍后重试`,
        );
      }
      for await (const event of readStream(response.body)) {
        if (controller.current !== abort) return;
        if (event.type === "start") {
          setRun((current) => ({
            ...current,
            id: event.id,
            sources: event.sources,
          }));
        }
        if (event.type === "delta") {
          setRun((current) => ({
            ...current,
            output: current.output + event.text,
          }));
        }
        if (event.type === "proposal") {
          setRun((current) => ({
            ...current,
            proposal: event.proposal,
            status: "ready",
          }));
          terminal = true;
        }
        if (event.type === "error") {
          setError(event.message);
          setStatus("failed");
          terminal = true;
        }
      }
      if (!terminal) throw new Error("连接中断，未收到完整建议，请重试。");
    } catch (e) {
      if (controller.current !== abort) return;
      setStatus(abort.signal.aborted ? "cancelled" : "failed");
      setError(
        abort.signal.aborted
          ? "已停止生成，尚未修改任何内容。"
          : (e as Error).message,
      );
    } finally {
      if (controller.current === abort) controller.current = null;
    }
  }
  const structured = mode === "tasks" || mode === "schedule";
  const preview = proposal?.text ?? output;
  return (
    <aside className="ai-panel">
      <header>
        <span className="ai-symbol">
          <Sparkles size={18} />
        </span>
        <div>
          <strong>AI 助手</strong>
          <small>{model}</small>
        </div>
        <button
          className="icon-button"
          aria-label="关闭 AI 工作流"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </header>
      <div className="ai-panel-body">
        <div className="ai-context">
          <span className="eyebrow">
            {historySource ? "历史建议来源" : "当前上下文"}
          </span>
          <p>
            <FileText size={14} />
            {status === "loading"
              ? "正在核对来源…"
              : mode === "summary"
                ? "发布讨论 · 最近 20 条消息"
                : mode === "schedule"
                  ? "团队行动项 · 未完成任务"
                  : (documentTitle ?? "来源文档未核实")}
          </p>
          {historySource && proposal?.documentRevision !== undefined && (
            <small>生成时版本 {proposal.documentRevision}</small>
          )}
        </div>
        {historySource ? (
          <button
            className="text-button"
            disabled={!!decision}
            onClick={() => reset(draft(initialMode))}
          >
            返回当前上下文
          </button>
        ) : (
          <>
            <h3>想从哪里开始？</h3>
            <div className="ai-modes">
              {Object.entries(modes)
                .filter(([key]) => !pilotReview || key === "tasks")
                .filter(([key]) => key !== "rewrite" || context?.selectedText)
                .map(([key, label]) => (
                  <button
                    key={key}
                    className={mode === key ? "active" : ""}
                    disabled={generating || !!decision}
                    onClick={() => reset(draft(key))}
                  >
                    {label}
                  </button>
                ))}
            </div>
          </>
        )}
        {selectedText && mode === "rewrite" && (
          <blockquote
            className="ai-selection"
            style={{ whiteSpace: "pre-wrap" }}
          >
            {selectedText}
          </blockquote>
        )}
        {!historySource && (
          <>
            <label className="ai-prompt-label">
              补充你的要求
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                aria-label="AI 补充要求"
                placeholder={
                  mode === "summary"
                    ? "例如：突出已确认的决定与待讨论问题"
                    : mode === "schedule"
                      ? "例如：给任务留出检查和反馈时间"
                      : "例如：保持简洁，给出清晰的下一步"
                }
                rows={3}
                maxLength={2000}
              />
            </label>
            <button
              className="primary ai-generate"
              disabled={
                readonly || generating || !!decision || targetId !== documentId
              }
              onClick={generate}
            >
              <Sparkles size={15} />
              生成{modes[mode as keyof typeof modes]}
            </button>
            <div className="ai-explain">
              {targetId !== documentId
                ? "文档已切换，请从目标文档重新打开 AI 工作流。"
                : "建议会先展示，确认后才写入工作区。"}
            </div>
          </>
        )}
        {generating && (
          <div className="ai-progress" role="status">
            <LoaderCircle className="spinning" size={17} />
            <span>{structured ? "正在整理可执行操作…" : "正在生成建议…"}</span>
            <button
              aria-label="停止生成"
              onClick={() => controller.current?.abort()}
            >
              <Square size={13} />
              停止
            </button>
          </div>
        )}
        {historySource?.issue && (
          <div className="ai-error" role="alert">
            {historySource.issue}
          </div>
        )}
        {error && (
          <div className="ai-error" role="alert">
            {error}
          </div>
        )}
        {preview && !structured && (
          <section className="ai-output">
            <div className="eyebrow">
              {status === "ready" ? "修改预览" : "生成内容"}
            </div>
            <p>{preview}</p>
          </section>
        )}
        {structured && generating && (
          <div className="stream-counter">
            正在接收模型输出 · {output.length} 字符
          </div>
        )}
        {proposal && (
          <section className="proposal">
            <div className="eyebrow">
              {proposal.type === "create_tasks"
                ? "拟创建任务"
                : proposal.type === "schedule_tasks"
                  ? "拟调整排期"
                  : "拟修改文档"}
            </div>
            {pilotReview && hasActionItems && !reviewed.length && (
              <p>没有找到明确的行动项。</p>
            )}
            {pilotReview && status === "ready"
              ? reviewed.map((item) => (
                  <div className="proposal-task" key={item.index}>
                    <div className="pilot-review">
                      <label>
                        <input
                          type="checkbox"
                          checked={item.selected}
                          disabled={!!decision}
                          onChange={(event) =>
                            editItem(item.index, {
                              selected: event.target.checked,
                            })
                          }
                        />
                        采用第 {item.index + 1} 条
                      </label>
                      <label>
                        行动项名称
                        <input
                          aria-label={`行动项名称 ${item.index + 1}`}
                          value={item.title}
                          maxLength={180}
                          disabled={!item.selected || !!decision}
                          onChange={(event) =>
                            editItem(item.index, { title: event.target.value })
                          }
                        />
                      </label>
                      <label>
                        负责人
                        <select
                          aria-label={`行动项负责人 ${item.index + 1}`}
                          value={item.assignee ?? ""}
                          disabled={!item.selected || !!decision}
                          onChange={(event) =>
                            editItem(item.index, {
                              assignee: event.target.value || null,
                            })
                          }
                        >
                          <option value="">未分配</option>
                          {pilotReview.members
                            .filter((person) => person.role !== "viewer")
                            .map((person) => (
                              <option value={person.id} key={person.id}>
                                {person.name}
                              </option>
                            ))}
                        </select>
                      </label>
                      <label>
                        截止日期
                        <input
                          type="date"
                          aria-label={`行动项截止日期 ${item.index + 1}`}
                          value={item.due_at?.slice(0, 10) ?? ""}
                          disabled={!item.selected || !!decision}
                          onChange={(event) =>
                            editItem(item.index, {
                              due_at: event.target.value
                                ? event.target.value + "T18:00:00+08:00"
                                : null,
                            })
                          }
                        />
                      </label>
                      <blockquote>{item.evidence}</blockquote>
                    </div>
                  </div>
                ))
              : proposal.tasks?.map((t, i) => (
                  <div className="proposal-task" key={i}>
                    <ListChecks size={15} />
                    <div>
                      <strong>{t.title}</strong>
                      <small>
                        {pilotReview
                          ? (pilotReview.members.find(
                              (person) => person.id === t.assignee,
                            )?.name ?? "未分配")
                          : t.assignee === "lin"
                            ? "林知夏"
                            : "陈屿"}{" "}
                        ·{" "}
                        {t.due_at
                          ? new Date(t.due_at).toLocaleDateString("zh-CN")
                          : "未指定截止日期"}
                      </small>
                    </div>
                  </div>
                ))}
            {proposal.schedules?.map((s) => (
              <div className="proposal-task" key={s.id}>
                <CalendarDays size={15} />
                <div>
                  <strong>{s.title || "任务排期"}</strong>
                  <small>
                    {s.assignee === "chen" ? "陈屿" : "林知夏"} ·{" "}
                    {new Date(s.start_at).toLocaleString("zh-CN", {
                      timeZone: "Asia/Shanghai",
                    })}{" "}
                    至{" "}
                    {new Date(s.end_at).toLocaleTimeString("zh-CN", {
                      timeZone: "Asia/Shanghai",
                    })}{" "}
                    · 北京时间
                  </small>
                </div>
              </div>
            ))}
            {documentTitle && proposal.type === "append_document" && (
              <p>
                追加到《{documentTitle}》末尾。应用前会检查文档是否发生变化。
              </p>
            )}
            {documentTitle &&
              proposal.type === "replace_paragraph" &&
              proposal.blockIndex !== undefined && (
                <p>
                  替换《{documentTitle}》的第 {proposal.blockIndex + 1} 段。
                  应用前会检查文档是否发生变化。
                </p>
              )}
            {status === "ready" && (
              <>
                {hasActionItems &&
                  historySource?.title &&
                  !historySource.issue &&
                  sources.length > 0 && (
                    <p>将根据《{historySource.title}》的快照创建团队任务。</p>
                  )}
                {hasActionItems && !pilotReview && (
                  <p className="ai-explain">
                    已连接的手机也可以审阅这批行动项。
                  </p>
                )}
                <button
                  className="primary apply-button"
                  disabled={
                    readonly ||
                    !!decision ||
                    !!historySource?.issue ||
                    (!!pilotReview &&
                      (!reviewed.some((task) => task.selected) ||
                        reviewed.some(
                          (task) => task.selected && !task.title.trim(),
                        )))
                  }
                  onClick={() => void decide("apply")}
                >
                  <Check size={15} />
                  确认应用
                </button>
              </>
            )}
            {decision && (
              <div className="ai-progress" role="status">
                <LoaderCircle className="spinning" size={16} />
                {decisions[decision].pending}
              </div>
            )}
            {status === "applied" && (
              <>
                <div className="applied-status">
                  <Check size={16} />
                  已应用到工作区
                </div>
                <button
                  className="text-button"
                  disabled={readonly || !!decision}
                  onClick={() => void decide("undo")}
                >
                  <RotateCcw size={14} />
                  撤销本次修改
                </button>
              </>
            )}
            {status === "undone" && (
              <div className="applied-status">本次修改已撤销</div>
            )}
            {status === "ready" && (
              <button
                className="text-button"
                disabled={readonly || !!decision}
                onClick={() => void decide("reject")}
              >
                放弃本条建议
              </button>
            )}
            {status === "rejected" && (
              <div className="applied-status">已放弃，工作区未修改</div>
            )}
          </section>
        )}
        {sources.length > 0 && (
          <details className="ai-sources">
            <summary>{sources.length} 个上下文来源</summary>
            {sources.map((s, i) => (
              <div key={s.id}>
                <strong>
                  [{i + 1}]{" "}
                  {mode === "schedule"
                    ? "任务快照"
                    : mode === "summary"
                      ? "团队消息"
                      : documentTitle
                        ? `《${documentTitle}》来源文档快照`
                        : "来源文档快照（未核实）"}
                </strong>
                <p>{s.text}</p>
              </div>
            ))}
          </details>
        )}
        <button
          className="history-button"
          disabled={generating || !!decision}
          onClick={async () => {
            try {
              setHistory(
                await api("/runs", { workspaceId, cache: "no-store" }),
              );
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          <History size={15} />
          查看我的运行记录
          <ChevronRight size={14} />
        </button>
        {history && (
          <div className="run-history">
            {history.length === 0 && <p>还没有运行记录。</p>}
            {history.map((run) => (
              <button
                key={run.id}
                disabled={generating || !!decision}
                onClick={() => void openRun(run)}
              >
                <span>
                  {modes[run.mode as keyof typeof modes]}
                  <small>
                    {new Date(run.created_at).toLocaleTimeString("zh-CN")}
                  </small>
                </span>
                <span>
                  {{
                    ready: "待确认",
                    applied: "已应用",
                    failed: "失败",
                    cancelled: "已停止",
                    running: "生成中",
                    undone: "已撤销",
                    rejected: "已放弃",
                  }[run.status] || run.status}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
      <footer>
        <span className="green-dot" />
        真实模型输出 · 请核对事实与操作范围
      </footer>
    </aside>
  );
}
