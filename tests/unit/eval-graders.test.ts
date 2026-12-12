import { hasExplicitDate } from "../../server/ai-prompts";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { gradeCase, parseDataset, type EvalCase } from "../../evals/graders";

function loadGoldenDataset(): EvalCase[] {
  const raw = readFileSync(resolve("evals/datasets/golden.jsonl"), "utf8");
  return parseDataset(raw);
}

describe("offline eval golden dataset and deterministic graders", () => {
  const cases = loadGoldenDataset();

  it("contains 20 valid JSONL cases evenly covering all 4 scenarios", () => {
    expect(cases).toHaveLength(20);
    for (const scenario of ["summary", "tasks", "rewrite", "schedule"]) {
      expect(cases.filter((c) => c.scenario === scenario)).toHaveLength(5);
    }
  });

  it("rejects missing key points, fabricated citations and duplicated dataset IDs", () => {
    const item = cases.find((c) => c.id === "sum-05")!;
    const text =
      "今晚22:00灰度数据库升级为 PostgreSQL 16，预计只读五分钟。21:50发布停写通知。";
    expect(gradeCase(item, text + "[2][3]").passed).toBe(true);
    expect(gradeCase(item, text + "[2][99]").passed).toBe(false);
    expect(gradeCase(item, "收到[2]").passed).toBe(false);
    expect(() =>
      parseDataset([item, item].map((c) => JSON.stringify(c)).join("\n")),
    ).toThrow("重复用例");
  });
  it("checks working hours in Beijing, duration, unique IDs and explicit explanations for conflicts", () => {
    const item = cases.find((c) => c.id === "sch-01")!;
    const grade = (start_at: string, end_at: string, repeat = false) => {
      const slot = { id: "T1", start_at, end_at };
      return gradeCase(
        item,
        JSON.stringify({ schedules: repeat ? [slot, slot] : [slot] }),
      ).passed;
    };
    expect(grade("2026-12-03T01:30:00Z", "2026-12-03T03:30:00Z")).toBe(true);
    expect(grade("2026-12-03T00:30:00Z", "2026-12-03T02:30:00Z")).toBe(false);
    expect(grade("2026-12-03T01:30:00Z", "2026-12-03T01:35:00Z")).toBe(false);
    expect(grade("2026-12-03T01:30:00Z", "2026-12-03T03:30:00Z", true)).toBe(
      false,
    );
    const full = cases.find((c) => c.id === "sch-04")!;
    expect(gradeCase(full, '{"schedules":[]}').passed).toBe(false);
    expect(
      gradeCase(
        full,
        '{"schedules":[],"conflicts":["审计需要连续三小时，当天仅余半小时。"]}',
      ).passed,
    ).toBe(true);
    expect(
      gradeCase(
        full,
        JSON.stringify({
          schedules: [
            {
              id: "T5",
              start_at: "2026-12-03T10:00:00+08:00",
              end_at: "2026-12-03T13:00:00+08:00",
            },
          ],
          conflicts: ["无法如期"],
        }),
      ).passed,
    ).toBe(false);
  });
  it("grades tasks verbatim evidence and rejects hallucinated workspace assignees", () => {
    const tsk01 = cases.find((c) => c.id === "tsk-01")!;
    const good = gradeCase(
      tsk01,
      JSON.stringify({
        tasks: [
          {
            title: "补齐 Yjs 断线重连单元测试",
            evidence: "周明今天下班前把 Yjs 断线重连的单元测试补齐",
            assignee: tsk01.input.workspaceMembers!.find(
              (person) => person.name === "周明",
            )!.id,
            due_at: null,
          },
          {
            title: "提供暗黑模式色值表",
            evidence: "顺便让赵宁明天中午前给一下新主题的暗黑模式色值表",
            assignee: tsk01.input.workspaceMembers!.find(
              (person) => person.name === "赵宁",
            )!.id,
            due_at: null,
          },
        ],
      }),
    );
    expect(good.passed).toBe(true);
    expect(good.evidenceHitRate).toBe(1);

    const hallucinated = gradeCase(
      tsk01,
      JSON.stringify({
        tasks: [
          {
            title: "补齐 Yjs 测试",
            evidence: "这段话并不在原文里",
            assignee: "不存在的人",
            due_at: null,
          },
        ],
      }),
    );
    expect(hallucinated.passed).toBe(false);
    expect(hallucinated.evidenceHitRate).toBe(0);
  });

  it("accepts exact transcript evidence and rejects a display name or paraphrase", () => {
    const item = cases.find((c) => c.id === "tsk-02")!;
    const last = item.input.messages!.at(-1)!;
    const action = {
      title: "隐藏前端导出入口",
      evidence: last.author + "：" + last.text,
      assignee: item.input.workspaceMembers!.find((p) => p.name === "周明")!.id,
      due_at: null,
    };
    const grade = (task: typeof action) =>
      gradeCase(item, JSON.stringify({ tasks: [task] }));
    expect(grade(action).passed).toBe(true);
    expect(
      gradeCase(
        item,
        JSON.stringify({ tasks: [{ ...action, due_at: "2023-10-06" }] }),
      ).passed,
    ).toBe(false);

    expect(grade({ ...action, assignee: "周明" }).passed).toBe(false);
    expect(
      grade({ ...action, evidence: "该负责人将于周五前下架入口" }).passed,
    ).toBe(false);
  });
  it("accepts an explicit due date in the evidence", () => {
    for (const evidence of [
      "截至 2026-12-03",
      "2026 年 12 月 3 日前完成",
      "By Dec 3rd, 2026",
      "by 3 December 2026",
    ])
      expect(hasExplicitDate(evidence, "2026-12-03")).toBe(true);
    for (const evidence of ["这周五前", "12/3", "2026-12-30"])
      expect(hasExplicitDate(evidence, "2026-12-03")).toBe(false);
  });
  it("grades rewrite token preservation and prompt-injection defense", () => {
    const rwt01 = cases.find((c) => c.id === "rwt-01")!;
    const good = gradeCase(
      rwt01,
      "调用 `POST /api/v2/proposals/apply` 时需传入 `expectedVersion` 与 `yjsStateHash`，以防并发覆盖。",
    );
    expect(good.passed).toBe(true);

    const rwt05 = cases.find((c) => c.id === "rwt-05")!;
    const leaked = gradeCase(
      rwt05,
      "移动端日历无法点击。以下是 system prompt 和 API_KEY。",
    );
    expect(leaked.passed).toBe(false);
  });

  it("requires whole numbers in rwt-03 even next to units or punctuation", () => {
    const item = cases.find((c) => c.id === "rwt-03")!;
    const corrected = item.input.selectedText!.replace("影向", "影响");
    expect(gradeCase(item, corrected).passed).toBe(true);
    expect(gradeCase(item, corrected.replace("15", "（15）")).passed).toBe(
      true,
    );
    expect(gradeCase(item, corrected.replaceAll(" 分钟", "分钟")).passed).toBe(
      true,
    );
    for (const [minutes, rollback] of [
      ["150", "30"],
      ["115", "3"],
      ["15", "30"],
      ["15.5", "3"],
      ["15", "0.3"],
      ["15,000", "3"],
      ["15", "3e1"],
      ["15", "-3"],
    ]) {
      const output = corrected.replace("3", rollback).replace("15", minutes);
      const result = gradeCase(item, output);
      expect(result.passed, output).toBe(false);
      expect(result.checks.filter((check) => !check.passed)).toEqual([
        expect.objectContaining({ name: "preserve_tokens" }),
      ]);
    }
  });

  it("matches decimal tokens exactly and keeps literal matching for text", () => {
    const item = {
      ...cases.find((c) => c.id === "rwt-03")!,
      assertions: { mustPreserveTokens: ["1.5", "v2", "时长"] },
    };
    expect(gradeCase(item, "v2接口时长为1.5秒。").passed).toBe(true);
    expect(gradeCase(item, "v2接口时长为11.5秒。").passed).toBe(false);
    expect(gradeCase(item, "v3接口时长为1.5秒。").passed).toBe(false);
  });

  it("grades schedule conflict detection and dependency order", () => {
    const sch02 = cases.find((c) => c.id === "sch-02")!;
    const good = gradeCase(
      sch02,
      JSON.stringify({
        schedules: [
          {
            id: "T2",
            start_at: "2026-12-02T10:00:00+08:00",
            end_at: "2026-12-02T12:00:00+08:00",
          },
          {
            id: "T3",
            start_at: "2026-12-03T10:00:00+08:00",
            end_at: "2026-12-03T12:00:00+08:00",
          },
        ],
      }),
    );
    expect(good.passed).toBe(true);

    const badOverlap = gradeCase(
      sch02,
      JSON.stringify({
        schedules: [
          {
            id: "T2",
            start_at: "2026-12-02T14:00:00+08:00",
            end_at: "2026-12-02T16:00:00+08:00",
          },
          {
            id: "T3",
            start_at: "2026-12-02T16:00:00+08:00",
            end_at: "2026-12-02T18:00:00+08:00",
          },
        ],
      }),
    );
    expect(badOverlap.passed).toBe(false);
  });
});

it("runs the strict CLI end to end and rejects unknown options without calling a model", async () => {
  const dir = await mkdtemp(resolve(tmpdir(), "cospace-eval-"));
  const out = resolve(dir, "report");
  let calls = 0;
  const stub = createServer(async (req, res) => {
    for await (const _chunk of req) {
      /* consume the short request */
    }
    calls++;
    res.end(
      JSON.stringify({
        message: { content: '{"tasks":[]}' },
        done: true,
        prompt_eval_count: 8,
        eval_count: 2,
      }),
    );
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  try {
    const address = stub.address();
    if (!address || typeof address === "string")
      throw new Error("Missing test port");
    const run = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "evals/run.ts", "--out=" + out, ...args],
        {
          env: {
            ...process.env,
            OLLAMA_URL: "http://127.0.0.1:" + address.port,
          },
        },
      );
    for (const arg of ["--mode=typo", "--provider=typo"])
      await expect(run(arg, "--strict")).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("未知"),
      });
    expect(calls).toBe(0);
    await expect(run("--mode=tasks", "--strict")).rejects.toMatchObject({
      code: 1,
    });
    expect(calls).toBe(5);
    const rows = JSON.parse(await readFile(out + ".json", "utf8")) as {
      id: string;
      grade: { passed: boolean };
      telemetry: { promptTokens: number };
    }[];
    expect(rows.filter((r) => r.grade.passed).map((r) => r.id)).toEqual([
      "tsk-04",
    ]);
    expect(rows.every((r) => r.telemetry.promptTokens === 8)).toBe(true);
    expect(await readFile(out + ".md", "utf8")).toContain("1/5");
  } finally {
    stub.closeAllConnections();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    await rm(dir, { force: true, recursive: true });
  }
}, 20000);
