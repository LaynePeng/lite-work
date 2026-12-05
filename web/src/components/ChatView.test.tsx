// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import ChatView, { QuestionBar } from "./ChatView";
import type { Msg } from "../types";

const baseProps = {
  sessionId: "session_test",
  sessionTitle: "测试会话",
  running: false,
  turn: 0,
  goal: null,
  loop: null,
  pendingApprovals: [],
  subAgentRecords: [],
  onSend: () => {},
  onStop: () => {},
  onApprove: () => {},
  currentAgent: "build",
};

function makeMsgs(): Msg[] {
  return [
    { role: "system", content: "系统提示（不渲染为气泡）" },
    { role: "user", content: "帮我读取配置文件" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "call_1",
        type: "function",
        // execute_command 属"重要工具"→ 独立 ToolCard（可展开参数/结果）
        function: { name: "execute_command", arguments: '{"command": "cat config.toml"}' },
      }],
    },
    { role: "tool", name: "execute_command", tool_call_id: "call_1", content: "[Command OK] 20 行输出" },
    { role: "assistant", content: "读取完成，共 20 行。" },
  ] as unknown as Msg[];
}

// ---------------------------------------------------------------- 气泡时间戳

describe("气泡时间戳", () => {
  const fixedNow = new Date(2026, 9, 25, 14, 32, 19); // 本地 2026-10-25 14:32:19
  const today = new Date(2026, 9, 25, 9, 5, 3).getTime();   // 今天 → 只显示时分秒
  const otherDay = new Date(2026, 9, 24, 23, 58, 41).getTime(); // 跨天 → 带月-日

  it("用户与助手气泡下方各显示时间（到秒）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const messages = [
        { role: "user", content: "把 pricing 里 kimi 的指纹删掉", ts: today },
        { role: "assistant", content: "已删除 4 条指纹。", ts: otherDay },
      ] as unknown as Msg[];
      render(<ChatView {...baseProps} messages={messages} streaming={null} />);
      expect(screen.getByText("09:05:03")).toBeTruthy();
      expect(screen.getByText("10-24 23:58:41")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("老消息（无 ts）不显示时间，不伪造当前时间", () => {
    const messages = [{ role: "user", content: "老消息" }] as unknown as Msg[];
    const { container } = render(<ChatView {...baseProps} messages={messages} streaming={null} />);
    expect(container.querySelector(".msg-time")).toBeNull();
  });

  it("系统消息不渲染气泡也不显示时间", () => {
    const messages = [
      { role: "system", content: "系统提示", ts: today },
      { role: "user", content: "你好", ts: today },
    ] as unknown as Msg[];
    const { container } = render(<ChatView {...baseProps} messages={messages} streaming={null} />);
    // 只有用户那一条有时间戳
    expect(container.querySelectorAll(".msg-time")).toHaveLength(1);
  });

  it("工具轮的中间文本（带 tool_calls 的 assistant）也显示时间", () => {
    // 回归：此前流式 text 条目不打 ts，中间陈述（后面紧跟工具卡的那句）
    // 在生成完成后才随快照补上时间——用户看到的是「我的消息和最终回复有时间，
    // 中间陈述没有」。
    const messages = [
      { role: "user", content: "读取配置", ts: today },
      {
        role: "assistant", content: "我先看一下文件。", ts: otherDay,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", name: "read_file", tool_call_id: "c1", content: "内容", ts: otherDay },
      { role: "assistant", content: "读完了。", ts: otherDay },
    ] as unknown as Msg[];
    const { container } = render(<ChatView {...baseProps} messages={messages} streaming={null} />);
    // 中间文本那句必须能查到时间，而不是只有用户/最终回复
    const times = [...container.querySelectorAll(".msg-time")].map((e) => e.textContent);
    expect(times).toContain("10-24 23:58:41");
    // 中间陈述 + 最终回复（用户那条是今天）共 2 条跨天时间
    expect(times.filter((t) => t === "10-24 23:58:41")).toHaveLength(2);
  });

  it("流式中的中间文本也显示时间（不等任务结束）", () => {
    vi.useFakeTimers();
    vi.setSystemTime(fixedNow);
    try {
      const messages = [{ role: "user", content: "开始", ts: today }] as unknown as Msg[];
      const { container } = render(
        <ChatView
          {...baseProps}
          messages={messages}
          streaming={{ items: [{ type: "text" as const, id: "stream", content: "我先看一下", ts: today }] }}
        />
      );
      // 用户 1 条 + 流式中间文本 1 条
      expect(container.querySelectorAll(".msg-time")).toHaveLength(2);
      expect([...container.querySelectorAll(".msg-time")].map((e) => e.textContent)).toEqual(["09:05:03", "09:05:03"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// jsdom 无布局引擎（测不出宽度），故按项目既有的「样式契约」方式断言 CSS 规则
// 存在性（同 Composer.test.tsx 的 composer-zoomed 用例）。
describe("气泡时间戳 · 样式契约", () => {
  const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf-8");

  const ruleOf = (selector: string): string => {
    const i = css.indexOf(selector + " {");
    expect(i, `缺少 ${selector} 规则`).toBeGreaterThan(-1);
    return css.slice(i, css.indexOf("}", i));
  };

  it("时间戳在气泡外：容器纵向排布，时间不挤压气泡", () => {
    const col = ruleOf(".msg-col");
    expect(col).toMatch(/flex-direction:\s*column/);
    expect(ruleOf(".msg-time")).toMatch(/tabular-nums/);
  });

  it("移动端：msg-col 接替气泡的宽度约束，助手气泡仍拉满剩余宽度", () => {
    // 回归：气泡被包进 .msg-col 后，移动端「助手气泡拉满」的规则失效——
    // 实测 390px 屏助手气泡 450 → 391、长文本 450 → 365（被压窄）。
    // 三个锚点必须与 .bubble 那套同口径存在。
    expect(ruleOf(".mobile-app .msg-col")).toMatch(/max-width/);
    const rowCol = ruleOf(".mobile-app .msg-row.assistant .msg-col");
    expect(rowCol).toMatch(/flex:\s*1 1 0/);
    expect(rowCol).toMatch(/min-width:\s*0/);
    // 桌面 .msg-col 是 align-items:flex-start（气泡按内容收缩），移动端助手
    // 气泡要拉满 → 必须显式 width:100%
    expect(ruleOf(".mobile-app .msg-row.assistant .msg-col > .bubble"))
      .toMatch(/width:\s*100%/);
  });
});

// ---------------------------------------------------------------- 滚动行为

// jsdom 无真实布局（scrollHeight/clientHeight 恒为 0）：
// 在容器实例上劫持三个滚动属性，驱动贴底判定与 scrollTop 断言
function hijackScrollMetrics(el: HTMLElement, scrollHeight = 1000, clientHeight = 400) {
  let top = 0;
  Object.defineProperty(el, "scrollTop", {
    get: () => top,
    set: (v: number) => { top = v; },
    configurable: true,
  });
  Object.defineProperty(el, "scrollHeight", { get: () => scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { get: () => clientHeight, configurable: true });
  return {
    get top() { return top; },
    set top(v: number) { top = v; },
  };
}

function getScrollEl() {
  return document.querySelector(".chat-scroll") as HTMLElement;
}

describe("ChatView 滚动跟随", () => {
  it("流式内容增长时持续贴底，用户上翻后暂停，滚回底部恢复", () => {
    const messages = [{ role: "user", content: "请持续输出" }] as Msg[];
    const chunk = (text: string) => ({
      items: [{ type: "text" as const, id: "stream", content: text }],
    });

    const { rerender } = render(
      <ChatView {...baseProps} messages={messages} streaming={chunk("第一段")} />
    );
    const el = getScrollEl();
    const scroll = hijackScrollMetrics(el);

    // 流式刷新 → 贴底（scrollTop = scrollHeight）
    rerender(
      <ChatView {...baseProps} messages={messages} streaming={chunk("第一段\n第二段")} />
    );
    expect(scroll.top).toBe(1000);

    // 用户上翻（距底部 300px > 阈值 48px）→ 暂停跟随
    scroll.top = 300;
    fireEvent.scroll(el);
    rerender(
      <ChatView {...baseProps} messages={messages} streaming={chunk("第一段\n第二段\n第三段")} />
    );
    expect(scroll.top).toBe(300);

    // 滚回底部（距底部 0px）→ 恢复跟随
    scroll.top = 600;
    fireEvent.scroll(el);
    rerender(
      <ChatView {...baseProps} messages={messages} streaming={chunk("第一段\n第二段\n第三段\n第四段")} />
    );
    expect(scroll.top).toBe(1000);
  });

  it("上翻浏览历史时发送新消息，强制回到底部", () => {
    const { rerender } = render(
      <ChatView {...baseProps} messages={[{ role: "user", content: "第一条" }] as Msg[]} streaming={null} />
    );
    const el = getScrollEl();
    const scroll = hijackScrollMetrics(el);

    // 用户上翻 → stick=false
    scroll.top = 200;
    fireEvent.scroll(el);

    // 发送新消息（messages 追加 user 消息）→ 强制贴底
    rerender(
      <ChatView
        {...baseProps}
        messages={[
          { role: "user", content: "第一条" },
          { role: "user", content: "第二条" },
        ] as Msg[]}
        streaming={null}
      />
    );
    expect(scroll.top).toBe(1000);
  });

  it("上翻后流式结束落定，不强制拉回底部", () => {
    const { rerender } = render(
      <ChatView
        {...baseProps}
        messages={[{ role: "user", content: "请输出" }] as Msg[]}
        streaming={{ items: [{ type: "text", id: "stream", content: "流式中" }] }}
      />
    );
    const el = getScrollEl();
    const scroll = hijackScrollMetrics(el);

    // 用户上翻
    scroll.top = 250;
    fireEvent.scroll(el);

    // 任务结束：streaming → null，finalMsg 落入 messages
    rerender(
      <ChatView
        {...baseProps}
        messages={[
          { role: "user", content: "请输出" },
          { role: "assistant", content: "最终回复，很长很长。" },
        ] as Msg[]}
        streaming={null}
      />
    );
    // 上翻浏览历史不被打扰
    expect(scroll.top).toBe(250);
  });
});

// 生成 n 轮（user+assistant 各一条）的长会话消息
function makeLongMessages(turns: number): Msg[] {
  const msgs: Msg[] = [];
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: "user", content: `问题 ${i}` } as Msg);
    msgs.push({ role: "assistant", content: `回答 ${i}` } as Msg);
  }
  return msgs;
}

describe("ChatView 超长会话折叠（滑窗语义）", () => {
  it("超过 500 轮：只折叠溢出的轮次（不是一律只留 300）", () => {
    // 320 对问答 = 640 个 RenderTurn，溢出 140 → 只折叠最早 140 轮
    render(
      <ChatView {...baseProps} messages={makeLongMessages(320)} streaming={null} />
    );
    expect(screen.getByRole("button", { name: /查看更早的 140 条消息（140 轮）/ })).toBeInTheDocument();
    // 保留区从 turn 140 开始 = 「问题 70」（每对问答占 2 个 turn）
    expect(screen.getByText("问题 70")).toBeInTheDocument();
    expect(screen.queryByText("问题 69")).not.toBeInTheDocument();
    expect(screen.getByText("问题 319")).toBeInTheDocument();
  });

  it("恰好第 501 条消息：只折叠最早的 1 轮（滑窗，不会整段消失）", () => {
    // 500 条（250 对问答）+ 1 条 = 501 条 → 溢出 1 轮
    const msgs = makeLongMessages(250);
    msgs.push({ role: "user", content: "问题 多出来的一条" } as Msg);
    render(
      <ChatView {...baseProps} messages={msgs} streaming={null}
        foldTurns={1000} foldMessages={500} />
    );
    expect(screen.getByRole("button", { name: /查看更早的 1 条消息（1 轮）/ })).toBeInTheDocument();
    // 关键回归：内容不会被整段折叠掉
    expect(screen.getByText("问题 249")).toBeInTheDocument();
    expect(screen.queryByText("问题 0")).not.toBeInTheDocument();
  });

  it("点击占位条：每次多展开 300 轮", async () => {
    const user = userEvent.setup();
    render(
      <ChatView {...baseProps} messages={makeLongMessages(320)} streaming={null} />
    );
    await user.click(screen.getByRole("button", { name: /查看更早的 140 条消息（140 轮）/ }));
    // 140 轮全部展开完，占位条消失
    expect(screen.queryByRole("button", { name: /查看更早的/ })).not.toBeInTheDocument();
    expect(screen.getByText("问题 0")).toBeInTheDocument();
  });

  it("500 turn 以内：不折叠，无占位条", () => {
    render(
      <ChatView {...baseProps} messages={makeLongMessages(250)} streaming={null} />
    );
    expect(screen.queryByRole("button", { name: /查看更早的/ })).not.toBeInTheDocument();
    expect(screen.getByText("问题 0")).toBeInTheDocument();
    expect(screen.getByText("问题 249")).toBeInTheDocument();
  });

  it("消息数阈值：轮数远低于阈值但消息数超限也折叠（高工具密度）", () => {
    // 150 轮 × 3 条消息 = 450 条；把阈值压到 300 → 折掉最早的若干轮
    const msgs: Msg[] = [];
    for (let i = 0; i < 150; i++) {
      msgs.push({ role: "user", content: `问题 ${i}` } as Msg);
      msgs.push({
        role: "assistant", content: null,
        tool_calls: [{ id: `c${i}`, type: "function", function: { name: "t", arguments: "{}" } }],
      } as unknown as Msg);
      msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `结果 ${i}` } as unknown as Msg);
    }
    render(
      <ChatView
        {...baseProps} messages={msgs} streaming={null}
        foldTurns={500} foldMessages={300}
      />
    );
    const btn = screen.getByRole("button", { name: /查看更早的/ });
    expect(btn).toBeInTheDocument();
    // 关键回归：不能因为「保底 100 轮」把折叠降级为 0（真实数据 69/69 都没折叠）
    expect(btn.textContent).not.toMatch(/查看更早的 0 /);
    // 最新一轮始终可见（工具卡默认收起，故断言用户消息）
    expect(screen.getByText("问题 149")).toBeInTheDocument();
    expect(screen.queryByText("问题 0")).not.toBeInTheDocument();
  });

  it("绝不把内容整段折叠掉：极少轮次 + 超多消息时至少留一轮", () => {
    // 34 轮 × 42 条 ≈ 1413 条消息（复刻真实会话形态）
    const msgs: Msg[] = [];
    for (let i = 0; i < 34; i++) {
      for (let j = 0; j < 42; j++) {
        msgs.push({ role: "user", content: `问题 ${i}-${j}` } as Msg);
      }
    }
    render(<ChatView {...baseProps} messages={msgs} streaming={null} />);
    // 有折叠但保留区非空
    expect(screen.getByRole("button", { name: /查看更早的/ })).toBeInTheDocument();
    expect(screen.getByText("问题 33-41")).toBeInTheDocument();
  });

  it("默认消息数阈值（500）：未超限则不折叠", () => {
    render(
      <ChatView {...baseProps} messages={makeLongMessages(250)} streaming={null}
        foldTurns={500} foldMessages={500} />
    );
    expect(screen.queryByRole("button", { name: /查看更早的/ })).not.toBeInTheDocument();
  });

  // 超时放宽到 20s：本用例含多次全量渲染 + 展开点击，慢速 CI runner
  // （2 核 Ubuntu）实测会超过默认 5s 上限。
  it("1000 turn：首屏只折叠溢出的 500 轮，一次点击即全部展开", { timeout: 20000 }, async () => {
    const user = userEvent.setup();
    render(
      <ChatView {...baseProps} messages={makeLongMessages(500)} streaming={null} />
    );
    // 1000 turn，溢出 500 → 折叠 500 轮（turn 500 起 = 问题 250）
    expect(screen.getByRole("button", { name: /查看更早的 500 条消息（500 轮）/ })).toBeInTheDocument();
    expect(screen.getByText("问题 250")).toBeInTheDocument();
    expect(screen.queryByText("问题 249")).not.toBeInTheDocument();
    expect(screen.getByText("问题 499")).toBeInTheDocument();

    // 一次点击展开 300 → 剩 200
    await user.click(screen.getByRole("button", { name: /查看更早的 500 条消息（500 轮）/ }));
    expect(screen.getByRole("button", { name: /查看更早的 200 条消息（200 轮）/ })).toBeInTheDocument();

    // 再点一次 → 全部可见
    await user.click(screen.getByRole("button", { name: /查看更早的 200 条消息（200 轮）/ }));
    expect(screen.queryByRole("button", { name: /查看更早的/ })).not.toBeInTheDocument();
    expect(screen.getByText("问题 0")).toBeInTheDocument();
    expect(screen.getByText("问题 499")).toBeInTheDocument();
  });
});

describe("ChatView", () => {
  it("content-visibility：末尾 3 轮强制真实渲染（贴底不能基于高度估算）", () => {
    render(
      <ChatView {...baseProps} messages={makeLongMessages(10)} streaming={null} />
    );
    const items = document.querySelectorAll(".turn-item");
    // 20 个 turn（每对问答 2 个）
    expect(items.length).toBe(20);
    const live = Array.from(items).filter((el) => el.classList.contains("turn-item-live"));
    // 末尾 3 轮 live，其余可用 content-visibility 估算
    expect(live.length).toBe(3);
    expect(live).toEqual(Array.from(items).slice(-3));
  });

  it("流式轮次也强制真实渲染（高度每帧在变）", () => {
    render(
      <ChatView
        {...baseProps}
        messages={makeLongMessages(3)}
        streaming={{ items: [{ type: "text", id: "s1", content: "生成中" }], turn: 1 }}
      />
    );
    const items = document.querySelectorAll(".turn-item");
    const last = items[items.length - 1];
    expect(last.classList.contains("turn-item-live")).toBe(true);
  });

  it("空会话渲染欢迎态（无消息气泡）", () => {
    render(
      <ChatView {...baseProps} messages={[]} streaming={null} />
    );
    expect(screen.getByText("lite-work", { exact: false })).toBeInTheDocument();
  });

  it("渲染用户/助手气泡与工具卡片（历史消息分组）", async () => {
    const user = userEvent.setup();
    render(
      <ChatView {...baseProps} messages={makeMsgs()} streaming={null} />
    );
    expect(screen.getByText("帮我读取配置文件")).toBeInTheDocument();
    expect(screen.getByText(/读取完成，共 20 行。/)).toBeInTheDocument();
    // execute_command 独立成卡（不并入紧凑的工具活动行），但**默认收起**——
    // 命令输出往往几十 KB，全展开会显著拖慢长会话（用户明确要求点击才展开）
    const card = screen.getByText("execute_command", { exact: false }).closest(".tool-card") as HTMLElement;
    expect(card).toBeTruthy();
    expect(within(card).queryByText("参数")).not.toBeInTheDocument();
    // 点击头部后展开参数与结果
    await user.click(within(card).getByRole("button"));
    expect(within(card).getByText("参数")).toBeInTheDocument();
    expect(within(card).getByText(/\[Command OK\]/)).toBeInTheDocument();
  });

  it("富结果工具卡（含 html 围栏）默认展开并渲染 iframe；普通结果仍走纯文本", () => {
    const msgs = [
      { role: "user", content: "预览邮件草稿" },
      {
        role: "assistant", content: null,
        tool_calls: [{
          id: "call_p", type: "function",
          function: { name: "email_send", arguments: '{"to":"a@b.c","subject":"s","body":"x","dry_run":true}' },
        }],
      },
      {
        role: "tool", name: "email_send", tool_call_id: "call_p",
        content: "[Email Preview]: 草稿已组装。\n```html\n<div style='padding:8px'><b>收件人</b>：a@b.c</div>\n```",
      },
      { role: "assistant", content: "预览如上。" },
    ] as unknown as Msg[];
    const { container } = render(<ChatView {...baseProps} messages={msgs} streaming={null} />);
    // email_send 普通工具原本进 compact 一行；富结果 → important 独立卡片且默认展开
    const card = screen.getByText("email_send", { exact: false }).closest(".tool-card") as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.className).not.toContain("tool-card-compact");
    // 结果走 Markdown 渲染 → html 围栏进沙箱 iframe
    expect(card.querySelectorAll("iframe.md-html-iframe").length).toBeGreaterThan(0);
  });

  it("普通文本结果（无围栏）仍为 compact 卡 + pre 纯文本", () => {
    const msgs = [
      { role: "user", content: "列邮件" },
      {
        role: "assistant", content: null,
        tool_calls: [{
          id: "call_l", type: "function",
          function: { name: "email_list", arguments: '{"max":10}' },
        }],
      },
      {
        role: "tool", name: "email_list", tool_call_id: "call_l",
        content: "[Email]: INBOX 共 10 封邮件（纯文本列表）",
      },
    ] as unknown as Msg[];
    render(<ChatView {...baseProps} messages={msgs} streaming={null} />);
    // 无围栏 → 不判富，走 compact 分档（不出现展开的"结果"块）
    expect(screen.queryByText("结果")).not.toBeInTheDocument();
  });

  // ---------------------------------------------------------------- 输出量档位（精简）

  it("精简档：工具活动压成一行「在做什么」，点开才出现明细", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <ChatView {...baseProps} messages={makeMsgs()} streaming={null} mode="concise" />
    );
    // 不再逐条出命令卡，只有一行摘要
    expect(container.querySelectorAll(".tool-card").length).toBe(0);
    const line = container.querySelector(".tool-activity-line") as HTMLElement;
    expect(line).toBeTruthy();
    expect(line.textContent).toContain("1 个工具");
    expect(line.textContent).toContain("exec×1");
    // 最终回答照常展示
    expect(screen.getByText(/读取完成，共 20 行。/)).toBeInTheDocument();
    // 点开这一行 → 明细里出现工具活动与工具卡（且明细内部仍是收起态）
    await user.click(line);
    const detail = container.querySelector(".tool-line-detail") as HTMLElement;
    expect(detail).toBeTruthy();
    // 明细里有工具卡（名称在 .tool-name 里），但内部仍是收起态
    expect(detail.querySelector(".tool-card .tool-name")?.textContent).toBe("execute_command");
    expect(within(detail).queryByText("参数")).not.toBeInTheDocument();
  });

  it("精简档：运行中的工具显示「正在<动词> <目标>」", () => {
    const msgs = [{ role: "user", content: "跑测试" }] as unknown as Msg[];
    const { container } = render(
      <ChatView
        {...baseProps}
        messages={msgs}
        streaming={{ items: [{ type: "activity", id: "a1", tools: [{ id: "t1", name: "execute_command", args: { command: "pytest -q" }, status: "running" }] }], turn: 1 }}
        mode="concise"
      />
    );
    const line = container.querySelector(".tool-activity-line") as HTMLElement;
    expect(line.className).toContain("running");
    expect(line.textContent).toContain("正在运行 pytest -q");
  });

  it("精简档：异常工具仍独立成卡并自动展开（安全阀）", () => {
    const msgs = [
      { role: "user", content: "跑测试" },
      {
        role: "assistant", content: null,
        tool_calls: [{
          id: "call_e", type: "function",
          function: { name: "execute_command", arguments: '{"command":"pytest -q"}' },
        }],
      },
      { role: "tool", name: "execute_command", tool_call_id: "call_e", content: "[Error] 1 failed" },
    ] as unknown as Msg[];
    const { container } = render(
      <ChatView {...baseProps} messages={msgs} streaming={null} mode="concise" />
    );
    const card = container.querySelector(".tool-card") as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.className).toContain("tool-card-important");
    // 异常默认展开 → 参数/结果可见，不必再点
    expect(within(card).getByText("参数")).toBeInTheDocument();
  });

  it("精简档：中间叙述（过场白）收成一行，点开才看全文", async () => {
    const user = userEvent.setup();
    const msgs = [
      { role: "user", content: "修一下 bug" },
      {
        role: "assistant", content: "我先看一下相关文件，然后定位问题。",
        tool_calls: [{ id: "c_r", type: "function", function: { name: "read_file", arguments: '{"filePath":"a.py"}' } }],
      },
      { role: "tool", name: "read_file", tool_call_id: "c_r", content: "def f(): pass" },
      {
        role: "assistant", content: "看完了，接下来跑测试确认。",
        tool_calls: [{ id: "c_x", type: "function", function: { name: "execute_command", arguments: '{"command":"pytest -q"}' } }],
      },
      { role: "tool", name: "execute_command", tool_call_id: "c_x", content: "[Command OK] 3 passed" },
      { role: "assistant", content: "已修复：a.py 的空实现。" },
    ] as unknown as Msg[];
    const { container } = render(
      <ChatView {...baseProps} messages={msgs} streaming={null} mode="concise" />
    );
    // 过场白不再是气泡：两段合成一行，且只有这一行
    expect(container.querySelectorAll(".narration-line").length).toBe(1);
    expect(screen.queryByText("我先看一下相关文件，然后定位问题。")).not.toBeInTheDocument();
    const line = container.querySelector(".narration-line") as HTMLElement;
    expect(line.textContent).toContain("过程说明 2 段");
    expect(line.textContent).toContain("我先看一下相关文件");
    // 最终回答（后面没有工具）照常完整显示
    expect(screen.getByText("已修复：a.py 的空实现。")).toBeInTheDocument();
    // 点开这一行 → 两段全文都在
    await user.click(line);
    const detail = container.querySelector(".narration-detail") as HTMLElement;
    expect(detail).toBeTruthy();
    expect(within(detail).getByText("我先看一下相关文件，然后定位问题。")).toBeInTheDocument();
    expect(within(detail).getByText("看完了，接下来跑测试确认。")).toBeInTheDocument();
  });

  it("精简档：没有后续工具的中间文本不当过场白（可能本身就是回答）", () => {
    const msgs = [
      { role: "user", content: "解释一下" },
      { role: "assistant", content: "这段代码做三件事：读、改、写。" },
    ] as unknown as Msg[];
    const { container } = render(
      <ChatView {...baseProps} messages={msgs} streaming={null} mode="concise" />
    );
    expect(container.querySelector(".narration-line")).toBeNull();
    expect(screen.getByText("这段代码做三件事：读、改、写。")).toBeInTheDocument();
  });

  it("工具卡片点击头部可折叠/展开参数", async () => {
    const user = userEvent.setup();
    render(
      <ChatView {...baseProps} messages={makeMsgs()} streaming={null} />
    );
    const header = screen.getByText("execute_command", { exact: false }).closest(".tool-card-header") as HTMLElement;
    // 默认收起 → 首次点击展开
    expect(within(header.parentElement as HTMLElement).queryByText("参数")).not.toBeInTheDocument();
    await user.click(header);
    expect(within(header.parentElement as HTMLElement).getByText("参数")).toBeInTheDocument();
    await user.click(header);
    expect(within(header.parentElement as HTMLElement).queryByText("参数")).not.toBeInTheDocument();
  });

  it("goal 横幅：设置会话目标后展示，loop 开启时带循环进度徽标", () => {
    render(
      <ChatView
        {...baseProps}
        messages={makeMsgs()}
        streaming={null}
        goal="完成 v1.4 发布"
        loop={{ count: 3, max: 10 }}
      />
    );
    expect(screen.getByText("完成 v1.4 发布")).toBeInTheDocument();
    expect(screen.getByText(/第 3\/10 轮/)).toBeInTheDocument();
  });

  it("无 goal 时不渲染横幅", () => {
    render(
      <ChatView {...baseProps} messages={makeMsgs()} streaming={null} goal={null} loop={null} />
    );
    expect(screen.queryByText(/自动推进/)).not.toBeInTheDocument();
  });

  it("审批卡片：pendingApprovals 渲染确认弹层，按钮回调", async () => {
    const onApprove = vi.fn();
    const user = userEvent.setup();
    render(
      <ChatView
        {...baseProps}
        messages={[]}
        streaming={null}
        pendingApprovals={[{ id: "ap1", action: "execute_command: rm -rf build", reason: "高危命令需确认" }]}
        onApprove={onApprove}
      />
    );
    expect(screen.getByText(/execute_command/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "允许执行" }));
    expect(onApprove).toHaveBeenCalledWith("ap1", true);
  });

  it("邮件草稿审批卡：只读摘要 + 允许/拒绝两键（编辑已移至气泡草稿卡）", async () => {
    const onApprove = vi.fn();
    const user = userEvent.setup();
    render(
      <ChatView
        {...baseProps}
        messages={[]}
        streaming={null}
        pendingApprovals={[{
          id: "ap_mail", action: "发送邮件：测试主题", reason: "批准后该邮件将被立即发送。",
          draft: {
            kind: "email", to: "a@b.c", cc: "", bcc: "",
            subject: "测试主题", body: "正文内容", html: "<p>正文内容</p>", attachments: [],
          },
        }]}
        onApprove={onApprove}
      />
    );
    // 只读摘要出现；编辑器已移除（不在审批卡内）
    expect(document.querySelector(".email-draft-editor")).toBeNull();
    expect(screen.getByText("a@b.c")).toBeInTheDocument();
    expect(screen.getByText("测试主题")).toBeInTheDocument();
    // 允许 → 纯 bool（内容已在气泡确认，无需 edits）
    await user.click(screen.getByRole("button", { name: "✓ 允许发送" }));
    expect(onApprove).toHaveBeenCalledWith("ap_mail", true, false);
    // 拒绝路径（审批卡通用拒绝与草稿卡拒绝同文案，取其一即可）
    await user.click(screen.getAllByRole("button", { name: "拒绝" })[0]);
    expect(onApprove).toHaveBeenCalledWith("ap_mail", false, false);
  });

  it("气泡草稿卡（```email-draft）：渲染可编辑块，确认后经 onSend 回传最终内容", async () => {
    const onSend = vi.fn();
    const user = userEvent.setup();
    const draftFence = "```email-draft\n" + JSON.stringify({
      id: "ed-abc123", to: "a@b.c", subject: "休假通知", body: "我下周休假",
      html: "", attachments: [],
    }) + "\n```";
    render(
      <ChatView
        {...baseProps}
        messages={[{ role: "assistant", content: "草稿如下：\n" + draftFence }]}
        streaming={null}
        onSend={onSend}
      />
    );
    // 草稿卡渲染 + 字段可编辑
    const toInput = screen.getByDisplayValue("a@b.c");
    await user.clear(toInput);
    await user.type(toInput, "boss@corp.com");
    // 确认 → onSend 携带修改后内容
    await user.click(screen.getByRole("button", { name: "确认发送这封" }));
    expect(onSend).toHaveBeenCalledTimes(1);
    const payload = onSend.mock.calls[0][0] as string;
    expect(payload).toContain("ed-abc123");
    expect(payload).toContain("boss@corp.com");
    expect(payload).toContain("休假通知");
    // 确认后按钮锁定
    expect(screen.getByRole("button", { name: "✓ 已确认" })).toBeDisabled();
  });

  it("多个待审批：只渲染一个弹层 + 序号标签，可切换并分别回调", async () => {
    const onApprove = vi.fn();
    const user = userEvent.setup();
    render(
      <ChatView
        {...baseProps}
        messages={[]}
        streaming={null}
        pendingApprovals={[
          { id: "a1", action: "read /outside/a", reason: "项目外路径" },
          { id: "a2", action: "read /outside/b", reason: "项目外路径" },
          { id: "a3", action: "read /outside/c", reason: "项目外路径" },
        ]}
        onApprove={onApprove}
      />
    );
    // 旧实现每张待审批各渲染一个全屏遮罩，多个遮罩互相覆盖、只有最后一张
    // 可见可点——点掉一张后下一张原位弹出，看着像「卡在问权限前」。
    expect(document.querySelectorAll(".approval-overlay")).toHaveLength(1);
    expect(screen.getByText(/第 1\/3 个待审批/)).toBeInTheDocument();
    expect(screen.getByText("read /outside/a")).toBeInTheDocument();
    // 序号标签切换到第 3 张
    const tabs = document.querySelectorAll(".approval-tab");
    expect(tabs).toHaveLength(3);
    await user.click(tabs[2] as HTMLElement);
    expect(screen.getByText("read /outside/c")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "允许执行" }));
    expect(onApprove).toHaveBeenCalledWith("a3", true);
  });

  // 结构不变量（jsdom 无布局，高度问题只能用无头浏览器量，见 PR 说明）：
  // 「命令 / 原因 / 判定意见」必须在 .approval-body 滚动区内，而按钮必须在其**外**——
  // 否则长命令 + 长理由 + 判定意见会把按钮挤出卡片，被 .approval-card 的
  // overflow:hidden 裁掉，用户点不到「允许/拒绝」。
  it("审批卡结构：中段在 .approval-body 滚动区，按钮在其外且在卡内", () => {
    render(
      <ChatView
        {...baseProps}
        messages={[]}
        streaming={null}
        pendingApprovals={[{
          id: "ap1",
          action: "execute_command: " + "x".repeat(400),
          reason: "高危命令需确认",
          judge_opinion: {
            source: "jev", level: "需确认", choice: "confirm",
            confidence: 0.72, threshold: 0.6, why: "判定理由",
          },
        }]}
        onApprove={() => {}}
      />
    );
    const card = document.querySelector(".approval-card")!;
    const body = document.querySelector(".approval-body")!;
    expect(body).toBeTruthy();
    // 中段三块都在滚动区里
    expect(body.querySelector(".approval-action")).toBeTruthy();
    expect(body.querySelector(".approval-reason")).toBeTruthy();
    expect(body.querySelector(".approval-opinion")).toBeTruthy();
    // 按钮不在滚动区里，且是卡片的直接子元素（常驻可见）
    expect(body.querySelector(".approval-buttons")).toBeNull();
    const direct = Array.from(card.children).some((c) => c.classList.contains("approval-buttons"));
    expect(direct).toBe(true);
  });
});

describe("QuestionBar（ask_user 非阻塞提问条）", () => {
  const questions = [{ id: "q1", question: "用哪个数据库？", options: ["PostgreSQL", "SQLite"] }];

  it("无问题时不渲染", () => {
    const { container } = render(
      <QuestionBar pendingQuestions={[]} onAnswerQuestion={() => {}} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("渲染问题与选项，点击选项即回调", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    render(<QuestionBar pendingQuestions={questions} onAnswerQuestion={onAnswer} />);
    await user.click(screen.getByRole("button", { name: "PostgreSQL" }));
    expect(onAnswer).toHaveBeenCalledWith("q1", "PostgreSQL");
  });

  it("自定义回答：输入并提交", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    render(<QuestionBar pendingQuestions={questions} onAnswerQuestion={onAnswer} />);
    const input = screen.getByPlaceholderText(/自定义回答/);
    await user.type(input, "MySQL");
    await user.click(screen.getByRole("button", { name: "提交" }));
    expect(onAnswer).toHaveBeenCalledWith("q1", "MySQL");
  });

  it("多选：勾选两项后一次提交（；拼接），可取消勾选", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    const multiQuestions = [{
      id: "q2", question: "要启用哪些功能？",
      options: ["邮件", "日历", "文档"], multiSelect: true,
    }];
    render(<QuestionBar pendingQuestions={multiQuestions} onAnswerQuestion={onAnswer} />);
    // 未选时提交按钮禁用
    const submit = screen.getByRole("button", { name: "提交" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    // 勾选两项
    await user.click(screen.getByRole("button", { name: /邮件/ }));
    await user.click(screen.getByRole("button", { name: /日历/ }));
    // 取消一项再选回
    await user.click(screen.getByRole("button", { name: /日历/ }));
    await user.click(screen.getByRole("button", { name: /日历/ }));
    await user.click(submit);
    expect(onAnswer).toHaveBeenCalledWith("q2", "邮件；日历");
  });

  it("多选问题也支持自定义输入补充", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    const multiQuestions = [{
      id: "q3", question: "保留哪些方案？", options: ["A", "B"], multiSelect: true,
    }];
    render(<QuestionBar pendingQuestions={multiQuestions} onAnswerQuestion={onAnswer} />);
    const input = screen.getByPlaceholderText(/自定义回答/);
    await user.type(input, "C 和 D");
    await user.click(screen.getByRole("button", { name: "提交" }));
    expect(onAnswer).toHaveBeenCalledWith("q3", "C 和 D");
  });

  // 用户反馈：「提交多选和提交不是同一个按钮，提交多选那个按钮太丑」。
  // 旧实现里多选的「提交所选」是塞在多选选项容器里的 .btn-approve（绿色审批
  // 按钮），而单选是下方另一行的「提交回答」——两个按钮两个样子两个位置。
  it("单选与多选共用同一颗提交按钮（同一位置、同一样式）", () => {
    const single = [{ id: "s1", question: "选哪个？", options: ["A", "B"] }];
    const multi = [{ id: "m1", question: "要哪些？", options: ["A", "B", "C"], multiSelect: true }];

    const { unmount } = render(
      <QuestionBar pendingQuestions={single} onAnswerQuestion={() => {}} />);
    const singleBtn = screen.getByRole("button", { name: "提交" });
    const singleRow = singleBtn.closest(".question-submit-row");
    const singleCls = singleBtn.className;
    unmount();

    render(<QuestionBar pendingQuestions={multi} onAnswerQuestion={() => {}} />);
    const multiBtn = screen.getByRole("button", { name: "提交" });
    const multiRow = multiBtn.closest(".question-submit-row");

    // 同一个容器（同一行，同一位置语义）
    expect(singleRow).toBeTruthy();
    expect(multiRow).toBeTruthy();
    // 同一个样式类
    expect(multiBtn.className).toBe(singleCls);
    expect(singleCls).toContain("btn-question-submit");
    // 多选的提交按钮不能再挂在选项容器里（旧 bug 的形态）
    expect(multiBtn.closest(".question-options")).toBeNull();
  });

  it("多选：勾选项与手写补充同时送出（不互相覆盖）", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    const multi = [{
      id: "m2", question: "要启用哪些？", options: ["邮件", "日历", "文档"], multiSelect: true,
    }];
    render(<QuestionBar pendingQuestions={multi} onAnswerQuestion={onAnswer} />);
    await user.click(screen.getByRole("button", { name: /邮件/ }));
    // 勾选后占位符会变（提示「可留空」），按当前状态取输入框
    const input = screen.getByRole("textbox");
    await user.type(input, "还要 RSS");
    await user.click(screen.getByRole("button", { name: "提交" }));
    expect(onAnswer).toHaveBeenCalledWith("m2", "邮件；还要 RSS");
  });

  it("多选：未勾选时也能只靠手写提交", async () => {
    const onAnswer = vi.fn();
    const user = userEvent.setup();
    const multi = [{
      id: "m3", question: "要启用哪些？", options: ["甲", "乙", "丙"], multiSelect: true,
    }];
    render(<QuestionBar pendingQuestions={multi} onAnswerQuestion={onAnswer} />);
    const submit = screen.getByRole("button", { name: "提交" });
    expect((submit as HTMLButtonElement).disabled).toBe(true);
    await user.type(screen.getByPlaceholderText(/自定义回答/), "全都不要");
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    await user.click(submit);
    expect(onAnswer).toHaveBeenCalledWith("m3", "全都不要");
  });
});

// ---------------------------------------------------------------- 对话跳转

describe("ChatView 对话跳转快捷键", () => {
  function renderWithScroll() {
    render(<ChatView {...baseProps} messages={makeMsgs()} streaming={null} />);
    return hijackScrollMetrics(getScrollEl());
  }

  it("Ctrl+End / Ctrl+Alt+G 跳到末尾，Ctrl+G / Ctrl+Home 跳到开头", () => {
    const scroll = renderWithScroll();

    fireEvent.keyDown(window, { key: "End", code: "End", ctrlKey: true });
    expect(scroll.top).toBe(1000);

    fireEvent.keyDown(window, { key: "g", code: "KeyG", ctrlKey: true });
    expect(scroll.top).toBe(0);

    fireEvent.keyDown(window, { key: "g", code: "KeyG", ctrlKey: true, altKey: true });
    expect(scroll.top).toBe(1000);

    fireEvent.keyDown(window, { key: "Home", code: "Home", ctrlKey: true });
    expect(scroll.top).toBe(0);
  });

  it("跳到开头后停止贴底，跳到末尾后恢复贴底", () => {
    const messages = [{ role: "user", content: "请持续输出" }] as Msg[];
    const chunk = (text: string) => ({
      items: [{ type: "text" as const, id: "stream", content: text }],
    });
    const { rerender } = render(
      <ChatView {...baseProps} messages={messages} streaming={chunk("一")} />
    );
    const scroll = hijackScrollMetrics(getScrollEl());

    // 跳到开头 → 停止贴底
    fireEvent.keyDown(window, { key: "Home", code: "Home", ctrlKey: true });
    expect(scroll.top).toBe(0);

    // 内容继续增长：仍停在顶部，不被拉回
    rerender(<ChatView {...baseProps} messages={messages} streaming={chunk("一\n二")} />);
    expect(scroll.top).toBe(0);

    // 跳到末尾 → 恢复贴底
    fireEvent.keyDown(window, { key: "End", code: "End", ctrlKey: true });
    expect(scroll.top).toBe(1000);

    // 内容再增长 → 继续跟随
    rerender(<ChatView {...baseProps} messages={messages} streaming={chunk("一\n二\n三")} />);
    expect(scroll.top).toBe(1000);
  });

  it("焦点在输入框内时不劫持 Ctrl+End / Ctrl+Home", () => {
    const scroll = renderWithScroll();
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);

    const ev = new KeyboardEvent("keydown", {
      key: "End", code: "End", ctrlKey: true, bubbles: true, cancelable: true,
    });
    ta.dispatchEvent(ev);

    expect(ev.defaultPrevented).toBe(false);
    expect(scroll.top).toBe(0);
    ta.remove();
  });
});

describe("ChatView 贴底状态回调（驱动 Composer 提示）", () => {
  it("上翻回调 false、回底回调 true，状态未变时不重复回调", () => {
    const onStickChange = vi.fn();
    render(
      <ChatView
        {...baseProps}
        messages={[{ role: "user", content: "请持续输出" }] as Msg[]}
        streaming={null}
        onStickChange={onStickChange}
      />
    );
    const el = getScrollEl();
    const scroll = hijackScrollMetrics(el);

    // 上翻（距底部 300px > 阈值 48px）→ 非贴底
    scroll.top = 300;
    fireEvent.scroll(el);
    expect(onStickChange).toHaveBeenLastCalledWith(false);

    // 状态未变：不重复回调（避免高频滚动反复 setState）
    onStickChange.mockClear();
    fireEvent.scroll(el);
    expect(onStickChange).not.toHaveBeenCalled();

    // 滚回底部 → 贴底
    scroll.top = 600;
    fireEvent.scroll(el);
    expect(onStickChange).toHaveBeenLastCalledWith(true);
  });
});
