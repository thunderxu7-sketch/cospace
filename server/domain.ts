import { createHash } from "node:crypto";
import { z } from "zod";
export const digest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const taskPatch = z
  .object({
    version: z.number().int().positive(),
    title: z.string().trim().min(1).max(180).optional(),
    assignee: z
      .union([z.uuid(), z.enum(["lin", "chen", "guest"])])
      .nullable()
      .optional(),
    status: z.enum(["todo", "doing", "done"]).optional(),
    priority: z.enum(["high", "medium", "low"]).optional(),
    due_at: z.string().datetime({ offset: true }).nullable().optional(),
    start_at: z.string().datetime({ offset: true }).nullable().optional(),
    end_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();
export function validWindow(start: string | null, end: string | null) {
  return (
    (!start && !end) ||
    (!!start && !!end && new Date(end).getTime() > new Date(start).getTime())
  );
}
export function overlaps(
  a: {
    start_at: string | null;
    end_at: string | null;
    assignee: string | null;
  },
  b: {
    start_at: string | null;
    end_at: string | null;
    assignee: string | null;
  },
) {
  return (
    !!a.assignee &&
    a.assignee === b.assignee &&
    !!a.start_at &&
    !!a.end_at &&
    !!b.start_at &&
    !!b.end_at &&
    Date.parse(a.start_at) < Date.parse(b.end_at) &&
    Date.parse(b.start_at) < Date.parse(a.end_at)
  );
}
export function textFromXml(node: any): string {
  if (typeof node.toDelta === "function")
    return node
      .toDelta()
      .map((part: { insert: unknown }) =>
        typeof part.insert === "string" ? part.insert : "",
      )
      .join("");
  if (typeof node.toArray !== "function") return node.toString();
  return node
    .toArray()
    .map((child: any) => textFromXml(child))
    .join(["paragraph", "heading"].includes(node.nodeName) ? "" : "\n");
}
export const aiTasks = z.object({
  tasks: z
    .array(
      z.object({
        title: z.string().min(1).max(180),
        assignee: z.enum(["lin", "chen"]),
        due_at: z.string().nullable().optional(),
      }),
    )
    .min(1)
    .max(8),
});

export interface ScheduleTaskCandidate {
  id: string;
  title: string;
  assignee: string | null;
  version: number;
  start_at: string | null;
  end_at: string | null;
}

const scheduleItems = z
  .array(
    z.object({
      id: z.string(),
      start_at: z.iso.datetime({ offset: true }),
      end_at: z.iso.datetime({ offset: true }),
    }),
  )
  .min(1)
  .max(30);

export function validateScheduleProposal(
  raw: unknown,
  tasks: ScheduleTaskCandidate[],
) {
  const parsed = scheduleItems.safeParse(raw);
  if (!parsed.success) throw new Error("排期输出格式不正确");
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const proposed = new Set<string>();
  const schedules = parsed.data.map((item) => {
    const task = byId.get(item.id);
    if (
      !task ||
      proposed.has(task.id) ||
      !validWindow(item.start_at, item.end_at)
    ) {
      throw new Error("模型排期包含无效任务或时间");
    }
    proposed.add(task.id);
    return {
      id: task.id,
      title: task.title,
      version: task.version,
      ...(task.assignee ? { assignee: task.assignee } : {}),
      start_at: new Date(item.start_at).toISOString(),
      end_at: new Date(item.end_at).toISOString(),
    };
  });
  const windows = schedules.map((s) => ({
    ...s,
    assignee: s.assignee ?? null,
  }));
  const existing = tasks.filter((t) => !proposed.has(t.id));
  if (
    windows.some(
      (slot, i) =>
        windows.slice(i + 1).some((other) => overlaps(slot, other)) ||
        existing.some((other) => overlaps(slot, other)),
    )
  ) {
    throw new Error("模型排期存在同一成员的时间冲突，请重新生成。");
  }
  return schedules;
}
