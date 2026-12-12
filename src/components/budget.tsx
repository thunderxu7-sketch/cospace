"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  createUniver,
  LocaleType,
  type ICellData,
  type IWorkbookData,
} from "@univerjs/presets";
import { UniverSheetsCorePreset } from "@univerjs/preset-sheets-core";
import zhCN from "@univerjs/preset-sheets-core/locales/zh-CN";
import "@univerjs/preset-sheets-core/lib/index.css";
import { Save, Download, RefreshCw, Sheet } from "lucide-react";
import { api } from "@/lib/api";
type Spreadsheet = ReturnType<typeof createUniver>["univerAPI"];
type Workbook = ReturnType<Spreadsheet["createWorkbook"]>;
function initialBudget(team: boolean): Partial<IWorkbookData> {
  const name = team ? "工作区预算" : "发布预算";
  function estimate(row: number, item: string, hours: number, rate: number) {
    const cells: Record<number, ICellData> = {
      2: { s: "currency" },
      3: { f: `=B${row}*C${row}`, s: "currency" },
    };
    if (!team) {
      cells[0] = { v: item };
      cells[1] = { v: hours };
      cells[2].v = rate;
    }
    return cells;
  }
  return {
    id: "budget",
    name,
    locale: LocaleType.ZH_CN,
    sheetOrder: ["budget-sheet"],
    styles: {
      header: { bg: { rgb: "#EAF2ED" }, bl: 1 },
      currency: { n: { pattern: "¥#,##0.00" } },
    },
    sheets: {
      "budget-sheet": {
        id: "budget-sheet",
        name,
        rowCount: 100,
        columnCount: 15,
        defaultColumnWidth: 115,
        defaultRowHeight: 30,
        columnData: { 0: { w: 220 } },
        cellData: {
          0: {
            0: { v: "工作事项", s: "header" },
            1: { v: "工时", s: "header" },
            2: { v: "每小时成本", s: "header" },
            3: { v: "小计", s: "header" },
          },
          1: estimate(2, "交互与视觉设计", 16, 200),
          2: estimate(3, "协作与工作流开发", 32, 250),
          3: estimate(4, "验证与体验走查", 12, 180),
          5: {
            0: { v: "预算合计", s: "header" },
            1: { f: "=SUM(B2:B4)" },
            3: { f: "=SUM(D2:D4)", s: "currency" },
          },
        },
      },
    },
  };
}
async function finishCell(book: Workbook) {
  if (
    book.isCellEditing() &&
    !(await book.endEditingAsync(true)) &&
    book.isCellEditing()
  )
    throw new Error("请先完成当前单元格的编辑。");
}
export default function Budget({
  readonly,
  workspaceId,
  onLeaveGuard,
}: {
  readonly: boolean;
  workspaceId?: string;
  onLeaveGuard?: (guard: (() => boolean) | null) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const workbook = useRef<Workbook | null>(null);
  const editable = useRef(!readonly);
  const formula = useRef<ReturnType<Spreadsheet["getFormula"]> | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const [reload, setReload] = useState(0);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "failed">(
    "idle",
  );
  const busy = saveState === "saving";

  useLayoutEffect(() => {
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    if (saveState !== "idle")
      window.addEventListener("beforeunload", beforeUnload);
    onLeaveGuard?.(() => {
      if (saveState === "saving") return false;
      if (saveState === "idle") return true;
      if (
        !window.confirm(
          "预算尚未保存。离开将丢弃本地修改，如需保留请先导出副本。确认离开？",
        )
      )
        return false;
      // A confirmed workspace switch or sign-out also reloads the page.
      window.removeEventListener("beforeunload", beforeUnload);
      return true;
    });
    return () => {
      onLeaveGuard?.(null);
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [onLeaveGuard, saveState]);

  useLayoutEffect(() => {
    editable.current = !readonly;
    workbook.current?.setEditable(!readonly);
  }, [readonly]);

  useEffect(() => {
    let stop = false;
    let dispose: (() => void) | undefined;
    const loading = new AbortController();
    setVersion(0);
    setSaveState("idle");
    setError("");
    setSaved("");
    const showError = (cause: Error) => {
      if (!stop) setError(cause.message);
    };
    api<{ snapshot: IWorkbookData | null; version: number }>("/budget", {
      workspaceId,
      signal: loading.signal,
    })
      .then(async (data) => {
        if (stop || !container.current) return;
        const root = document.documentElement;
        const { univer, univerAPI } = createUniver({
          locale: LocaleType.ZH_CN,
          locales: { [LocaleType.ZH_CN]: zhCN },
          darkMode: root.dataset.theme === "dark",
          presets: [UniverSheetsCorePreset({ container: container.current })],
        });
        dispose = () => univer.dispose();
        const book = univerAPI.createWorkbook(
          data.snapshot ?? initialBudget(!!workspaceId),
        );
        book.setEditable(editable.current);
        workbook.current = book;
        async function syncTheme() {
          if ((root.dataset.theme === "dark") === univerAPI.isDarkMode())
            return;
          await finishCell(book);
          if (!stop) univerAPI.toggleDarkMode(root.dataset.theme === "dark");
        }
        const themeObserver = new MutationObserver(() => {
          void syncTheme().catch(showError);
        });
        themeObserver.observe(root, {
          attributes: true,
          attributeFilter: ["data-theme"],
        });
        dispose = () => {
          themeObserver.disconnect();
          univer.dispose();
        };
        formula.current = univerAPI.getFormula();
        await formula.current.onCalculationResultApplied(15000);
        if (!stop) setVersion(data.version);
      })
      .catch(showError);
    return () => {
      stop = true;
      loading.abort();
      dispose?.();
      workbook.current = null;
      formula.current = null;
    };
  }, [reload, workspaceId]);
  async function snapshot() {
    const book = workbook.current;
    if (!book) throw new Error("预算表正在载入。");
    await finishCell(book);
    await formula.current?.onCalculationResultApplied(15000);
    if (book !== workbook.current) throw new Error("预算工作区已切换。");
    return book.save();
  }
  return (
    <section className="budget-view">
      <div className="section-toolbar">
        <div>
          <Sheet size={17} />
          <strong>{workspaceId ? "工作区预算" : "发布预算"}</strong>
          <span className="muted">公式与费用估算</span>
        </div>
        <div>
          <button
            className="text-button"
            disabled={!version}
            onClick={async () => {
              try {
                const blob = new Blob(
                  [JSON.stringify(await snapshot(), null, 2)],
                  { type: "application/json" },
                );
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = "CoSpace-预算副本.json";
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : "导出失败");
              }
            }}
          >
            <Download size={14} />
            导出副本
          </button>
          <button
            className="icon-button"
            aria-label="重新加载预算"
            disabled={busy}
            onClick={() => {
              if (
                window.confirm("重新加载将丢弃尚未保存的本地修改，是否继续？")
              ) {
                setError("");
                setSaved("");
                setReload((n) => n + 1);
              }
            }}
          >
            <RefreshCw size={15} />
          </button>
          <button
            className="primary"
            disabled={readonly || busy || !version}
            onClick={async () => {
              setSaveState("saving");
              setError("");
              setSaved("");
              try {
                const result = await api<{ version: number }>("/budget", {
                  method: "PUT",
                  workspaceId,
                  body: JSON.stringify({
                    version,
                    snapshot: await snapshot(),
                  }),
                });
                setVersion(result.version);
                setSaved("已保存 " + new Date().toLocaleTimeString("zh-CN"));
                setSaveState("idle");
              } catch (e) {
                setSaveState("failed");
                setError(e instanceof Error ? e.message : "预算保存失败。");
              }
            }}
          >
            <Save size={14} />
            {busy ? "保存中…" : "保存预算"}
          </button>
        </div>
      </div>
      <div className="budget-note">
        支持公式、区域选择与复制粘贴。
        {readonly
          ? "当前为只读模式。"
          : "修改后点击保存；其他成员已保存新版本时会提示冲突。"}
        <span role="status">
          {busy
            ? "请等待保存完成后再离开"
            : saveState === "failed"
              ? "尚未保存，可导出副本"
              : saved || "当前版本 " + (version || "…")}
        </span>
      </div>
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
      <div className="univer-container" ref={container} inert={busy} />
    </section>
  );
}
