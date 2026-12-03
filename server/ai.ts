import { randomUUID } from "node:crypto";
import {
  actionItems,
  actionItemInstruction,
  hasExplicitDate,
  modelMessages,
  summaryInstruction,
  rewriteInstruction,
} from "./ai-prompts";
import { pool, sql, workspaceSql } from "./db";
import { readDoc, readSavedDoc } from "./collab";
import {
  aiTasks,
  validateScheduleProposal,
  type ScheduleTaskCandidate,
} from "./domain";
import { pilot } from "./config";
import { ModelCall, requestModel, type Provider } from "./ai-model";
import type { Operation } from "../src/lib/types";

type Params = {
  mode: "summary" | "tasks" | "rewrite" | "schedule";
  documentId: string;
  prompt: string;
  blockIndex?: number;
  selectedText?: string;
  baseHash?: string;
};
const groqApiKey = pilot ? process.env.COSPACE_GROQ_API_KEY : undefined;
export const aiInfo: { provider: Provider; model: string } = groqApiKey
  ? {
      provider: "Groq",
      model: process.env.COSPACE_GROQ_MODEL || "openai/gpt-oss-20b",
    }
  : { provider: "Ollama", model: process.env.OLLAMA_MODEL || "qwen3:14b" };

async function startRun(
  id: string,
  userId: string,
  workspaceId: string,
  mode: Params["mode"],
  sources: unknown,
) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      "generation:" + workspaceId + ":" + userId,
    ]);
    const { rowCount } = await db.query(
      "SELECT 1 FROM runs WHERE workspace_id=$1 AND user_id=$2 AND status='running'",
      [workspaceId, userId],
    );
    if (rowCount) throw new Error("已有行动项正在提取，请等待当前请求结束。");
    await db.query(
      "INSERT INTO runs(id,user_id,workspace_id,mode,status,sources,provider,model) VALUES($1,$2,$3,$4,'running',$5,$6,$7)",
      [
        id,
        userId,
        workspaceId,
        mode,
        JSON.stringify(sources),
        aiInfo.provider,
        aiInfo.model,
      ],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

export async function generate(
  userId: string,
  workspaceId: string,
  params: Params,
  signal: AbortSignal,
  send: (event: unknown) => void,
  saved?: Awaited<ReturnType<typeof readSavedDoc>>,
) {
  const id = randomUUID();
  const doc = saved ?? (await readDoc(params.documentId));
  if (saved && !saved.text.trim()) throw new Error("请先在文档中添加内容。");
  if (saved && saved.text.length > 16_000)
    throw new Error("文档超过 16,000 字，请拆成较短文档后再提取。");
  const messages =
    params.mode === "summary"
      ? await sql(
          "SELECT m.id,m.body,u.name FROM messages m JOIN users u ON u.id=m.user_id ORDER BY m.created_at DESC LIMIT 20",
        )
      : [];
  const tasks =
    params.mode === "schedule"
      ? await workspaceSql(
          workspaceId,
          "SELECT * FROM tasks WHERE workspace_id=$1 AND status!='done' ORDER BY created_at LIMIT 30",
          [workspaceId],
        )
      : [];
  const assignees: { id: string; name: string }[] = saved
    ? await sql(
        `SELECT u.id,u.name FROM workspace_members m JOIN users u ON u.id=m.user_id
     WHERE m.workspace_id=$1 AND m.revoked_at IS NULL AND m.role<>'viewer'`,
        [workspaceId],
      )
    : [];
  const sources =
    params.mode === "summary"
      ? messages
          .reverse()
          .map((m) => ({ id: m.id, text: m.name + "：" + m.body }))
      : params.mode === "schedule"
        ? tasks.map((t) => ({
            id: t.id,
            text: JSON.stringify({
              title: t.title,
              assignee: t.assignee,
              due_at: t.due_at,
              start_at: t.start_at,
              end_at: t.end_at,
            }),
          }))
        : [{ id: params.documentId, text: doc.text }];
  await startRun(id, userId, workspaceId, params.mode, sources);
  send({ type: "start", id, sources });
  const call = new ModelCall(aiInfo.provider, aiInfo.model);
  let output = "";
  try {
    let instruction = "";
    let context = "";
    if (params.mode === "summary") {
      instruction = summaryInstruction;
      context = sources.map((s, i) => `[${i + 1}] ${s.text}`).join("\n");
    } else if (params.mode === "tasks") {
      instruction = saved
        ? actionItemInstruction(assignees)
        : '从文档中提取2到5个可执行任务。只输出JSON: {"tasks":[{"title":"任务标题","assignee":"lin或chen","due_at":null}]}。lin是林知夏，chen是陈屿。没有明确日期时due_at必须为null，不推断日期。';
      context = doc.text;
    } else if (params.mode === "rewrite") {
      if (
        !params.selectedText ||
        params.blockIndex === undefined ||
        params.baseHash !== doc.hash ||
        doc.blocks[params.blockIndex] !== params.selectedText
      )
        throw new Error("选中的文档内容已变更，请重新选择段落。");
      instruction = rewriteInstruction;
      context = params.selectedText;
    } else {
      instruction =
        '为提供的任务提出排期，只输出JSON {"schedules":[{"id":"原始任务id","start_at":"含时区ISO8601","end_at":"含时区ISO8601"}]}。安排在2026-11-23到2026-11-27北京时间9-18点，每项1小时，同一负责人时间不能重叠。必须保留完整任务id。';
      context = JSON.stringify(tasks);
    }
    const modelSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
    const structured = params.mode === "tasks" || params.mode === "schedule";
    const messages = modelMessages(
      instruction,
      saved
        ? { note: params.prompt, document: context }
        : `补充要求：${params.prompt}\n资料：\n${context.slice(0, 16000)}`,
    );
    await requestModel(call, messages, {
      apiKey: groqApiKey,
      structured,
      temperature: 0.2,
      signal: modelSignal,
      onText(text) {
        output += text;
        send({ type: "delta", text, structured });
      },
    });
    if (signal.aborted) throw new Error("已停止生成");
    let proposal: Operation;
    if (params.mode === "summary")
      proposal = {
        type: "append_document",
        documentId: params.documentId,
        baseHash: doc.hash,
        text: output,
      };
    else if (params.mode === "rewrite")
      proposal = {
        type: "replace_paragraph",
        documentId: params.documentId,
        baseHash: doc.hash,
        blockIndex: params.blockIndex,
        text: output,
      };
    else if (params.mode === "tasks" && saved) {
      const parsed = actionItems.parse(JSON.parse(output));
      proposal = {
        type: "create_tasks",
        documentId: params.documentId,
        documentRevision: saved.revision,
        tasks: parsed.tasks.map((item) => {
          if (!doc.text.includes(item.evidence))
            throw new Error("模型返回的行动项未能对应文档原文，请重试。");
          return {
            ...item,
            assignee: assignees.some((person) => person.id === item.assignee)
              ? item.assignee
              : null,
            due_at:
              item.due_at && hasExplicitDate(item.evidence, item.due_at)
                ? item.due_at + "T18:00:00+08:00"
                : null,
          };
        }),
      };
    } else if (params.mode === "tasks") {
      const parsed = aiTasks.parse(JSON.parse(output));
      proposal = {
        type: "create_tasks",
        tasks: parsed.tasks.map((t) => ({
          ...t,
          due_at:
            t.due_at && Number.isFinite(Date.parse(t.due_at))
              ? new Date(t.due_at).toISOString()
              : null,
        })),
      };
    } else {
      const parsed = JSON.parse(output);
      const schedules = validateScheduleProposal(
        parsed.schedules,
        tasks as ScheduleTaskCandidate[],
      );
      // The model only sees 30 candidates. Other tasks can still reserve a slot.
      const conflicts = await workspaceSql(
        workspaceId,
        `
        SELECT 1 FROM tasks t JOIN jsonb_to_recordset($2::jsonb)
          AS p(assignee text, start_at timestamptz, end_at timestamptz)
          ON t.assignee=p.assignee AND t.start_at<p.end_at AND t.end_at>p.start_at
        WHERE t.workspace_id=$1 AND NOT (t.id=ANY($3::uuid[])) LIMIT 1`,
        [workspaceId, JSON.stringify(schedules), schedules.map((s) => s.id)],
      );
      if (conflicts.length)
        throw new Error("模型排期存在同一成员的时间冲突，请重新生成。");
      proposal = { type: "schedule_tasks", schedules };
    }
    const telemetry = call.telemetry();
    const {
      ttftMs,
      latencyMs,
      promptTokens,
      completionTokens,
      estimatedCostUsd,
      retryCount,
    } = telemetry;
    await sql(
      `UPDATE runs
       SET status='ready',output=$2,proposal=$3,ttft_ms=$4,latency_ms=$5,
           prompt_tokens=$6,completion_tokens=$7,estimated_cost_usd=$8,retry_count=$9
       WHERE id=$1`,
      [
        id,
        output,
        JSON.stringify(proposal),
        ttftMs,
        latencyMs,
        promptTokens,
        completionTokens,
        estimatedCostUsd,
        retryCount,
      ],
    );
    send({
      type: "proposal",
      id,
      proposal,
      output,
      telemetry,
    });
  } catch (error) {
    const message = signal.aborted
      ? "已停止生成"
      : error instanceof Error
        ? error.message
        : "生成失败";
    const {
      ttftMs,
      latencyMs,
      promptTokens,
      completionTokens,
      estimatedCostUsd,
      retryCount,
    } = call.telemetry();
    await sql(
      `UPDATE runs
       SET status=$2,output=$3,error=$4,ttft_ms=$5,latency_ms=$6,
           prompt_tokens=$7,completion_tokens=$8,estimated_cost_usd=$9,retry_count=$10
       WHERE id=$1`,
      [
        id,
        signal.aborted ? "cancelled" : "failed",
        output,
        message,
        ttftMs,
        latencyMs,
        promptTokens,
        completionTokens,
        estimatedCostUsd,
        retryCount,
      ],
    );
    send({ type: "error", id, message });
  }
}
