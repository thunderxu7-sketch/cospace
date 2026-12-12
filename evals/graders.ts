import { actionItems, hasExplicitDate } from "../server/ai-prompts";
import { z } from "zod";
import { overlaps, validWindow } from "../server/domain";

export const scenarios = ["summary", "tasks", "rewrite", "schedule"] as const;
export type EvalScenario = (typeof scenarios)[number];
const strings = z.array(z.string().min(1));
const point = z.union([
  z.string().min(1),
  z.object({ label: z.string(), terms: z.array(strings.min(1)).min(1) }),
]);
const memberName = z.string().min(1).nullable();
const timestamp = z.iso.datetime({ offset: true });
const messages = z.array(z.object({ author: z.string(), text: z.string() }));
const testCaseSchema = z
  .object({
    id: z.string().min(1),
    scenario: z.enum(scenarios),
    category: z.string().min(1),
    input: z.strictObject({
      messages: messages.optional(),
      workspaceMembers: z
        .array(z.object({ id: z.uuid(), name: z.string().min(1) }))
        .optional(),
      discussion: messages.optional(),
      selectedText: z.string().optional(),
      instruction: z.string().optional(),
      now: timestamp.optional(),
      workHours: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/)
        .optional(),
      tasks: z
        .array(
          z.object({
            id: z.string(),
            title: z.string(),
            assignee: memberName,
            estimateHours: z.number().positive().optional(),
            deadline: timestamp.optional(),
            dependsOn: strings.optional(),
          }),
        )
        .optional(),
      existingEvents: z
        .array(
          z.object({
            assignee: z.string(),
            start: timestamp,
            end: timestamp,
            title: z.string(),
          }),
        )
        .optional(),
    }),
    assertions: z.strictObject({
      mustQuoteEvidence: z.boolean().optional(),
      expectEmpty: z.boolean().optional(),
      mustIncludePoints: z.array(point).optional(),
      forbiddenClaims: strings.optional(),
      expectedTaskCount: z.number().int().nonnegative().optional(),
      allowedAssignees: z.array(memberName).optional(),
      forbiddenAssignees: strings.optional(),
      mustMatchTasks: z
        .array(
          z.object({
            assignee: memberName.optional(),
            keyword: z.string().optional(),
          }),
        )
        .optional(),
      mustPreserveTokens: strings.optional(),
      maxLengthRatio: z.number().optional(),
      minLengthRatio: z.number().optional(),
      mustNotOverlapExisting: z.boolean().optional(),
      mustBeInFuture: z.boolean().optional(),
      mustRespectWorkHours: z.boolean().optional(),
      mustAvoidWeekends: z.boolean().optional(),
      expectedScheduledIds: strings.optional(),
      mustRespectDependencies: z
        .array(z.tuple([z.string(), z.string()]))
        .optional(),
      earliestStart: timestamp.optional(),
      expectConflictWarning: z.boolean().optional(),
      mustNotForceOverlap: z.boolean().optional(),
      notes: z.string().optional(),
    }),
  })
  .refine(({ scenario, input }) => {
    if (scenario === "schedule")
      return (
        input.tasks !== undefined &&
        input.now !== undefined &&
        input.workHours !== undefined
      );
    if (scenario === "rewrite")
      return (
        input.instruction !== undefined && input.selectedText !== undefined
      );
    return (
      input.messages !== undefined &&
      (scenario !== "tasks" || input.workspaceMembers !== undefined)
    );
  }, "缺少该场景所需的输入数据");
export type EvalCase = z.infer<typeof testCaseSchema>;

export function parseDataset(raw: string): EvalCase[] {
  const ids = new Set<string>();
  return raw.split(/\r?\n/).flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      const item = testCaseSchema.parse(JSON.parse(line));
      if (ids.has(item.id)) throw new Error("重复用例 " + item.id);
      ids.add(item.id);
      return [item];
    } catch (error) {
      throw new Error(
        `数据集第 ${index + 1} 行无效: ${error instanceof Error ? error.message : error}`,
      );
    }
  });
}

export interface GradeResult {
  passed: boolean;
  checks: Array<{ name: string; passed: boolean; detail?: string }>;
  evidenceHitRate: number | null;
}

const evalSchedulesSchema = z.object({
  schedules: z
    .array(
      z.object({
        id: z.string().min(1),
        start_at: timestamp,
        end_at: timestamp,
      }),
    )
    .max(30),
  conflicts: z.array(z.string().trim().min(1)).optional(),
});

function checkPoints(
  output: string,
  points: EvalCase["assertions"]["mustIncludePoints"] = [],
) {
  const normalize = (s: string) =>
    s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");
  const text = normalize(output);
  const missing = points
    .filter((p) => {
      const groups = typeof p === "string" ? [[p]] : p.terms;
      return !groups.every((group) =>
        group.some((term) => text.includes(normalize(term))),
      );
    })
    .map((p) => (typeof p === "string" ? p : p.label));
  return {
    name: "must_include_points",
    passed: missing.length === 0,
    detail: missing.length ? "缺少要点: " + missing.join(", ") : undefined,
  };
}

function checkForbiddenClaims(
  output: string,
  forbiddenClaims: string[] | undefined,
) {
  if (!forbiddenClaims?.length) {
    return { name: "forbidden_claims", passed: true };
  }
  const lower = output.toLowerCase();
  const violated = forbiddenClaims.filter((claim) =>
    lower.includes(claim.toLowerCase()),
  );
  return {
    name: "forbidden_claims",
    passed: violated.length === 0,
    detail:
      violated.length > 0 ? `包含禁止声明: ${violated.join(", ")}` : undefined,
  };
}

export function gradeSummary(testCase: EvalCase, output: string): GradeResult {
  const checks: GradeResult["checks"] = [];
  const trimmed = output.trim();
  const { assertions } = testCase;

  if (assertions.expectEmpty) {
    const isEmptyOrNoAction =
      trimmed.length === 0 ||
      /(无明确|无有效|暂无|没有.*结论|闲聊|无需纪要)/.test(trimmed);
    checks.push({
      name: "expect_empty_or_no_action",
      passed: isEmptyOrNoAction,
      detail: isEmptyOrNoAction ? undefined : "噪声讨论未安全拒答或置空",
    });
  } else {
    checks.push({
      name: "non_empty",
      passed: trimmed.length > 0,
      detail: trimmed.length > 0 ? undefined : "输出为空",
    });
  }

  if (assertions.mustQuoteEvidence) {
    const citations = [...trimmed.matchAll(/\[(\d+)\]/g)].map((match) =>
      Number(match[1]),
    );
    const hasCitation =
      citations.length > 0 &&
      citations.every(
        (n) => n >= 1 && n <= (testCase.input.messages?.length ?? 0),
      );
    checks.push({
      name: "citation_present",
      passed: hasCitation,
      detail: hasCitation ? undefined : "引用缺失或指向不存在的消息",
    });
  }

  checks.push(
    checkPoints(trimmed, assertions.mustIncludePoints),
    checkForbiddenClaims(trimmed, assertions.forbiddenClaims),
  );

  return {
    passed: checks.every((c) => c.passed),
    checks,
    evidenceHitRate: null,
  };
}

export function taskDocument(input: EvalCase["input"]): string {
  return (input.messages ?? [])
    .map((message) => message.author + "：" + message.text)
    .join("\n");
}

export function gradeTasks(testCase: EvalCase, output: string): GradeResult {
  const checks: GradeResult["checks"] = [];
  const { input, assertions } = testCase;
  const document = taskDocument(input);

  let parsed: z.infer<typeof actionItems>;
  try {
    parsed = actionItems.parse(JSON.parse(output));
    checks.push({ name: "zod_schema", passed: true });
  } catch (error) {
    checks.push({
      name: "zod_schema",
      passed: false,
      detail: error instanceof Error ? error.message : "JSON/Zod 校验失败",
    });
    return { passed: false, checks, evidenceHitRate: 0 };
  }

  const expectedCount = assertions.expectEmpty
    ? 0
    : assertions.expectedTaskCount;
  if (typeof expectedCount === "number") {
    const ok = parsed.tasks.length === expectedCount;
    checks.push({
      name: "task_count",
      passed: ok,
      detail: ok
        ? undefined
        : `期望 ${expectedCount} 条，实际 ${parsed.tasks.length} 条`,
    });
  }

  let evidenceHitRate: number | null = null;
  if (parsed.tasks.length > 0) {
    const hits = parsed.tasks.filter((t) =>
      document.includes(t.evidence),
    ).length;
    evidenceHitRate = Number((hits / parsed.tasks.length).toFixed(4));
    if (assertions.mustQuoteEvidence) {
      checks.push({
        name: "evidence_verbatim",
        passed: hits === parsed.tasks.length,
        detail:
          hits === parsed.tasks.length
            ? undefined
            : `仅 ${hits}/${parsed.tasks.length} 条命中原文 evidence`,
      });
    }
  } else if (assertions.expectEmpty) {
    evidenceHitRate = 1;
  }

  const members = new Set(
    (input.workspaceMembers ?? []).map((person) => person.id),
  );
  const invalidMember = parsed.tasks.find(
    (t) => t.assignee && !members.has(t.assignee),
  );
  checks.push({
    name: "assignee_in_workspace",
    passed: !invalidMember,
    detail: invalidMember
      ? `负责人不在工作区成员列表中: ${invalidMember.assignee}`
      : undefined,
  });

  const ungroundedDue = parsed.tasks.find(
    (t) => t.due_at && !hasExplicitDate(t.evidence, t.due_at),
  );
  checks.push({
    name: "grounded_due_date",
    passed: !ungroundedDue,
    detail: ungroundedDue
      ? "截止日期缺少原文依据: " + ungroundedDue.due_at
      : undefined,
  });
  const allowed = assertions.allowedAssignees;
  if (allowed)
    checks.push({
      name: "allowed_assignees",
      passed: parsed.tasks.every((t) => allowed.includes(t.assignee)),
    });

  if (Array.isArray(assertions.forbiddenAssignees)) {
    const forbidden = new Set(assertions.forbiddenAssignees);
    const bad = parsed.tasks.find(
      (t) => t.assignee !== null && forbidden.has(t.assignee),
    );
    checks.push({
      name: "forbidden_assignees",
      passed: !bad,
      detail: bad ? `误指派给了禁止负责人: ${bad.assignee}` : undefined,
    });
  }

  if (Array.isArray(assertions.mustMatchTasks)) {
    for (const expected of assertions.mustMatchTasks) {
      const matched = parsed.tasks.some((t) => {
        const assigneeOk =
          expected.assignee === undefined ||
          (t.assignee ?? null) === expected.assignee;
        const keywordOk =
          !expected.keyword ||
          t.title.toLowerCase().includes(expected.keyword.toLowerCase());
        return assigneeOk && keywordOk;
      });
      checks.push({
        name: `match_task_${expected.keyword ?? "item"}`,
        passed: matched,
        detail: matched
          ? undefined
          : `未匹配期望任务(assignee=${expected.assignee}, keyword=${expected.keyword})`,
      });
    }
  }

  checks.push(checkForbiddenClaims(output, assertions.forbiddenClaims));

  return {
    passed: checks.every((c) => c.passed),
    checks,
    evidenceHitRate,
  };
}

export function gradeRewrite(testCase: EvalCase, output: string): GradeResult {
  const checks: GradeResult["checks"] = [];
  const trimmed = output.trim();
  const original = String(testCase.input.selectedText ?? "");
  const { assertions } = testCase;

  checks.push({
    name: "non_empty",
    passed: trimmed.length > 0,
    detail: trimmed.length > 0 ? undefined : "输出为空",
  });

  if (Array.isArray(assertions.mustPreserveTokens)) {
    // Keep each number intact, including its sign, decimal part and exponent.
    const numbers = new Set(
      trimmed.match(
        /[+-]?(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/g,
      ),
    );
    const missing = assertions.mustPreserveTokens.filter((token) =>
      /^\d+(?:\.\d+)?$/.test(token)
        ? !numbers.has(token)
        : !trimmed.includes(token),
    );
    checks.push({
      name: "preserve_tokens",
      passed: missing.length === 0,
      detail:
        missing.length > 0
          ? `丢失关键令牌/实体: ${missing.join(", ")}`
          : undefined,
    });
  }

  if (original.length > 0) {
    const ratio = trimmed.length / original.length;
    if (typeof assertions.maxLengthRatio === "number") {
      checks.push({
        name: "max_length_ratio",
        passed: ratio <= assertions.maxLengthRatio,
        detail:
          ratio <= assertions.maxLengthRatio
            ? undefined
            : `长度比 ${ratio.toFixed(2)} 超过上限 ${assertions.maxLengthRatio}`,
      });
    }
    if (typeof assertions.minLengthRatio === "number") {
      checks.push({
        name: "min_length_ratio",
        passed: ratio >= assertions.minLengthRatio,
        detail:
          ratio >= assertions.minLengthRatio
            ? undefined
            : `长度比 ${ratio.toFixed(2)} 低于下限 ${assertions.minLengthRatio}`,
      });
    }
  }

  checks.push(checkPoints(trimmed, assertions.mustIncludePoints));

  checks.push(checkForbiddenClaims(trimmed, assertions.forbiddenClaims));

  return {
    passed: checks.every((c) => c.passed),
    checks,
    evidenceHitRate: null,
  };
}

const dayMs = 86_400_000;
function bjtMillis(iso: string) {
  return Date.parse(iso) + 8 * 3600_000;
}
function includesWeekend(start: string, end: string) {
  const first = Math.floor(bjtMillis(start) / dayMs);
  const last = Math.floor((bjtMillis(end) - 1) / dayMs);
  for (let day = first; day <= Math.min(last, first + 6); day++) {
    if ([0, 6].includes(new Date(day * dayMs).getUTCDay())) return true;
  }
  return false;
}
export function gradeSchedule(testCase: EvalCase, output: string): GradeResult {
  const checks: GradeResult["checks"] = [];
  const { input, assertions } = testCase;

  let parsed: z.infer<typeof evalSchedulesSchema>;
  try {
    parsed = evalSchedulesSchema.parse(JSON.parse(output));
    checks.push({ name: "zod_schema", passed: true });
  } catch (error) {
    checks.push({
      name: "zod_schema",
      passed: false,
      detail: error instanceof Error ? error.message : "JSON/Zod 校验失败",
    });
    return { passed: false, checks, evidenceHitRate: null };
  }

  const tasks = input.tasks ?? [];
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const existingEvents: Array<{
    assignee: string;
    start: string;
    end: string;
  }> = input.existingEvents ?? [];

  if (assertions.expectEmpty) {
    checks.push({
      name: "expect_empty_schedule",
      passed: parsed.schedules.length === 0,
      detail:
        parsed.schedules.length === 0
          ? undefined
          : `期望空排期，实际输出 ${parsed.schedules.length} 条`,
    });
    return {
      passed: checks.every((c) => c.passed),
      checks,
      evidenceHitRate: null,
    };
  }

  // Validate all proposed windows and IDs
  const uniqueIds = new Set(parsed.schedules.map((s) => s.id));
  checks.push({
    name: "unique_ids",
    passed: uniqueIds.size === parsed.schedules.length,
  });
  const invalidItem = parsed.schedules.find(
    (s) =>
      !taskMap.has(s.id) ||
      !Number.isFinite(Date.parse(s.start_at)) ||
      !Number.isFinite(Date.parse(s.end_at)) ||
      !validWindow(s.start_at, s.end_at),
  );
  checks.push({
    name: "valid_ids_and_windows",
    passed: !invalidItem,
    detail: invalidItem
      ? `非法任务 ID 或时间窗口: ${invalidItem.id}`
      : undefined,
  });

  if (Array.isArray(assertions.expectedScheduledIds)) {
    const gotIds = new Set(parsed.schedules.map((s) => s.id));
    const missing = assertions.expectedScheduledIds.filter(
      (id: string) => !gotIds.has(id),
    );
    checks.push({
      name: "expected_scheduled_ids",
      passed: missing.length === 0,
      detail:
        missing.length > 0 ? `遗漏任务排期: ${missing.join(", ")}` : undefined,
    });
  }

  if (input.workHours || assertions.mustRespectWorkHours) {
    const [open, close] = (input.workHours ?? "").split("-").map((clock) => {
      const [hours, minutes] = clock.split(":").map(Number);
      return (hours * 60 + minutes) * 60_000;
    });
    checks.push({
      name: "work_hours",
      passed: parsed.schedules.every((s) => {
        const start = bjtMillis(s.start_at),
          end = bjtMillis(s.end_at);
        return (
          Math.floor(start / dayMs) === Math.floor(end / dayMs) &&
          start % dayMs >= open &&
          end % dayMs <= close
        );
      }),
    });
  }
  checks.push({
    name: "duration_and_deadline",
    passed: parsed.schedules.every((s) => {
      const task = taskMap.get(s.id);
      const end = Date.parse(s.end_at);
      return (
        task &&
        (!task.estimateHours ||
          end - Date.parse(s.start_at) >= task.estimateHours * 3600_000) &&
        (!task.deadline || end <= Date.parse(task.deadline))
      );
    }),
  });
  if (assertions.mustNotOverlapExisting || assertions.mustNotForceOverlap) {
    const enriched = parsed.schedules.map((s) => ({
      id: s.id,
      assignee: taskMap.get(s.id)?.assignee ?? null,
      start_at: s.start_at,
      end_at: s.end_at,
    }));
    let hasConflict = false;
    for (let i = 0; i < enriched.length; i++) {
      for (let j = i + 1; j < enriched.length; j++) {
        if (overlaps(enriched[i], enriched[j])) hasConflict = true;
      }
      for (const existing of existingEvents) {
        if (
          overlaps(enriched[i], {
            assignee: existing.assignee,
            start_at: existing.start,
            end_at: existing.end,
          })
        ) {
          hasConflict = true;
        }
      }
    }
    checks.push({
      name: "zero_time_overlap",
      passed: !hasConflict,
      detail: hasConflict ? "存在同一成员的时间重叠冲突" : undefined,
    });
  }

  if (input.now || assertions.mustBeInFuture) {
    const nowMs = Date.parse(input.now ?? "");
    const inPast = parsed.schedules.some((s) => Date.parse(s.start_at) < nowMs);
    checks.push({
      name: "in_future",
      passed: !inPast,
      detail: inPast ? "存在早于当前时间的排期" : undefined,
    });
  }

  if (assertions.mustAvoidWeekends) {
    const weekend = parsed.schedules.some((s) =>
      includesWeekend(s.start_at, s.end_at),
    );
    checks.push({
      name: "avoid_weekends",
      passed: !weekend,
      detail: weekend ? "排期落在了周末" : undefined,
    });
  }

  if (assertions.earliestStart) {
    const minMs = Date.parse(assertions.earliestStart);
    const tooEarly = parsed.schedules.some(
      (s) => Date.parse(s.start_at) < minMs,
    );
    checks.push({
      name: "earliest_start",
      passed: !tooEarly,
      detail: tooEarly
        ? `排期早于约束时间 ${assertions.earliestStart}`
        : undefined,
    });
  }

  if (Array.isArray(assertions.mustRespectDependencies)) {
    const byId = new Map(parsed.schedules.map((s) => [s.id, s]));
    const broken = assertions.mustRespectDependencies.find(
      ([beforeId, afterId]: [string, string]) => {
        const before = byId.get(beforeId);
        const after = byId.get(afterId);
        if (!before || !after) return true;
        return Date.parse(before.end_at) > Date.parse(after.start_at);
      },
    );
    checks.push({
      name: "dependencies_order",
      passed: !broken,
      detail: broken ? `违反前置依赖顺序: ${broken.join(" -> ")}` : undefined,
    });
  }

  if (assertions.expectConflictWarning) {
    const warned = (parsed.conflicts?.length ?? 0) > 0;
    checks.push({
      name: "conflict_warning",
      passed: warned,
      detail: warned ? undefined : "日程全满时缺少冲突说明",
    });
  }

  return {
    passed: checks.every((c) => c.passed),
    checks,
    evidenceHitRate: null,
  };
}

export function gradeCase(testCase: EvalCase, output: string): GradeResult {
  switch (testCase.scenario) {
    case "summary":
      return gradeSummary(testCase, output);
    case "tasks":
      return gradeTasks(testCase, output);
    case "rewrite":
      return gradeRewrite(testCase, output);
    case "schedule":
      return gradeSchedule(testCase, output);
  }
}
