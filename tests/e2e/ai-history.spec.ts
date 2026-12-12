import { expect, test } from "@playwright/test";
import type { RunDetail } from "../../packages/contracts/src";
import type { DocContext } from "../../src/lib/types";

test("rewrite history follows the saved document and block, never the editor selection", async ({
  page,
  baseURL,
}) => {
  const login = await page.request.post("/api/login", {
    headers: { origin: baseURL! },
    data: { id: "lin", password: "cospace-demo-2026" },
  });
  expect(login.ok()).toBe(true);
  await page.goto("/");
  await page.getByRole("button", { name: "团队随手记", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "协作文档编辑器" });
  const rewrite = page.getByRole("button", { name: "改写当前段落" });
  await expect(rewrite).toBeEnabled();
  await editor.locator(":scope > p").first().click();
  await rewrite.click();
  const panel = page.locator(".ai-panel");
  const selection = panel.locator(".ai-selection");
  await expect(selection).toBeVisible();
  const current = await selection.innerText();

  // Use real document blocks and mock only the saved AI runs and their writes.
  async function record(documentId: string, documentTitle: string) {
    const response = await page.request.get(
      `/api/documents/${documentId}/context`,
    );
    expect(response.ok()).toBe(true);
    const doc: DocContext & { blocks: string[] } = await response.json();
    const blockIndex = doc.blocks.findIndex(
      (text, i) => i > 0 && !!text && text !== current,
    );
    expect(blockIndex).toBeGreaterThan(0);
    const output = "建议改写后的内容";
    const run: RunDetail = {
      id: crypto.randomUUID(),
      mode: "rewrite",
      status: "ready",
      created_at: new Date().toISOString(),
      output,
      error: null,
      result: null,
      documentTitle,
      sources: [{ id: documentId, text: doc.text }],
      proposal: {
        type: "replace_paragraph",
        documentId,
        blockIndex,
        baseHash: doc.hash,
        text: output,
      },
    };
    return { run, original: doc.blocks[blockIndex] };
  }
  const launch = await record("launch", "CoSpace 1.0 发布方案");
  const notes = await record("notes", "团队随手记");
  let saved = launch.run;
  await page.route("**/api/runs", (route) =>
    route.fulfill({ json: [{ ...saved, documentTitle: undefined }] }),
  );
  await page.route("**/api/runs/*", (route) => route.fulfill({ json: saved }));
  await page.route("**/api/runs/*/apply", (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  async function open(run: RunDetail) {
    saved = run;
    await panel.getByRole("button", { name: "查看我的运行记录" }).click();
    await panel.locator(".run-history button").click();
  }
  const apply = panel.getByRole("button", { name: "确认应用" });
  for (const { run, original } of [launch, notes]) {
    await open(run);
    await expect(panel.locator(".ai-context p")).toHaveText(run.documentTitle!);
    await expect(selection).toHaveText(original);
    await expect(panel.locator(".proposal")).toContainText(
      `替换《${run.documentTitle}》的第 ${run.proposal!.blockIndex! + 1} 段`,
    );
    await expect(apply).toBeEnabled();
  }
  const request = page.waitForRequest("**/api/runs/*/apply");
  await apply.click();
  expect(new URL((await request).url()).pathname).toBe(
    `/api/runs/${notes.run.id}/apply`,
  );
  await expect(panel.getByText("已应用到工作区")).toBeVisible();

  await open({
    ...launch.run,
    proposal: { ...launch.run.proposal!, baseHash: "expired" },
  });
  await expect(panel.getByRole("alert")).toContainText("无法核对原段落");
  await expect(selection).toHaveCount(0);
  await expect(apply).toBeDisabled();
  await panel.getByRole("button", { name: "返回当前上下文" }).click();
  await expect(selection).toHaveText(current);
  await expect(apply).toHaveCount(0);
});
