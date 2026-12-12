"use client";
import { useEffect, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import { TableKit } from "@tiptap/extension-table";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { IndexeddbPersistence } from "y-indexeddb";
import * as Y from "yjs";
import {
  Bold,
  Italic,
  Heading2,
  List,
  ListOrdered,
  Undo2,
  Redo2,
  Sparkles,
  FileText,
  Table2,
} from "lucide-react";
import { api, websocketUrl } from "@/lib/api";
import { trackDocumentSync } from "@/lib/document-sync";
import type { Member, DocContext } from "@/lib/types";

export default function DocumentEditor(props: {
  id: string;
  title: string;
  user: Member;
  onAi: (context: DocContext) => void;
  pilot?: boolean;
  workspaceId?: string;
  onLeaveGuard?: (guard: (() => boolean) | null) => void;
}) {
  const [resource, setResource] = useState<{
    doc: Y.Doc;
    provider: HocuspocusProvider;
    canLeave: () => boolean;
  } | null>(null);
  const [status, setStatus] = useState("正在连接");
  const [ready, setReady] = useState(false);
  const [revision, setRevision] = useState<number | null>(null);
  useEffect(() => {
    const doc = new Y.Doc();
    const cache = props.pilot
      ? null
      : new IndexeddbPersistence(
          "cospace-" + props.user.id + "-" + props.id,
          doc,
        );
    const sync = props.pilot
      ? trackDocumentSync(
          doc,
          {
            workspaceId: props.workspaceId,
            userId: props.user.id,
            documentId: props.id,
          },
          setRevision,
        )
      : null;
    const offline = props.pilot
      ? "离线 · 请保留此页面，重连后自动同步"
      : "离线 · 更改保存在本机";
    const provider = new HocuspocusProvider({
      url: props.pilot
        ? websocketUrl("/ws/collab")
        : `ws://${window.location.hostname}:4028`,
      name: props.id,
      document: doc,
      token: async () =>
        (
          await api<{ token: string }>("/collab/token", {
            method: "POST",
            workspaceId: props.workspaceId,
            ...(props.pilot
              ? { body: JSON.stringify({ documentId: props.id }) }
              : {}),
          })
        ).token,
      onClose: () => setStatus(offline),
      onAuthenticationFailed: () => setStatus("协作授权失败，请重新登录"),
      onSynced: ({ state }) => {
        if (!state) return;
        setStatus("协作已连接");
        setReady(true);
        if (sync) {
          if (provider.authorizedScope === "read-write") sync.restore();
          void api<DocContext>("/documents/" + props.id + "/context", {
            workspaceId: props.workspaceId,
          })
            .then(sync.acceptSaved)
            .catch(() => {});
        }
      },
      onStateless: ({ payload }) => {
        sync?.acceptSaved(JSON.parse(payload));
      },
    });
    setResource({ doc, provider, canLeave: sync?.canLeave ?? (() => true) });
    return () => {
      sync?.destroy();
      provider.destroy();
      void cache?.destroy();
      doc.destroy();
    };
  }, [props.id, props.user.id, props.pilot, props.workspaceId]);
  const { onLeaveGuard } = props;
  useEffect(() => {
    if (!resource || !onLeaveGuard) return;
    onLeaveGuard(resource.canLeave);
    return () => onLeaveGuard(null);
  }, [resource, onLeaveGuard]);
  if (!resource) return <div className="loading">正在打开文档…</div>;
  return (
    <EditorBody
      {...props}
      {...resource}
      status={status}
      ready={ready}
      revision={revision}
    />
  );
}
function EditorBody({
  id,
  title,
  user,
  onAi,
  doc,
  provider,
  status,
  ready,
  pilot,
  workspaceId,
  revision,
}: {
  id: string;
  title: string;
  user: Member;
  onAi: (context: DocContext) => void;
  doc: Y.Doc;
  provider: HocuspocusProvider;
  status: string;
  ready: boolean;
  pilot?: boolean;
  workspaceId?: string;
  revision: number | null;
}) {
  const [error, setError] = useState("");
  const [, redraw] = useState(0);
  const editor = useEditor({
    immediatelyRender: false,
    editable: user.role !== "viewer",
    extensions: [
      StarterKit.configure({ undoRedo: false }),
      TableKit.configure({ table: { resizable: true } }),
      Collaboration.configure({ document: doc }),
      CollaborationCaret.configure({
        provider,
        user: { name: user.name, color: user.color },
      }),
    ],
    editorProps: {
      attributes: {
        class: "document-editor",
        "aria-label": "协作文档编辑器",
        role: "textbox",
        "aria-multiline": "true",
        "aria-readonly": String(user.role === "viewer"),
        ...(pilot && { "aria-describedby": "pilot-document-instructions" }),
      },
    },
    onSelectionUpdate: () => redraw((n) => n + 1),
    onTransaction: () => redraw((n) => n + 1),
  });
  async function ai(rewrite = false) {
    if (!editor) return;
    try {
      const requested = pilot ? Y.snapshot(doc) : null;
      const context = await api<DocContext>("/documents/" + id + "/context", {
        workspaceId,
      });
      if (doc.isDestroyed) return;
      if (
        requested &&
        (!provider.synced ||
          revision === null ||
          context.revision !== revision ||
          !Y.equalSnapshots(requested, Y.snapshot(doc)))
      ) {
        setError("请等文档保存后再提取行动项。");
        return;
      }
      if (rewrite) {
        const index = editor.state.selection.$from.index(0);
        const block = editor.state.doc.child(index);
        if (block.type.name !== "paragraph") {
          setError("请把光标放在需要改写的普通段落中。");
          return;
        }
        context.blockIndex = index;
        context.selectedText = block.textContent;
      }
      setError("");
      onAi(context);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const buttons = [
    {
      label: "加粗",
      Icon: Bold,
      active: editor?.isActive("bold"),
      action: () => editor?.chain().focus().toggleBold().run(),
    },
    {
      label: "斜体",
      Icon: Italic,
      active: editor?.isActive("italic"),
      action: () => editor?.chain().focus().toggleItalic().run(),
    },
    {
      label: "二级标题",
      Icon: Heading2,
      active: editor?.isActive("heading"),
      action: () => editor?.chain().focus().toggleHeading({ level: 2 }).run(),
    },
    {
      label: "无序列表",
      Icon: List,
      active: editor?.isActive("bulletList"),
      action: () => editor?.chain().focus().toggleBulletList().run(),
    },
    {
      label: "有序列表",
      Icon: ListOrdered,
      active: editor?.isActive("orderedList"),
      action: () => editor?.chain().focus().toggleOrderedList().run(),
    },
    {
      label: "插入表格",
      Icon: Table2,
      action: () =>
        editor
          ?.chain()
          .focus()
          .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
          .run(),
    },
    {
      label: "撤销",
      Icon: Undo2,
      action: () => editor?.chain().focus().undo().run(),
    },
    {
      label: "重做",
      Icon: Redo2,
      action: () => editor?.chain().focus().redo().run(),
    },
  ];
  const emptyPilotDocument = pilot && editor?.isEmpty;
  return (
    <div className="document-view">
      <div className="section-toolbar">
        <div>
          <FileText size={17} />
          <strong>{title}</strong>
          <span className="document-sync" role="status">
            <i />
            {pilot && status === "协作已连接"
              ? revision === null
                ? "正在保存…"
                : "已保存"
              : status}
          </span>
        </div>
        <button
          className="text-button"
          disabled={
            user.role === "viewer" ||
            !ready ||
            (pilot &&
              (emptyPilotDocument ||
                revision === null ||
                status !== "协作已连接"))
          }
          onClick={() => ai()}
        >
          <Sparkles size={14} />
          提取行动项
        </button>
      </div>
      <div className="editor-toolbar" role="toolbar" aria-label="文档格式">
        {buttons.map(({ label, Icon, action, active }) => (
          <button
            key={label}
            aria-label={label}
            title={label}
            className={"icon-button " + (active ? "active" : "")}
            onClick={action}
            disabled={user.role === "viewer" || !ready}
          >
            <Icon size={16} />
          </button>
        ))}
        <span className="toolbar-divider" />
        {!pilot && (
          <button
            className="text-button"
            disabled={user.role === "viewer" || !ready}
            onClick={() => ai(true)}
          >
            <Sparkles size={14} />
            改写当前段落
          </button>
        )}
        <span className="toolbar-note">更改自动同步</span>
      </div>
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
      <div className="document-scroll">
        <div className="document-paper">
          <h2>{title}</h2>
          {pilot && (
            <div className="doc-byline" id="pilot-document-instructions">
              {user.role === "viewer"
                ? "你可以阅读这份共享文档，在「任务」中查看已确认的行动项。"
                : "和同事一起编辑。文档显示「已保存」后即可提取行动项，核对并确认后会同步到「任务」。"}
            </div>
          )}
          {!ready && <div className="doc-loading">正在同步最新版本…</div>}
          <div className="document-input">
            {emptyPilotDocument && ready && user.role !== "viewer" && (
              <p className="pilot-writing-hint" aria-hidden="true">
                写下会议决定，例如「周五前整理试用反馈」。
              </p>
            )}
            {(!pilot || ready) && <EditorContent editor={editor} />}
          </div>
        </div>
      </div>
    </div>
  );
}
