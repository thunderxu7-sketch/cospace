"use client";

import dynamic from "next/dynamic";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLeaveGuard } from "@/lib/use-leave-guard";
import {
  Aperture,
  CheckCheck,
  FileText,
  ListChecks,
  LogOut,
  Plus,
  Sheet,
  Sparkles,
  UserPlus,
  Users,
} from "lucide-react";
import { api } from "@/lib/api";
import type { DocContext, DocMeta, Task, Workspace } from "@/lib/types";
import AiPanel from "./ai-panel";
import Tasks from "./tasks";
import ThemeSwitcher from "./theme-switcher";

const Editor = dynamic(() => import("./editor"), { ssr: false });
const Budget = dynamic(() => import("./budget"), {
  ssr: false,
  loading: () => <p role="status">正在载入预算表…</p>,
});
const sections = [
  { id: "documents", label: "文档", Icon: FileText },
  { id: "tasks", label: "任务", Icon: ListChecks },
  { id: "budget", label: "预算", Icon: Sheet },
  { id: "members", label: "成员", Icon: Users },
] as const;
const roleNames = { owner: "管理员", editor: "编辑者", viewer: "只读成员" };
const firstDocumentSteps = [
  {
    Icon: FileText,
    title: "一起写纪要",
    hint: "写清谁负责、做什么、何时完成。",
  },
  {
    Icon: Sparkles,
    title: "提取行动项",
    hint: "文档显示「已保存」后，点击「提取行动项」。",
  },
  {
    Icon: CheckCheck,
    title: "确认并同步",
    hint: "核对建议并点击「确认应用」，再到「任务」查看。",
  },
];
type Invitation = {
  id: string;
  email: string;
  role: keyof typeof roleNames;
  expires_at: string;
};

export default function PilotWorkspace({
  data,
  online,
  updateTask,
}: {
  data: Workspace;
  online: boolean;
  updateTask: (task: Task, patch: Partial<Task>) => Promise<void>;
}) {
  const client = useQueryClient();
  const [view, setView] = useState<(typeof sections)[number]["id"]>(() => {
    const tab = new URLSearchParams(window.location.search).get("view");
    return sections.find(({ id }) => id === tab)?.id ?? "documents";
  });
  const inviteEmail = useRef<HTMLInputElement>(null);
  const { canLeave, onLeaveGuard } = useLeaveGuard();
  const [id, setId] = useState(data.documents[0]?.id);
  const [review, setReview] = useState<{
    document: DocMeta;
    context: DocContext;
  } | null>(null);
  const [documentForm, setDocumentForm] = useState<{
    id?: string;
    title: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const document =
    data.documents.find((item) => item.id === id) ?? data.documents[0];
  // Keep the active editor even if a collaborator adds a document
  // that sorts before it. This also covers an initially empty workspace.
  const selectedId = document?.id;
  useEffect(() => {
    if (selectedId && !id) setId(selectedId);
  }, [selectedId, id]);
  const readonly = data.user.role === "viewer";
  const owner = data.user.role === "owner";
  const workspaceId = data.workspace.id;
  const invitations = useQuery({
    queryKey: ["invitations", workspaceId],
    queryFn: () => api<Invitation[]>("/invitations", { workspaceId }),
    enabled: owner && view === "members",
  });

  const refresh = () => client.invalidateQueries({ queryKey: ["workspace"] });
  function openSection(tab: typeof view) {
    if (tab !== view && !canLeave()) return;
    const url = new URL(window.location.href);
    if (tab === "documents") url.searchParams.delete("view");
    else url.searchParams.set("view", tab);
    window.history.replaceState(window.history.state, "", url);
    setView(tab);
    setDocumentForm(null);
    setError("");
    setNotice("");
  }
  async function act(use: () => Promise<unknown>, success = "") {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await use();
      setNotice(success);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "暂时无法操作，请重试。",
      );
    } finally {
      setBusy(false);
    }
  }
  function saveDocument(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!documentForm) return;
    const { id: targetId, title } = documentForm;
    if (!targetId && !canLeave()) return;
    void act(async () => {
      const saved = await api<DocMeta>(
        targetId ? "/documents/" + targetId : "/documents",
        {
          method: targetId ? "PATCH" : "POST",
          workspaceId,
          body: JSON.stringify({ title }),
        },
      );
      await refresh();
      if (!targetId && canLeave()) setId(saved.id);
      if (!targetId) setReview(null);
      setDocumentForm(null);
    });
  }
  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    void act(async () => {
      await api("/invitations", {
        method: "POST",
        workspaceId,
        body: JSON.stringify({
          email: values.get("email"),
          role: values.get("role"),
        }),
      });
      form.reset();
      await invitations.refetch();
    }, "邀请邮件已发出。");
  }

  const titleForm = documentForm && (
    <form
      className="pilot-form pilot-inline-form"
      onSubmit={saveDocument}
      key={documentForm.id ?? "create"}
    >
      <label>
        文档名称
        <input
          name="title"
          maxLength={120}
          required
          autoFocus
          placeholder="例如：本周团队会议纪要"
          value={documentForm.title}
          onChange={(event) =>
            setDocumentForm({
              ...documentForm,
              title: event.currentTarget.value,
            })
          }
        />
      </label>
      <button className="primary" disabled={busy}>
        保存名称
      </button>
      <button
        className="text-button"
        type="button"
        onClick={() => setDocumentForm(null)}
      >
        取消
      </button>
    </form>
  );

  return (
    <div className={"workspace pilot-workspace" + (review ? " has-ai" : "")}>
      <aside className="pilot-sidebar">
        <a
          className="brand"
          href="/"
          aria-label="CoSpace 首页"
          onClick={(event) => {
            if (!canLeave()) event.preventDefault();
          }}
        >
          <span className="brand-mark" aria-hidden="true">
            <Aperture size={22} />
          </span>
          CoSpace
        </a>
        {data.workspaces.length > 1 && (
          <label className="pilot-form">
            切换工作区
            <select
              aria-label="切换工作区"
              value={data.workspace.id}
              disabled={busy}
              onChange={(event) => {
                const target = event.target.value;
                if (!canLeave()) return;
                void act(async () => {
                  await api(`/workspaces/${target}/switch`, {
                    method: "POST",
                    workspaceId,
                  });
                  client.clear();
                  window.location.reload();
                });
              }}
            >
              {data.workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <nav aria-label="工作区导航">
          {sections.map(({ id: tab, label, Icon }) => (
            <button
              key={tab}
              aria-current={view === tab ? "page" : undefined}
              onClick={() => openSection(tab)}
            >
              <Icon size={17} aria-hidden="true" /> {label}
            </button>
          ))}
        </nav>
        <div className="sidebar-theme-row">
          <ThemeSwitcher />
        </div>
        <div className="pilot-user">
          <span className="pilot-identity">
            <strong>{data.user.name}</strong>
            <small>{roleNames[data.user.role]}</small>
          </span>
          <button
            className="icon-button"
            aria-label="退出登录"
            title="退出登录"
            onClick={() => {
              if (!canLeave()) return;
              void act(async () => {
                await api("/logout", { method: "POST" });
                client.clear();
                window.location.reload();
              });
            }}
          >
            <LogOut size={17} aria-hidden="true" />
          </button>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <h1 title={data.workspace.name}>{data.workspace.name}</h1>
          <span className={"connection " + (online ? "online" : "")}>
            <i />
            {online ? "实时连接" : "正在重连"}
          </span>
        </header>
        <div className="pilot-content">
          {error && (
            <p className="inline-error" role="alert">
              {error}
            </p>
          )}
          {notice && <p role="status">{notice}</p>}
          {view === "documents" && (
            <>
              {document && (
                <div className="section-toolbar pilot-document-toolbar">
                  <div>
                    <label>
                      打开文档
                      <select
                        aria-label="打开文档"
                        value={document.id}
                        onChange={(event) => {
                          if (!canLeave()) return;
                          setId(event.target.value);
                          setReview(null);
                          setDocumentForm(null);
                        }}
                      >
                        {data.documents.map((item) => (
                          <option value={item.id} key={item.id}>
                            {item.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {!readonly && (
                    <div>
                      <button
                        className="text-button"
                        onClick={() =>
                          setDocumentForm({
                            id: document.id,
                            title: document.title,
                          })
                        }
                      >
                        重命名
                      </button>
                      <button
                        className="primary"
                        onClick={() => setDocumentForm({ title: "" })}
                      >
                        <Plus size={15} aria-hidden="true" /> 新建文档
                      </button>
                    </div>
                  )}
                </div>
              )}
              {document && titleForm}
              {document ? (
                <Editor
                  key={document.id}
                  id={document.id}
                  title={document.title}
                  user={data.user}
                  pilot
                  workspaceId={workspaceId}
                  onLeaveGuard={onLeaveGuard}
                  onAi={(context) => setReview({ document, context })}
                />
              ) : (
                <section
                  className="pilot-welcome"
                  aria-labelledby="pilot-start-title"
                >
                  <span className="pilot-welcome-icon" aria-hidden="true">
                    <FileText size={27} />
                  </span>
                  <h2 id="pilot-start-title">
                    {readonly
                      ? "等待团队共享第一份文档"
                      : "从第一份会议纪要开始"}
                  </h2>
                  <p>
                    {readonly
                      ? "你是只读成员。团队创建文档后就能在这里阅读，也可以到任务页查看已确认的行动项。"
                      : "创建一份共享文档，和同事记下会议决定，再把要做的事同步到团队任务。"}
                  </p>
                  {titleForm || (
                    <div className="pilot-welcome-actions">
                      {readonly ? (
                        <button
                          className="secondary"
                          onClick={() => openSection("tasks")}
                        >
                          查看任务
                        </button>
                      ) : (
                        <button
                          className="primary"
                          onClick={() => setDocumentForm({ title: "" })}
                        >
                          <Plus size={16} aria-hidden="true" /> 新建文档
                        </button>
                      )}
                      {owner && (
                        <button
                          className="secondary"
                          onClick={() => {
                            openSection("members");
                            requestAnimationFrame(() =>
                              inviteEmail.current?.focus(),
                            );
                          }}
                        >
                          <UserPlus size={16} aria-hidden="true" /> 邀请成员
                        </button>
                      )}
                    </div>
                  )}
                  {!readonly && (
                    <ol
                      className="pilot-start-steps"
                      aria-label="从纪要到任务的步骤"
                    >
                      {firstDocumentSteps.map(({ Icon, title, hint }) => (
                        <li key={title}>
                          <Icon size={18} aria-hidden="true" />
                          <strong>{title}</strong>
                          <p>{hint}</p>
                        </li>
                      ))}
                    </ol>
                  )}
                </section>
              )}
            </>
          )}
          {view === "tasks" && (
            <Tasks
              data={data}
              readonly={readonly}
              update={updateTask}
              onAi={() => {
                openSection("documents");
                if (!document && !readonly) setDocumentForm({ title: "" });
              }}
            />
          )}
          {view === "budget" && (
            <Budget
              key={workspaceId}
              workspaceId={workspaceId}
              readonly={readonly}
              onLeaveGuard={onLeaveGuard}
            />
          )}
          {view === "members" && (
            <section className="pilot-members">
              <h2>工作区成员</h2>
              <ul>
                {data.members.map((person) => (
                  <li key={person.id}>
                    <span>
                      {person.name} · {roleNames[person.role]}
                    </span>
                    {owner && person.role !== "owner" && (
                      <button
                        className="text-button"
                        disabled={busy}
                        aria-label={`移除 ${person.name}`}
                        onClick={() =>
                          void act(async () => {
                            await api("/members/" + person.id, {
                              method: "DELETE",
                              workspaceId,
                            });
                            await refresh();
                          }, "成员已移除。")
                        }
                      >
                        移除
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              {owner && (
                <>
                  <form
                    className="pilot-form pilot-inline-form"
                    onSubmit={invite}
                  >
                    <label>
                      邀请邮箱
                      <input
                        ref={inviteEmail}
                        name="email"
                        type="email"
                        required
                        maxLength={254}
                      />
                    </label>
                    <label>
                      角色
                      <select name="role" aria-label="角色">
                        <option value="editor">编辑者</option>
                        <option value="viewer">只读成员</option>
                      </select>
                    </label>
                    <button className="primary" disabled={busy}>
                      发送邀请
                    </button>
                  </form>
                  {invitations.error && (
                    <p className="inline-error" role="alert">
                      {invitations.error.message}
                    </p>
                  )}
                  {!!invitations.data?.length && (
                    <ul aria-label="待接受邀请">
                      {invitations.data.map((item) => (
                        <li key={item.id}>
                          <span>
                            {item.email} · {roleNames[item.role]} · 待接受
                          </span>
                          <button
                            className="text-button"
                            disabled={busy}
                            aria-label={`撤销 ${item.email} 的邀请`}
                            onClick={() =>
                              void act(async () => {
                                await api("/invitations/" + item.id, {
                                  method: "DELETE",
                                  workspaceId,
                                });
                                await invitations.refetch();
                              }, "邀请已撤销。")
                            }
                          >
                            撤销邀请
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </section>
          )}
        </div>
      </main>
      {review && (
        <AiPanel
          key={review.document.id + ":" + review.context.revision}
          initialMode="tasks"
          model={data.ai.model}
          documentId={review.document.id}
          workspaceId={workspaceId}
          context={review.context}
          readonly={readonly}
          pilotReview={{ title: review.document.title, members: data.members }}
          onClose={() => setReview(null)}
          onApplied={() => {
            void refresh();
            openSection("tasks");
          }}
        />
      )}
    </div>
  );
}
