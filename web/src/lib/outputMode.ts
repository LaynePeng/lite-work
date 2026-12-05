// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

// 输出量档位（对齐 DeepSeek harness 的「可选择输出多少」）：
//   concise  精简（默认）：工具活动整轮压成一行「正在做什么」，点开才看明细
//   standard 标准：工具 chips 行 + 命令/diff/富结果独立卡（历史行为）
//
// 只影响**渲染**，不动落盘数据、不动后端事件——切档等于换一种看法。

import type { ToolCardInfo } from "../types";

export type OutputMode = "concise" | "standard";

/** 产品默认：精简。「默认精简」是产品选择，组件默认值仍是 standard
 *  （ChatView 的 prop 默认值），这样嵌入方与既有测试行为不变。 */
export const DEFAULT_OUTPUT_MODE: OutputMode = "concise";

export function isOutputMode(v: unknown): v is OutputMode {
  return v === "concise" || v === "standard";
}

/** llm:stream 增量是否属于「模型思考」（CoT）。

 * 适配器把思考增量（reasoning_content / thinking_delta）以 channel="thinking"
 * 转发出来，正文用 channel="content"（或省略，兼容旧后端）。思考是模型内部
 * 过程，**任何档位都不进对话气泡**——一片片铺出来只会把「要我做什么」淹掉，
 * 正文到达前界面已有「思考中…」占位。
 */
export function isThinkingChunk(channel?: string): boolean {
  return channel === "thinking";
}

/** 精简档下的目标串长度上限（一行放不下就省略号，鼠标悬停看全文） */
const TARGET_MAX = 52;

function truncate(s: string, max = TARGET_MAX): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** args 可能是对象（正常）或被解析失败的原串（parseToolArgs 的兜底） */
function argValue(args: unknown, keys: string[]): string | null {
  if (!args || typeof args !== "object") return null;
  const rec = args as Record<string, unknown>;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "string" && v.trim()) return v;
    if (Array.isArray(v) && typeof v[0] === "string" && v[0].trim()) {
      return `${v[0]}${v.length > 1 ? ` 等 ${v.length} 项` : ""}`;
    }
  }
  return null;
}

/** 工具 → 中文动词（面向「现在在做什么」，而非工具名） */
function verbOf(name: string): string {
  if (name === "execute_command") return "运行";
  if (name === "write_file") return "写入";
  if (name.startsWith("mcp_")) return "调用";
  if (name === "webfetch" || name === "webfetch_batch") return "抓取";
  if (name.startsWith("spawn")) return "派生 Agent";
  // 注意顺序：apply_search_replace 含 "search"，必须先判写类再判搜索
  if (name.includes("replace") || name.includes("diff") || name.includes("patch") || name.includes("edit")) return "修改";
  if (name.includes("search")) return "搜索";
  if (name.includes("outline") || name.includes("focus")) return "分析";
  if (name.includes("read")) return "读取";
  if (name.startsWith("git")) return "git";
  if (name === "todo_write") return "更新待办";
  if (name === "ask_user") return "询问";
  return "调用";
}

/** 每个动词关心的参数键（命中第一个非空值作为目标） */
const TARGET_KEYS: Record<string, string[]> = {
  运行: ["command"],
  抓取: ["url", "urls"],
  搜索: ["query", "pattern"],
  分析: ["filePath", "path"],
  读取: ["filePath", "path"],
  写入: ["filePath", "path"],
  修改: ["filePath", "path", "diff"],
  调用: ["tool", "query", "path"],
  派生: ["task", "role"],
  更新待办: ["todos"],
  询问: ["question"],
  git: ["args"],
};

/** 一行描述：`运行 pytest -q` / `读取 src/App.tsx`。目标缺失时只留动词。 */
export function describeTool(card: Pick<ToolCardInfo, "name" | "args">): string {
  const verb = verbOf(card.name);
  const target = argValue(card.args, TARGET_KEYS[verb] ?? ["path", "filePath"]);
  if (target) return `${verb} ${truncate(target.split("\n")[0])}`;
  if (verb === "调用") return truncate(card.name, 40);
  return verb;
}

/** 分类计数用的短标签（英文，省宽度） */
export function categoryOf(name: string): string {
  if (name.startsWith("mcp_")) return "mcp";
  if (name === "execute_command") return "exec";
  if (name.startsWith("git")) return "git";
  if (name.startsWith("spawn")) return "agent";
  // 同 verbOf：写类先判（apply_search_replace 的名字里含 "search"）
  if (name.includes("write") || name.includes("replace") || name.includes("diff")
    || name.includes("patch") || name.includes("edit")) return "edit";
  if (name.includes("search")) return "search";
  if (name.includes("web") || name.includes("fetch")) return "web";
  return "read";
}

/** 毫秒 → 人读时长（一行摘要用）：`12ms` / `3.4s` / `1m20s` */
export function formatDuration(ms?: number): string {
  if (ms === undefined || ms === null || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s >= 10 ? Math.round(s) : s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  return `${m}m${rest ? `${rest}s` : ""}`;
}

export interface ActivitySummary {
  total: number;
  /** 已结束（done/error/cancelled）的个数 */
  done: number;
  failed: number;
  /** 仍在运行的工具（可能多个并行，取最后一个作为「正在做什么」） */
  running?: ToolCardInfo;
  /** 分类计数，按出现顺序（同 key 合并） */
  categories: { key: string; count: number }[];
  /** 各工具耗时之和（并行会高估，作为量级参考） */
  durationMs: number;
}

export function summarizeTools(tools: ToolCardInfo[]): ActivitySummary {
  const categories: { key: string; count: number }[] = [];
  let done = 0;
  let failed = 0;
  let durationMs = 0;
  let running: ToolCardInfo | undefined;
  for (const t of tools) {
    const key = categoryOf(t.name);
    const hit = categories.find((c) => c.key === key);
    if (hit) hit.count += 1;
    else categories.push({ key, count: 1 });
    if (t.status === "running") running = t;
    else done += 1;
    if (t.status === "error" || t.status === "cancelled") failed += 1;
    if (t.durationMs) durationMs += t.durationMs;
  }
  return { total: tools.length, done, failed, running, categories, durationMs };
}

/** 分类计数的紧凑串：`read×3 · exec×2` */
export function formatCategories(categories: { key: string; count: number }[]): string {
  return categories.map((c) => `${c.key}×${c.count}`).join(" · ");
}

/** 一行摘要的正文（结束态）：「8 个工具 · 42s · read×3 · exec×2」 */
export function summarizeText(s: ActivitySummary): string {
  const parts = [`${s.total} 个工具`];
  const dur = formatDuration(s.durationMs);
  if (dur) parts.push(dur);
  if (s.failed) parts.push(`${s.failed} 异常`);
  const cats = formatCategories(s.categories);
  if (cats) parts.push(cats);
  return parts.join(" · ");
}
