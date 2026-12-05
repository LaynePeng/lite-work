// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

// 输出量档位（精简 / 标准）的一行摘要工具。
// 设计文档见 CHANGELOG [未发布]「输出量档位」与 web/src/lib/outputMode.ts 头注。

import { describe, expect, it } from "vitest";
import {
  DEFAULT_OUTPUT_MODE,
  categoryOf,
  describeTool,
  formatCategories,
  formatDuration,
  isOutputMode,
  isThinkingChunk,
  summarizeText,
  summarizeTools,
} from "./outputMode";
import type { ToolCardInfo } from "../types";

function card(name: string, args: unknown, status: ToolCardInfo["status"] = "done", durationMs?: number): ToolCardInfo {
  return { id: `${name}-${Math.random()}`, name, args, status, durationMs };
}

describe("输出量档位", () => {
  it("默认精简；只认两个档位", () => {
    expect(DEFAULT_OUTPUT_MODE).toBe("concise");
    expect(isOutputMode("concise")).toBe(true);
    expect(isOutputMode("standard")).toBe(true);
    expect(isOutputMode("detailed")).toBe(false);
    expect(isOutputMode(undefined)).toBe(false);
  });

  it("describeTool 说清「在做什么」：动词 + 目标", () => {
    expect(describeTool(card("execute_command", { command: "pytest tests/ -q" }))).toBe("运行 pytest tests/ -q");
    expect(describeTool(card("read_file", { filePath: "src/App.tsx" }))).toBe("读取 src/App.tsx");
    expect(describeTool(card("apply_search_replace", { filePath: "web/src/a.ts" }))).toBe("修改 web/src/a.ts");
    expect(describeTool(card("search_code", { query: "TODO" }))).toBe("搜索 TODO");
    expect(describeTool(card("webfetch", { url: "https://x.dev" }))).toBe("抓取 https://x.dev");
  });

  it("describeTool 目标缺失时只留动词；MCP 工具回退工具名", () => {
    expect(describeTool(card("execute_command", {}))).toBe("运行");
    expect(describeTool(card("mcp_github__list_issues", {}))).toBe("mcp_github__list_issues");
  });

  it("describeTool 长目标截断且去掉换行（一行放得下）", () => {
    const long = "运行 " + "x".repeat(200);
    const out = describeTool(card("execute_command", { command: "x".repeat(200) }));
    expect(out.length).toBeLessThanOrEqual(long.length);
    expect(out).toContain("…");
    expect(describeTool(card("execute_command", { command: "git log\ngit diff" }))).not.toContain("\n");
  });

  it("categoryOf 归类到短标签", () => {
    expect(categoryOf("execute_command")).toBe("exec");
    expect(categoryOf("read_file")).toBe("read");
    expect(categoryOf("apply_unified_diff")).toBe("edit");
    expect(categoryOf("mcp_jira__search")).toBe("mcp");
    expect(categoryOf("git_status")).toBe("git");
    expect(categoryOf("spawn_sub_agent")).toBe("agent");
  });

  it("summarizeTools 计数：运行中取最后一个、异常单列、耗时求和", () => {
    const s = summarizeTools([
      card("read_file", {}, "done", 100),
      card("read_file", {}, "done", 50),
      card("execute_command", {}, "error", 250),
      card("execute_command", { command: "pytest -q" }, "running"),
    ]);
    expect(s.total).toBe(4);
    expect(s.done).toBe(3);
    expect(s.failed).toBe(1);
    expect(s.running?.name).toBe("execute_command");
    expect(s.durationMs).toBe(400);
    expect(formatCategories(s.categories)).toBe("read×2 · exec×2");
  });

  it("summarizeText 组装一行摘要", () => {
    const s = summarizeTools([
      card("read_file", {}, "done", 12),
      card("execute_command", {}, "done", 3400),
    ]);
    expect(summarizeText(s)).toContain("2 个工具");
    expect(summarizeText(s)).toContain("3.4s");
    expect(summarizeText(s)).toContain("read×1 · exec×1");
    // 异常单独提示，别让人以为全绿
    const bad = summarizeTools([card("read_file", {}, "error", 5)]);
    expect(summarizeText(bad)).toContain("1 异常");
  });

  it("formatDuration 分档：毫秒 / 秒 / 分", () => {
    expect(formatDuration(12)).toBe("12ms");
    expect(formatDuration(3400)).toBe("3.4s");
    expect(formatDuration(12000)).toBe("12s");
    expect(formatDuration(80_000)).toBe("1m20s");
    expect(formatDuration(undefined)).toBe("");
  });

  it("isThinkingChunk 只认 channel=thinking，正文/缺省都不算", () => {
    expect(isThinkingChunk("thinking")).toBe(true);
    expect(isThinkingChunk("content")).toBe(false);
    // 旧后端不带 channel：必须按正文处理（否则会整段吞掉回复）
    expect(isThinkingChunk(undefined)).toBe(false);
    expect(isThinkingChunk("")).toBe(false);
  });
});
