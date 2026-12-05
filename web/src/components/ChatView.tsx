// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

import { cloneElement, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { DiffPre, DiffStats, isFileDiff } from "./FileDiff";
import AppIcon from "./AppIcon";
import type { Msg, SubAgentProgress, ToolCardInfo, WorkItem, WorktreeStatus } from "../types";
import { describeTool, summarizeText, summarizeTools, type OutputMode } from "../lib/outputMode";
import { buildTurnsCached, type RenderTurn, type TurnsCache } from "../lib/turnsBuilder";
import { agentIconOf } from "../lib/agentMeta";
import { formatMsgTime, formatMsgTimeFull } from "../lib/msgTime";
import { api } from "../api";
import {
  BoardBlock,
  CardsBlock,
  ChartBlock,
  CompareBlock,
  DiagramBlock,
  InteractiveBlock,
  KpiBlock,
  LayoutBlock,
  MermaidBlock,
  ProgressBlock,
  RICH_LANGS,
  TableBlock,
  TimelineBlock,
  rewriteLocalUrls,
  toFileUrl,
  tryParseRichBlock,
  type RichSegment,
  EmailDraftBlock,
} from "./RichBlocks";

// ---------------------------------------------------------------- 渲染助手

/** assistant 头像：按消息/条目的 agent 身份显示对应图标；
 *  无标记（历史消息）回退应用默认图标 */
function AgentAvatar({ agent, size = 26 }: { agent?: string; size?: number }) {
  if (!agent) return <AppIcon size={size} />;
  return (
    <div className="agent-avatar-emoji" style={{ width: size, height: size, fontSize: size * 0.62 }}
         title={agent}>
      {agentIconOf(agent)}
    </div>
  );
}

/** 气泡外下方的时间戳（到秒）。
 *
 * 位置在气泡**外面**而非气泡内：助手气泡里可能有很长的富块（图表/表格），
 * 贴在气泡内底部会让时间离消息顶部很远，视觉上对不上是哪条消息的时间。
 *
 * ts 缺失（本字段之前落盘的老消息）→ 整块不渲染，而不是伪造当前时间。
 */
function MessageTime({ ts }: { ts?: number }) {
  const text = formatMsgTime(ts);
  if (!text) return null;
  const full = formatMsgTimeFull(ts);
  return <div className="msg-time" title={full ? `发送于 ${full}` : undefined}>{text}</div>;
}

function ToolIcon({ name }: { name: string }) {
  const emoji = name.startsWith("git")
    ? "𑁍"
    : name.includes("search") || name.includes("outline") || name.includes("focus")
      ? "◆"
      : name.includes("write") || name.includes("replace") || name.includes("diff") || name.includes("patch")
        ? "✎"
        : name === "execute_command"
          ? "⚡"
          : name === "spawn_sub_agent"
            ? "◈"
            : name === "webfetch" || name === "webfetch_batch"
              ? "➤"
              : "☰";
  return <span className="tool-icon">{emoji}</span>;
}

/** 展示型回复的分段：md / html / chart / cards / kpi / timeline / table /
 *  compare / board / progress（intelligent UI——Agent 输出「数据 + 组件类型」，
 *  前端原生渲染）。
 *  - 无围栏：整条消息就是完整 HTML 文档（<!DOCTYPE html> / <html 开头且
 *     </html> 结尾）→ 整条渲染；
 *  - ```html 围栏：内容含 HTML 标签即渲染——片段也行（浏览器对 srcDoc
 *     自动补全文档结构）。仅纯文本（无标签）保留为普通代码块；
 *  - 富块围栏（RICH_LANGS）：JSON 可解析且形状合法 → 原生组件，
 *    否则保留为普通代码块。
 *  - streaming=true（流式渐进渲染）：末尾**未闭合**的围栏也尝试解析，
 *    让图表/卡片/图解随生成逐步出现，不必等整段回答收尾（对齐 GPT
 *    Intelligent UI 的流式编译器行为）。 */
/** mermaid 段：DSL 文本（非 JSON）——mermaid.render 现场渲染成 SVG。 */
type Segment =
  | { kind: "md"; text: string }
  | { kind: "html"; html: string }
  | { kind: "mermaid"; code: string }
  | RichSegment;

/** 流式期未闭合围栏的「半截 JSON」容错：补齐被截断的括号/引号后重试解析。
 *  仅在 streaming 模式启用——完整消息里的坏 JSON 仍回退代码块（不猜测）。 */
function repairTruncatedJson(raw: string): string | null {
  const s = raw.trim();
  if (!s || s[0] !== "{") return null;
  let inStr = false;
  let esc = false;
  const stack: string[] = []; // 未闭合的容器：{ 或 [
  for (const ch of s) {
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }
  let out = s;
  if (inStr) out += '"';
  // 丢弃结尾不完整的片段：悬挂逗号 / `"key":` / `"key": 值`
  out = out.replace(/,\s*$/, "");
  out = out.replace(/"[^"]*"\s*:\s*$/, "");
  out = out.replace(/,\s*"[^"]*"\s*:\s*$/, "");
  out = out.replace(/,\s*$/, "");
  // 按未闭合容器逆序补齐（数组补 ]、对象补 }）
  for (let i = stack.length - 1; i >= 0; i -= 1) out += stack[i] === "[" ? "]" : "}";
  return out;
}

type Fence = { start: number; end: number; lang: string; body: string; closed: boolean };

/** 扫描全部 3+ 反引号围栏（CommonMark 规则）：长度 4+ 的围栏吞掉内部的三反引号
 *  行——「外层四反引号包内层 ```xxx 样例」整体是一个普通代码块，里面的
 *  ```html / ```chart 字样不再被误拆成富块吞掉（讨论围栏语法本身时的标准写法）。 */
function scanFences(t: string): Fence[] {
  const re = /(`{3,})([\w+-]*)[ \t]*\r?\n?/g;
  const out: Fence[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(t)) !== null) {
    const openTok = m[1];
    const lang = m[2] ?? "";
    // 关闭围栏：等长（或更长）的反引号串、独占一行（前面只有空白）
    const closeRe = new RegExp(`^[ \t]*\`{${openTok.length},}[ \t]*$`, "m");
    const rest = t.slice(re.lastIndex);
    const cm = closeRe.exec(rest);
    const closeStart = cm ? re.lastIndex + cm.index : t.length;
    const end = cm ? closeStart + cm[0].length : t.length;
    const body = t.slice(re.lastIndex, closeStart);
    out.push({ start: m.index, end, lang, body, closed: !!cm });
    re.lastIndex = end; // 跳过围栏内部（含闭合行），天然避免嵌套误匹配
  }
  return out;
}

function splitSegments(text: string, streaming = false): Segment[] {
  const t = text ?? "";
  const trimmed = t.trim();
  if (
    /^<(!DOCTYPE\s+html|html[\s>])/i.test(trimmed) &&
    /<\/html>\s*$/i.test(trimmed)
  ) {
    return [{ kind: "html", html: trimmed }];
  }
  const segs: Segment[] = [];
  let last = 0;
  const richSet = new Set<string>(["html", "mermaid", ...RICH_LANGS]);
  const toSeg = (lang: string, raw: string): Segment | null => {
    if (lang === "html") {
      if (/<[a-zA-Z]/.test(raw)) return { kind: "html", html: raw };
      return null;
    }
    if (lang === "mermaid") {
      // DSL 非 JSON：非空即成段（语法错的降级在 MermaidBlock 内处理）
      return raw ? { kind: "mermaid", code: raw } : null;
    }
    return tryParseRichBlock(lang, raw);
  };
  for (const f of scanFences(t)) {
    if (!f.closed && !streaming) continue;         // 完整消息里未闭合 → 原样给 Markdown
    if (!f.closed && f.start < last) continue;     // 已被更早的未闭合富围栏消费
    const lang = f.lang.toLowerCase();
    const raw = f.body.trim();
    let seg: Segment | null = null;
    if (f.closed && richSet.has(lang)) {
      seg = toSeg(lang, raw);
    } else if (!f.closed && streaming) {
      // 流式期：闭合富围栏之外，再看「未闭合且直到结尾」的富语言围栏——
      // 图表/图解随生成逐步出现。半截 JSON 走容错补齐。
      if (raw.startsWith("{")) {
        seg = tryParseRichBlock(lang, raw) ?? (repairTruncatedJson(raw) ? tryParseRichBlock(lang, repairTruncatedJson(raw)!) : null);
      } else {
        seg = toSeg(lang, raw);
      }
      if (seg) {
        if (f.start > last) segs.push({ kind: "md", text: t.slice(last, f.start) });
        segs.push(seg);
        last = t.length; // 未闭合部分已被消费
        break;
      }
      continue;
    }
    if (seg) {
      if (f.start > last) segs.push({ kind: "md", text: t.slice(last, f.start) });
      segs.push(seg);
      last = f.end; // end 含关闭行——整块被消费，后续文本从关闭行之后继续
    }
    // seg=null（富语言但内容不可渲染 / 普通语言围栏）：整段留给 Markdown
    // 作为普通代码块渲染，last 不动
  }
  if (last < t.length) segs.push({ kind: "md", text: t.slice(last) });
  return segs.length ? segs : [{ kind: "md", text: t }];
}

/** 从 React 节点树提取纯文本（代码块复制用：高亮后是嵌套 span 树）。 */
function flattenText(node: React.ReactNode): string {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join("");
  if (typeof node === "object" && "props" in node) {
    return flattenText((node as { props?: { children?: React.ReactNode } }).props?.children);
  }
  return "";
}

/** 代码块增强：语言标签 + 一键复制 + 超长折叠。
 *  折叠态（> 24 行）只保留首屏 COLLAPSE_LINES 行**已高亮**的节点——
 *  CSS 只裁视觉、节点照样全进 DOM（实测 1 行代码高亮后约 18 个节点，
 *  上千行的会话这是主要 DOM 开销）。这里按文本行数裁剪 React 树，
 *  既省节点又保住语法配色。 */
const COLLAPSE_LINES = 16;

/** 按行数裁剪已高亮的 React 节点树（保留前 maxLines 行，其余丢弃）。 */
function sliceHighlighted(node: React.ReactNode, budget: { lines: number }): React.ReactNode {
  if (budget.lines <= 0) return null;
  if (typeof node === "string") {
    const parts = node.split("\n");
    if (parts.length - 1 <= budget.lines) {
      budget.lines -= parts.length - 1;
      return node;
    }
    const kept = parts.slice(0, budget.lines + 1).join("\n");
    budget.lines = 0;
    return kept;
  }
  if (typeof node === "number") return node;
  if (Array.isArray(node)) return node.map((n) => sliceHighlighted(n, budget));
  if (node && typeof node === "object" && "props" in node) {
    const el = node as React.ReactElement<{ children?: React.ReactNode }>;
    return cloneElement(el, undefined, sliceHighlighted(el.props.children, budget));
  }
  return node;
}

function CodeBlock({ lang, code, children }: {
  lang?: string;
  code: string;
  children?: React.ReactNode;
}) {
  const lines = useMemo(() => code.replace(/\n$/, "").split("\n").length, [code]);
  const collapsible = lines > 24;
  const [open, setOpen] = useState(!collapsible);
  const [copied, setCopied] = useState(false);
  const copy = () => {
    const clip = navigator.clipboard;
    if (!clip) return;
    void clip.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    }).catch(() => { /* 无权限：忽略（用户可手动选择） */ });
  };
  return (
    <div className={`md-code ${collapsible && !open ? "collapsed" : ""}`}>
      <div className="md-code-bar">
        <span className="md-code-lang">{lang || "text"}</span>
        <span className="md-code-meta">{lines} 行</span>
        <button className="md-code-copy" onClick={copy} title="复制代码">
          {copied ? "已复制 ✓" : "复制"}
        </button>
        {collapsible && (
          <button className="md-code-fold" onClick={() => setOpen((v) => !v)}
            title={open ? "收起长代码" : `展开全部 ${lines} 行`}>
            {open ? "收起" : `展开全部（${lines} 行）`}
          </button>
        )}
      </div>
      <pre>{collapsible && !open
        ? sliceHighlighted(children, { lines: COLLAPSE_LINES })
        : children}</pre>
    </div>
  );
}

/** Markdown 渲染共享组件覆盖：链接（防窗口劫持）、图片（本地路径 rewrite）、
 *  代码块（语言标签/复制/长代码折叠）。 */
const mdComponents: Components = {
  // 代码块：react-markdown 把 ```lang 的 lang 放在 code 元素 className（language-xxx），
  // 这里在 pre 层接管，统一包一层带工具栏的容器。
  pre: ({ children }) => {
    const el = Array.isArray(children) ? children[0] : children;
    const props = (el && typeof el === "object" && "props" in el)
      ? (el as { props?: { className?: string; children?: React.ReactNode } }).props
      : undefined;
    const cls = props?.className ?? "";
    const m = /language-([\w+-]+)/.exec(cls);
    const code = flattenText(props?.children);
    return <CodeBlock lang={m?.[1]} code={code}>{children}</CodeBlock>;
  },
  // 链接点击 = Electron 当前窗口导航 = 整个应用被外部页面替换。
  // 一律 preventDefault：http(s)/mailto 走 window.open（主进程
  // setWindowOpenHandler 转交系统默认浏览器），其余链接忽略。
  a: ({ href, children }) => (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        const h = href ?? "";
        if (/^(https?:|mailto:)/i.test(h)) window.open(h, "_blank");
      }}
      title={href}
    >
      {children}
    </a>
  ),
  // 图片：远程 URL 原样；workspace 相对路径 rewrite 到 /api/files/raw
  // （复用后端越界检查与鉴权）——assistant 引用本地图片（技能产物、
  // 截图、图表导出）不再断链。
  img: ({ src, alt }) => <img src={toFileUrl(src ?? "")} alt={alt ?? ""} loading="lazy" />,
};

/** 沙箱 iframe 渲染 Agent 回复中的 HTML（sandbox 无 allow-scripts，同 render_card 安全模型）。 */
function HtmlPreview({ html }: { html: string }) {
  const [showSrc, setShowSrc] = useState(false);
  return (
    <div className="md-html-frame">
      <iframe
        className="md-html-iframe"
        sandbox=""
        srcDoc={html}
        title="内联 HTML 预览"
      />
      <button className="md-html-toggle" onClick={() => setShowSrc((v) => !v)}>
        {showSrc ? "隐藏源码" : "查看源码"}
      </button>
      {showSrc && <pre className="md-html-src">{html}</pre>}
    </div>
  );
}

export function Markdown({ text, streaming = false, onEmailDraftConfirm }: {
  text: string; streaming?: boolean;
  onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void;
}) {
  const segs = useMemo(() => splitSegments(text, streaming), [text, streaming]);
  return (
    <div className="md">
      {segs.map((s, i) => {
        if (s.kind === "html") return <HtmlPreview key={i} html={rewriteLocalUrls(s.html)} />;
        if (s.kind === "chart") return <ChartBlock key={i} spec={s.spec} />;
        if (s.kind === "cards") return <CardsBlock key={i} spec={s.spec} />;
        if (s.kind === "kpi") return <KpiBlock key={i} spec={s.spec} />;
        if (s.kind === "timeline") return <TimelineBlock key={i} spec={s.spec} />;
        if (s.kind === "table") return <TableBlock key={i} spec={s.spec} />;
        if (s.kind === "compare") return <CompareBlock key={i} spec={s.spec} />;
        if (s.kind === "board") return <BoardBlock key={i} spec={s.spec} />;
        if (s.kind === "progress") return <ProgressBlock key={i} spec={s.spec} />;
        if (s.kind === "interactive") return <InteractiveBlock key={i} spec={s.spec} />;
        if (s.kind === "diagram") return <DiagramBlock key={i} spec={s.spec} />;
        if (s.kind === "layout") return <LayoutBlock key={i} spec={s.spec} />;
        if (s.kind === "email-draft") return (
          <EmailDraftBlock key={i} spec={s.spec} onConfirm={onEmailDraftConfirm} />
        );
        if (s.kind === "mermaid") return <MermaidBlock key={i} code={s.code} />;
        return (
          <ReactMarkdown
            key={i}
            remarkPlugins={[remarkGfm, remarkBreaks]}
            rehypePlugins={[rehypeHighlight]}
            components={mdComponents}
          >
            {s.text}
          </ReactMarkdown>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- 工具卡片

/** 运行中工具的实时已用时：自驱动 1s 重渲染（只重渲染本组件，不拖动整棵聊天树）。
 *  ≥60s 变黄提示「运行较久」——工具超时上限 120s，超时会被后端强制终止。 */
function ToolElapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => tick((v) => v + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  const sec = Math.max(0, Math.floor((Date.now() - since) / 1000));
  const slow = sec >= 60;
  return (
    <span className={`tool-status running ${slow ? "tool-slow" : ""}`} title={slow ? "运行较久：工具超时上限 120s，超时会被强制终止" : undefined}>
      ⏱ {sec}s{slow ? " · 运行较久" : ""}
    </span>
  );
}

/** 富内容卡片（render_card）：HTML 落盘 → sandbox iframe 渲染。
 *
 * 安全模型：iframe 无 allow-scripts（LLM 生成的脚本不执行）、无弹窗/顶层
 * 导航；相对路径（src="a.png"）rewrite 到 /api/files/raw（复用后端越界
 * 检查与鉴权），远程 https URL 原样。折叠态显示标题（元信息注释头解析）。
 */
function RichCard({ sessionId, card, mode = "standard" }: { sessionId: string; card: ToolCardInfo; mode?: OutputMode }) {
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState("");
  // 精简档：富卡也只留标题一行（iframe 里的成品往往很高，一屏就没了）
  const [open, setOpen] = useState(mode !== "concise");
  const [height, setHeight] = useState(0);

  // result 形如 "[Rich Card]: card_xxx\n卡片「标题」已渲染…"
  const cardId = useMemo(() => {
    const m = /\[Rich Card\]:\s*(card_[a-z0-9]+)/.exec(card.result ?? "");
    return m ? m[1] : null;
  }, [card.result]);

  useEffect(() => {
    if (!cardId || card.status !== "done" || html !== null) return;
    let alive = true;
    (async () => {
      try {
        const r = await api.card(sessionId, cardId);
        if (!alive) return;
        // 元信息注释头：<!-- litework-card: id=... title=... height=N at=... -->
        const meta = /<!--\s*litework-card:[^>]*-->/.exec(r.html)?.[0] ?? "";
        const h = /height=(\d+)/.exec(meta)?.[1];
        if (h) setHeight(parseInt(h, 10) || 0);
        // 相对路径 rewrite：src/href（双/单引号）与 CSS url() → /api/files/raw
        const rewritten = rewriteLocalUrls(r.html);
        setHtml(rewritten);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => { alive = false; };
  }, [cardId, card.status, sessionId, html]);

  const titleMatch = /title=([^\s>]*)/.exec(
    /<!--\s*litework-card:[^>]*-->/.exec(html ?? "")?.[0] ?? "",
  );
  const title = titleMatch ? decodeURIComponent(titleMatch[1]) : "";

  return (
    <div className={`rich-card ${open ? "open" : ""}`}>
      <button className="rich-card-head" onClick={() => setOpen((v) => !v)}>
        <span className="rich-card-icon">🎨</span>
        <span className="rich-card-title">{title || "富内容卡片"}</span>
        <span className="tool-status done">✓</span>
        <span className="tool-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="rich-card-body">
          {card.status === "running" && <div className="rich-card-loading">🎨 渲染卡片中…</div>}
          {card.status === "error" && <div className="rich-card-error">✗ 卡片生成失败</div>}
          {card.status === "done" && error && <div className="rich-card-error">✗ {error}</div>}
          {card.status === "done" && !error && html === null && (
            <div className="rich-card-loading">加载卡片…</div>
          )}
          {card.status === "done" && html !== null && (
            <iframe
              title={title || "rich card"}
              className="rich-card-frame"
              style={height ? { height: `${height}px` } : undefined}
              sandbox=""
              srcDoc={html}
            />
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 邮件 WYSIWYG 审批编辑器

/** 审批卡内的邮件确认卡：内容已在气泡草稿卡里编辑确认过，这里只做
 *  最终「允许/拒绝」开关（只读摘要 + 两键，不再嵌编辑器——编辑发生在
 *  对话气泡的 ```email-draft 块，避免同一内容两处编辑互相打架）。 */
function EmailDraftCard({ draft, onApprove, approvalId }: {
  draft: import("../types").ApprovalDraft;
  onApprove: (approvalId: string, approved: boolean, remember?: boolean, edits?: Record<string, string>) => void;
  approvalId: string;
}) {
  const submit = (approved: boolean) => onApprove(approvalId, approved, false);
  const row = (label: string, value: string) => (
    <div className="draft-summary-row" style={{ display: "flex", gap: 8, fontSize: 13, margin: "3px 0" }}>
      <span style={{ color: "var(--text-2)", minWidth: 52 }}>{label}</span>
      <span style={{ flex: 1, wordBreak: "break-all" }}>{value || "(空)"}</span>
    </div>
  );
  return (
    <div className="email-draft-card">
      <p className="approval-action">发送邮件：{draft.subject || "(无主题)"}</p>
      <div style={{ border: "1px dashed var(--border)", borderRadius: 8, padding: 10, margin: "8px 0" }}>
        {row("收件人", (draft.to ?? "").toString())}
        {draft.cc ? row("抄送", draft.cc.toString()) : null}
        {row("主题", (draft.subject ?? "").toString())}
        {(draft.attachments?.length ?? 0) > 0 && row("附件", (draft.attachments ?? []).join(", "))}
        <div style={{ color: "var(--text-2)", fontSize: 12, marginTop: 6 }}>
          内容已在上方草稿卡确认；如需再改，请拒绝后让我重新出草稿。
        </div>
      </div>
      <div className="draft-submit-row">
        <div className="draft-buttons">
          <button className="btn-deny" onClick={() => submit(false)}>拒绝</button>
          <button className="btn-approve" onClick={() => submit(true)}>✓ 允许发送</button>
        </div>
      </div>
    </div>
  );
}

/** 工具结果是否含可渲染富块（```html / ```chart / … 围栏）：是则该卡片走
 *  Markdown 渲染（预览盒/图表直出）且默认展开。门控从严：必须出现成对
 *  的三反引号富语言围栏才判富，普通文本结果仍走 <pre> 纯文本。 */
function isRichResult(result: string): boolean {
  if (!result) return false;
  const langs = "html|mermaid|" + RICH_LANGS.join("|");
  return new RegExp("```(" + langs + ")[ \\t]*\\r?\\n[\\s\\S]*?```", "i").test(result);
}

/** 工具结果超过 RESULT_MAX_CHARS 时，默认只渲染前 RESULT_PREVIEW_CHARS 字符
 *  （点「展开全部」再全渲染）。命令输出/文件读取常见几十 KB，整段进 DOM
 *  既费节点也费布局——而绝大多数时候用户只需要看开头几行。 */
const RESULT_MAX_CHARS = 8000;
const RESULT_PREVIEW_CHARS = 4000;

function ToolCard({ card, onEmailDraftConfirm, mode = "standard" }: { card: ToolCardInfo; onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void; mode?: OutputMode }) {
  const richResult = isRichResult(card.result ?? "");
  // 独立成卡（而非并入紧凑的工具活动行）：命令 / MCP / diff / 富结果 / 异常。
  // 注意「独立成卡」≠「默认展开」——命令输出默认收起，点击头部才展开。
  const important = card.name === "execute_command" || card.name.startsWith("mcp_") || isFileDiff(card.result ?? "") || richResult || card.status === "error" || card.status === "cancelled";
  // 精简档：除异常/取消（安全阀，必须自己弹出来）外一律收起，只留一行头部。
  const concise = mode === "concise";
  const alerting = card.status === "error" || card.status === "cancelled";
  // 只有 diff / 富结果 / 异常默认展开；命令与普通调用保持为紧凑的一行
  const autoOpen = alerting || (!concise && (isFileDiff(card.result ?? "") || richResult));
  const [open, setOpen] = useState(() => autoOpen);
  // 超长结果：默认只渲染前 RESULT_PREVIEW_CHARS，避免整段输出进 DOM
  const fullResult = card.result ?? "";
  const truncated = fullResult.length > RESULT_MAX_CHARS && !richResult && !isFileDiff(fullResult);
  const [showFullResult, setShowFullResult] = useState(false);

  useEffect(() => {
    if (alerting || (!concise && (isFileDiff(card.result ?? "") || isRichResult(card.result ?? "")))) setOpen(true);
  }, [card.result, card.status, alerting, concise]);

  // 卡死看门狗：running 超过「后端超时 + 15s 缓冲」仍无 after_execute → 标记疑似卡死。
  // 命中场景：事件循环被同步阻塞（wait_for 定时器无法触发）——后端永远不回，
  // 前端本地兜底让用户可感知（提示停止任务），而非计时器无限上涨。
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (card.status !== "running" || !card.startedAt) { setStalled(false); return; }
    const deadline = (card.timeoutMs ?? 120_000) + 15_000;
    const elapsed = Date.now() - card.startedAt;
    if (elapsed >= deadline) { setStalled(true); return; }
    const t = window.setTimeout(() => setStalled(true), deadline - elapsed);
    return () => window.clearTimeout(t);
  }, [card.status, card.startedAt, card.timeoutMs]);

  const statusClass = card.status === "running" ? "running" : card.status;
  const argsPreview = typeof card.args === "string"
    ? card.args
    : JSON.stringify(card.args) ?? "";

  return (
    <div className={`tool-card ${statusClass} ${important ? "tool-card-important" : "tool-card-compact"}`}>
      <button className="tool-card-header" onClick={() => setOpen(!open)}>
        <ToolIcon name={card.name} />
        <span className="tool-name">{card.name}</span>
        <span className="tool-args-preview">{argsPreview.slice(0, 120)}</span>
        {card.status === "running" && (stalled
          ? <span className="tool-status stalled"
              title="已超过后端超时上限仍无响应——事件循环可能被阻塞。可点击输入区「停止」终止任务后重试">
              ⚠ 疑似卡死
            </span>
          : card.startedAt
            ? <ToolElapsed since={card.startedAt} />
            : <span className="tool-status running">运行中…</span>)}
        {card.status === "done" && <span className="tool-status done">✓ {card.durationMs !== undefined ? `${card.durationMs}ms` : "完成"}</span>}
        {card.status === "cancelled" && <span className="tool-status cancelled">已取消</span>}
        {card.status === "error" && <span className="tool-status error">执行异常</span>}
        <span className="tool-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="tool-card-body">
          <div className="tool-block">
            <div className="tool-block-label">参数</div>
            <pre>{JSON.stringify(card.args, null, 2)}</pre>
          </div>
          {card.result && (
            <div className="tool-block">
              <div className="tool-block-label">结果</div>
              <DiffStats text={fullResult} />
              {richResult ? (
                <Markdown text={fullResult} onEmailDraftConfirm={onEmailDraftConfirm} />
              ) : (
                <>
                  <DiffPre text={truncated && !showFullResult ? fullResult.slice(0, RESULT_PREVIEW_CHARS) : fullResult} />
                  {truncated && (
                    <button className="tool-result-more" onClick={() => setShowFullResult((v) => !v)}>
                      {showFullResult
                        ? "收起"
                        : `展开全部（共 ${fullResult.length.toLocaleString()} 字符）`}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 精简档的「一行流」：整轮工具活动只占一行——运行中显示「正在做什么」，
 *  结束后变为「8 个工具 · 42s · read×3 · exec×2」。点这行才展开明细
 *  （分类 chips + 逐个工具卡，且明细内部默认也都收起）。
 *
 *  设计意图（对齐 DeepSeek harness 的输出量选择）：默认只回答「现在在做什么」，
 *  而不是把每个工具的参数与结果堆进视野；需要审计时一层层点开即可。 */
function ActivityLine({ tools, onEmailDraftConfirm }: {
  tools: ToolCardInfo[];
  onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const s = useMemo(() => summarizeTools(tools), [tools]);
  const running = s.running;
  const failed = s.failed > 0;
  const label = running
    ? `正在${describeTool(running)}${s.total > 1 ? ` · ${s.done + 1}/${s.total} 步` : ""}…`
    : summarizeText(s);
  return (
    <div className="tool-activity-line-wrap">
      <button
        className={`tool-activity-line${running ? " running" : failed ? " failed" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title={tools.map((t) => `${t.name}：${describeTool(t)}`).join("\n")}
      >
        {running
          ? <span className="tool-line-spinner" />
          : <span className="tool-line-mark">{failed ? "!" : "✓"}</span>}
        <span className="tool-line-text">{label}</span>
        <span className="tool-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="tool-line-detail">
          <ToolActivity tools={tools} />
          {tools.map((tool) => (
            <ToolCard key={tool.id} card={tool} mode="concise" onEmailDraftConfirm={onEmailDraftConfirm} />
          ))}
        </div>
      )}
    </div>
  );
}

function ToolActivity({ tools }: { tools: ToolCardInfo[] }) {
  return (
    <div className="tool-activity" title={tools.map((tool) => tool.name).join(" · ")}>
      <span className="tool-activity-label">工具</span>
      {tools.slice(-8).map((tool) => (
        <span className={`tool-activity-item ${tool.status}`} key={tool.id}>
          <ToolIcon name={tool.name} />
          <span>{tool.name}</span>
          <span className="tool-activity-state">
            {tool.status === "running" ? "…" : tool.status === "done" ? "✓" : "!"}
          </span>
        </span>
      ))}
      {tools.length > 8 && <span className="tool-activity-more">+{tools.length - 8}</span>}
    </div>
  );
}

// ---------------------------------------------------------------- 子 Agent 活动卡

function SubAgentCard({ card, mode = "standard" }: { card: ToolCardInfo; mode?: OutputMode }) {
  const sa = card.subagent;
  const [open, setOpen] = useState(mode !== "concise" && (!sa || sa.status === "running"));
  const [showSummary, setShowSummary] = useState(false);
  const running = card.status === "running" && (!sa || sa.status === "running");
  const roleLabel = sa?.role ?? "general";
  // 实时输出框贴底跟随：stickRef 只由真实用户滚动事件改变，
  // 流式追加内容后同步滚到底部（与主聊天流 ChatView 同一套策略）
  const streamRef = useRef<HTMLPreElement>(null);
  const streamStickRef = useRef(true);
  const handleStreamScroll = useCallback(() => {
    const el = streamRef.current;
    if (!el) return;
    streamStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  }, []);
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (el && streamStickRef.current) el.scrollTop = el.scrollHeight;
  }, [sa?.streaming_text, open]);
  return (
    <div className={`subagent-card ${running ? "running" : "finished"}`}>
      <button className="subagent-header" onClick={() => setOpen(!open)}>
        <span className="subagent-icon">◈</span>
        <span className="subagent-role">子 Agent · {roleLabel}</span>
        {running && <span className="subagent-spinner" />}
        <span className="subagent-status">
          {running
            ? `运行中${sa?.turn ? ` · 第 ${sa.turn} 轮` : ""}`
            : sa?.status === "interrupted" ? "⚠ 已中断"
            : sa?.status === "error" ? "✗ 异常结束" : "✓ 已完成"}
          {sa?.tokens != null && !running ? ` · ${sa.tokens} tokens` : ""}
        </span>
        <span className="tool-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="subagent-body">
          {sa?.task && <div className="subagent-task" title={sa.task}>{sa.task}</div>}
          <div className="subagent-steps">
            {(sa?.steps ?? []).map((step, i) => (
              <div className={`subagent-step ${step.status}`} key={`${step.tool}-${i}`}>
                <span className="subagent-step-state">
                  {step.status === "running" ? "⋯" : step.status === "done" ? "✓" : "!"}
                </span>
                <span className="subagent-step-tool">{step.tool}</span>
                {step.brief && <span className="subagent-step-brief" title={step.brief}>{step.brief}</span>}
                {step.durationMs != null && <span className="subagent-step-dur">{step.durationMs}ms</span>}
              </div>
            ))}
            {running && (!sa || sa.steps.length === 0) && <div className="subagent-step running"><span className="subagent-step-state">⋯</span><span>正在启动…</span></div>}
          </div>
          {sa?.streaming_text && running && (
            <div className="subagent-streaming">
              <div className="subagent-streaming-label">实时输出</div>
              <pre className="subagent-streaming-body" ref={streamRef} onScroll={handleStreamScroll}>{sa.streaming_text}</pre>
            </div>
          )}
          {!running && sa?.summary && (
            <div className="subagent-summary">
              <button className="subagent-summary-toggle" onClick={() => setShowSummary(!showSummary)}>
                {showSummary ? "▾ 隐藏总结" : "▸ 查看总结"}
              </button>
              {showSummary && <div className="subagent-summary-body"><Markdown text={sa.summary} /></div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** 精简档的「过程叙述」行：中间叙述（后面还跟着工具调用的那些 text）
 *  合成一行可展开的提示，不再占一整个气泡。
 *
 *  理由：这类句子本质是「我要去做什么」的过场白（「我先看一下文件」「接下来跑测试」），
 *  真正有价值的是随后的工具行动与最终回答。逐条铺成气泡时，一屏里正文被挤到看不见，
 *  用户读到的全是模型的自言自语——这正是「罗嗦」的来源。
 *  位置在原文处，点开仍能看全文（信息不删，只是默认收起）。 */
function NarrationLine({ texts }: { texts: { id: string; content: string }[] }) {
  const [open, setOpen] = useState(false);
  const joined = texts.map((t) => t.content.trim()).filter(Boolean);
  if (joined.length === 0) return null;
  const first = joined[0].split("\n")[0];
  const label = joined.length > 1 ? `过程说明 ${joined.length} 段 · ${first}` : first;
  return (
    <div className="narration-line-wrap">
      <button
        className={`narration-line${open ? " open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title={joined.join("\n\n")}
      >
        <span className="narration-mark">›</span>
        <span className="narration-text">{label}</span>
        <span className="tool-chevron">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="narration-detail">
          {joined.map((t, i) => (
            <div className="narration-detail-item" key={i}><Markdown text={t} /></div>
          ))}
        </div>
      )}
    </div>
  );
}

/** 精简档渲染：把**连续的**工具条目（activity 组与历史 tool 条目都算）合并成
 *  一行摘要；diff / 富结果 / 异常这些「内容型或需要人看」的仍单独成卡。
 *
 *  必须处理历史消息里的 `type:"tool"` 独立条目——它们不走 activity 分组，
 *  只看 activity 的话历史轮次仍会逐卡铺开（精简档就形同虚设）。
 *
 *  中间叙述（后面还有工具调用的 text）同样只留一行摘要：它们是过场白，
 *  铺成气泡就把正文挤出视野。**末尾没有后续工具**的那段仍完整显示——那是回答本身。 */
function ConciseWorkItems({ items, sessionId, streaming, onEmailDraftConfirm }: {
  items: WorkItem[]; sessionId: string; streaming: boolean;
  onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void;
}) {
  const nodes: React.ReactNode[] = [];
  let buf: ToolCardInfo[] = [];
  /** 收集到的过场白（该轮所有「后面还有工具」的 text）——合成一行，渲染在**首段出现的位置** */
  const narrations: { id: string; content: string }[] = [];
  let narrationIdx = -1;
  const flush = () => {
    if (buf.length === 0) return;
    nodes.push(<ActivityLine key={`line-${buf[0].id}`} tools={buf} onEmailDraftConfirm={onEmailDraftConfirm} />);
    buf = [];
  };
  const pushTool = (tool: ToolCardInfo) => {
    const standalone = !!tool.result && (isFileDiff(tool.result) || isRichResult(tool.result));
    if (standalone || tool.status === "error" || tool.status === "cancelled" || tool.name.startsWith("spawn")
      || tool.name === "render_card") {
      flush();
      nodes.push(tool.name === "render_card"
        ? <RichCard key={tool.id} sessionId={sessionId} card={tool} mode="concise" />
        : tool.name.startsWith("spawn")
          ? <SubAgentCard key={tool.id} card={tool} mode="concise" />
          : <ToolCard key={tool.id} card={tool} mode="concise" onEmailDraftConfirm={onEmailDraftConfirm} />);
      return;
    }
    buf.push(tool);
  };
  // 某段 text 之后是否还有工具活动（有 = 过场白，无 = 回答本身）。
  // 预扫一次记录「最后一个工具项下标」：逐段 slice 会让长轮次退化成 O(n²)。
  let lastToolIdx = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].type !== "text") { lastToolIdx = i; break; }
  }
  const hasToolAfter = (idx: number) => idx < lastToolIdx;
  for (const [idx, item] of items.entries()) {
    if (item.type === "text") {
      flush();
      if (hasToolAfter(idx) && item.content.trim()) {
        if (narrationIdx < 0) {
          narrationIdx = nodes.length;
          nodes.push(null); // 占位：先占住「首段过场白」的位置，末尾统一填内容
        }
        narrations.push({ id: item.id, content: item.content });
        continue;
      }
      nodes.push(
        <div className="msg-row assistant timeline-text" key={item.id}>
          <AgentAvatar agent={item.agent} />
          <div className="msg-col">
            <div className="bubble assistant-bubble">
              <Markdown text={item.content} streaming={streaming} />
              {streaming && item.id === items[items.length - 1]?.id && <span className="cursor"><span /></span>}
            </div>
            <MessageTime ts={item.ts} />
          </div>
        </div>,
      );
      continue;
    }
    const tools = item.type === "activity" ? item.tools : [item.card];
    for (const tool of tools) pushTool(tool);
  }
  flush();
  if (narrationIdx >= 0) {
    nodes[narrationIdx] = <NarrationLine key="narration" texts={narrations} />;
  }
  return <div className="work-timeline">{nodes}</div>;
}

function WorkItems({ items, sessionId, streaming = false, mode = "standard", onEmailDraftConfirm }: {
  items: WorkItem[]; sessionId: string; streaming?: boolean; mode?: OutputMode;
  onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void;
}) {
  if (mode === "concise") {
    return <ConciseWorkItems items={items} sessionId={sessionId} streaming={streaming} onEmailDraftConfirm={onEmailDraftConfirm} />;
  }
  return (
    <div className="work-timeline">
      {items.map((item) => {
        if (item.type === "text") {
          return (
            <div className="msg-row assistant timeline-text" key={item.id}>
              <AgentAvatar agent={item.agent} />
              <div className="msg-col">
                <div className="bubble assistant-bubble">
                  <Markdown text={item.content} streaming={streaming} />
                  {streaming && item.id === items[items.length - 1]?.id && <span className="cursor"><span /></span>}
                </div>
                {/* 流式期用本地打点（App.tsx llm:stream），任务结束重拉快照被后端 ts 覆盖 */}
                <MessageTime ts={item.ts} />
              </div>
            </div>
          );
        }
        if (item.type === "activity") {
          const important = item.tools.filter((tool) =>
            tool.name === "execute_command" || tool.name.startsWith("mcp_") || isFileDiff(tool.result ?? "")
            || tool.status === "error" || tool.status === "cancelled");
          const compact = item.tools.filter((tool) => !important.includes(tool));
          return (
            <div className="work-item-group" key={item.id}>
              {compact.length > 0 && <ToolActivity tools={compact} />}
              {important.map((tool) => tool.name === "render_card"
                ? <RichCard key={tool.id} sessionId={sessionId} card={tool} />
                : <ToolCard key={tool.id} card={tool} mode={mode} onEmailDraftConfirm={onEmailDraftConfirm} />)}
            </div>
          );
        }
        // spawn_sub_agent 独立卡：渲染子 Agent 活动面板
        if (item.card.name === "spawn_sub_agent") {
          return <SubAgentCard key={item.id} card={item.card} mode={mode} />;
        }
        if (item.card.name === "render_card") {
          return <RichCard key={item.id} sessionId={sessionId} card={item.card} />;
        }
        return <ToolCard key={item.id} card={item.card} mode={mode} onEmailDraftConfirm={onEmailDraftConfirm} />;
      })}
    </div>
  );
}

// ---------------------------------------------------------------- 消息气泡

function MessageBubble({ message, onEmailDraftConfirm }: {
  message: Msg;
  onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void;
}) {
  if (message.role === "user") {
    return (
      <div className="msg-row user">
        <div className="msg-col right">
          <div className="bubble user-bubble">
            {message.queued && <span className="queued-badge" title="已提交，Agent 将在当前任务下一回合处理">已入队 ⏳</span>}
            <Markdown text={message.content ?? ""} />
          </div>
          <MessageTime ts={message.ts} />
        </div>
      </div>
    );
  }
  return (
    <div className="msg-row assistant">
      <AgentAvatar agent={message.agent} />
      <div className="msg-col">
        <div className="bubble assistant-bubble">
          {message.content && (
            <Markdown
              text={message.content}
              onEmailDraftConfirm={(edits) => onEmailDraftConfirm?.(edits)}
            />
          )}
        </div>
        <MessageTime ts={message.ts} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- 正在生成

function StreamingTurn({ items, sessionId, turn, mode = "standard", onEmailDraftConfirm }: { items: WorkItem[]; sessionId: string; turn?: number; mode?: OutputMode; onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void }) {
  return (
    <>
      {items.length === 0 && <div className="timeline-thinking"><span className="dot" /><span className="dot" /><span className="dot" /><span className="thinking-text">思考中…{turn ? ` (第 ${turn} 轮)` : ""}</span></div>}
      <WorkItems items={items} sessionId={sessionId} streaming mode={mode} onEmailDraftConfirm={onEmailDraftConfirm} />
    </>
  );
}

// ---------------------------------------------------------------- 历史消息分组

// buildTurns/RenderTurn 已抽出为 lib/turnsBuilder.ts 的增量构建器
// （P0 性能防御）：纯追加时历史 turn 对象引用复用 → memo 跳过重渲染；
// 跨批次 tool 回填以不可变替换生成新 turn 对象，仅该轮重渲；
// 前缀指纹校验失败（编辑/删除）时自动全量重建。

// ---------------------------------------------------------------- 轮次渲染（memo）

// 单轮渲染组件：props 只有 turn 对象本身。流式刷新（~80ms/次）时
// 历史 turns 引用不变（useMemo 缓存），memo 直接跳过重渲染，
// 只有正在增长的流式轮次重新渲染——长会话也不怕
const TurnItem = memo(function TurnItem({ turn, sessionId, onEmailDraftConfirm, mode = "standard", live = false }: {
  turn: RenderTurn; sessionId: string;
  mode?: OutputMode;
  onEmailDraftConfirm?: (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => void;
  /** 强制真实渲染（跳过 content-visibility 的高度估算）：流式轮次与末尾几轮 */
  live?: boolean;
}) {
  const streaming = turn.key.startsWith("streaming-");
  return (
    // turn-item：屏幕外的轮次靠 content-visibility:auto 跳过布局与绘制。
    // 长会话里通常只有 2-3 轮在视口内，其余全在付 layout/paint 成本。
    // 正在增长的流式轮次与末尾轮次不加（高度估算会干扰贴底）。
    <div className={`turn-item${streaming || live ? " turn-item-live" : ""}`}>
      {streaming ? (
        <StreamingTurn items={turn.items} sessionId={sessionId} turn={turn.streamTurn} mode={mode} onEmailDraftConfirm={onEmailDraftConfirm} />
      ) : (
        <>
          {turn.user && <MessageBubble message={turn.user} onEmailDraftConfirm={onEmailDraftConfirm} />}
          {turn.items.length > 0 && (
            <WorkItems items={turn.items} sessionId={sessionId} mode={mode} onEmailDraftConfirm={onEmailDraftConfirm} />
          )}
          {turn.assistant && turn.assistant.content && (
            <div className="msg-row assistant">
              <AgentAvatar agent={turn.assistant.agent} />
              <div className="msg-col">
                <div className="bubble assistant-bubble">
                  <Markdown text={turn.assistant.content} onEmailDraftConfirm={onEmailDraftConfirm} />
                </div>
                <MessageTime ts={turn.assistant.ts} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
});

// ---------------------------------------------------------------- 主组件

// 各 Agent 的空态欢迎语与场景入口（AGI 通用入口：办公/调研/代码一站式）
const AGENT_WELCOME: Record<string, { title: string; sub: string; hints: [string, string][] }> = {
  build: {
    title: "lite-work",
    sub: "手写内核的 Code 开发 Agent，已就绪。",
    hints: [
      ["🔍 查看项目结构", "帮我查看这个项目的代码结构"],
      ["🕵️ 搜索 TODO 并分析", "帮我搜索代码里所有 TODO 标记并分析"],
      ["🧪 运行测试并总结", "运行测试并总结结果"],
      ["🔎 审查代码改动", "审查当前未提交的代码改动"],
    ],
  },
  office: {
    title: "lite-work · 办公助手",
    sub: "写文档、做表格、生成 PPT、数据分析，产出直接保存为文件。",
    hints: [
      ["📄 写周报", "帮我写一份本周周报，生成 Word 文档"],
      ["📊 做数据表格", "帮我把这些数据整理成 Excel 表格"],
      ["🎞️ 生成 PPT", "帮我做一份汇报 PPT，先给我大纲"],
      ["📈 数据分析", "帮我分析一组数据并生成图表"],
      ["📝 写正式文档", "帮我起草一份项目实施方案文档"],
      ["📝 会议纪要", "帮我整理这段会议记录，生成会议纪要"],
    ],
  },
  research: {
    title: "lite-work · 调研助手",
    sub: "联网查证、多来源交叉验证，输出带来源标注的调研报告。",
    hints: [
      ["🔎 快速查证", "帮我查证一个问题的最新权威说法，并注明来源"],
      ["📋 行业调研", "帮我调研某个行业的现状与趋势，生成调研报告"],
      ["⚖️ 对比分析", "帮我对比两个产品的差异，输出对比表格"],
      ["📄 生成报告", "把刚才的调研结果整理成 Word 报告"],
    ],
  },
  plan: {
    title: "lite-work · 规划模式",
    sub: "只读分析：探查代码库、设计实现方案，不改任何文件。",
    hints: [
      ["📋 制定实现计划", "分析需求并列出实现计划的 TODO 清单"],
      ["🏗️ 评估技术方案", "评估当前架构，给出改进建议"],
      ["🧭 阅读并讲解代码", "阅读核心模块并讲解执行流程"],
    ],
  },
};

function EmptyState({ currentAgent, onSend, onOpenTemplate }: {
  currentAgent: string;
  onSend: (p: string) => void;
  /** 打开「从模板做 PPT」：与对话并列的创作入口 */
  onOpenTemplate?: () => void;
}) {
  const w = AGENT_WELCOME[currentAgent] ?? AGENT_WELCOME.build;
  return (
    <div className="empty-state">
      <div className="empty-logo"><AppIcon size={76} /></div>
      <h2>{w.title}</h2>
      <p>{w.sub}</p>
      <div className="empty-hints">
        {w.hints.map(([label, prompt]) => (
          <button key={label} onClick={() => onSend(prompt)}>{label}</button>
        ))}
      </div>
      {onOpenTemplate && (
        <button className="empty-action" onClick={onOpenTemplate}>
          ✨ 从模板做 PPT
          <span>选版式、填内容，生成后直接微调</span>
        </button>
      )}
    </div>
  );
}

/** 贴底判定阈值（px）：距底部小于该值视为"在底部" */
const STICK_THRESHOLD_PX = 48;

// ------------------------------------------------------------ 超长会话折叠
// 语义是**滑窗**：阈值内全渲染；超出一条就折叠最靠前的一条，超出 N 条就折叠
// 最靠前的 N 条（折叠量 = 溢出量，而不是「一律只留最近 300」）。
// 两个维度取更激进的那个：轮数阈值照顾「很多短轮次」，消息数阈值照顾
// 「一条指令 + 几百次工具调用」（实测 1413 条消息只折算出 34 轮——只按轮数
// 阈值的话永远不会触发，这是 v1.6.0 之前折叠在主场景失效的原因）。
/** 折叠轮数阈值（超过即折叠最早的多余轮次） */
const FOLD_THRESHOLD = 500;
/** 折叠消息数阈值（1 轮可含几十条工具消息，故必须单独有一条消息维度） */
const FOLD_MESSAGES = 500;
/** 点击占位条每次多展开的轮数 */
const EXPAND_STEP = 300;

/** 末尾多少轮强制真实渲染（跳过 content-visibility 的高度估算）。
 *  贴底是 scrollTop = scrollHeight：底部轮次若用估算高度，滚到底后会因
 *  真实高度不同而继续长高（表现为「贴底了又飘一截」）。末尾轮次本来就在
 *  视口附近、必然要布局，标记 live 不损失收益。 */
const TAIL_LIVE_TURNS = 3;

/**
 * 算出要折叠掉的前缀轮次数（0 = 不折叠）。
 *
 * 滑窗语义：溢出多少折多少，不是「一律只留最近 N」——
 * 501 条消息时只折叠最早的 1 条，510 条时折叠最早的 10 条。
 *
 * 两个维度独立计算后取更激进者：轮数（很多短轮次）/ 消息数（工具密集，
 * 1413 条消息只折算出 34 轮——只看轮数永远不会触发）。
 * 结果夹在 [0, total-1]：至少保留一轮，**绝不允许把内容全部折叠掉**
 * （历史事故：500 条时整段被折叠，界面空白看不到任何消息）。
 */
export function computeFoldFrom(
  turns: { msgCount?: number }[],
  foldTurns: number,
  foldMessages: number,
): number {
  const total = turns.length;
  if (total <= 1) return 0;
  let from = 0;

  // 轮数维度：超出的轮次折掉
  if (foldTurns > 0 && total > foldTurns) {
    from = total - foldTurns;
  }

  // 消息数维度：从最新一轮往前累计，装不下就把更早的整轮折掉
  if (foldMessages > 0) {
    let acc = 0;
    let cut = 0;
    for (let i = total - 1; i >= 0; i--) {
      const count = turns[i].msgCount ?? 1;
      if (acc + count > foldMessages) { cut = i + 1; break; }
      acc += count;
    }
    from = Math.max(from, cut);
  }

  return Math.min(from, total - 1);
}

export default function ChatView({
  sessionId,
  sessionTitle,
  messages,
  streaming,
  running,
  turn,
  goal,
  loop,
  pendingApprovals,
  subAgentRecords,
  skillLoaded,
  onSend,
  onStop,
  onApprove,
  currentAgent,
  unfinished,
  onContinue,
  worktreeEnabled,
  worktreeStatus,
  worktreeConflicts,
  worktreeMerge,
  onWorktreeDiff,
  onWorktreeMerge,
  onWorktreeAiMerge,
  onWorktreeAbortMerge,
  onWorktreeDiscard,
  foldTurns = FOLD_THRESHOLD,
  foldMessages = FOLD_MESSAGES,
  mode = "standard",
  onStickChange,
  onOpenTemplate,
}: {
  sessionId: string;
  sessionTitle: string;
  messages: Msg[];
  streaming: { items: WorkItem[]; turn?: number } | null;
  running: boolean;
  turn: number;
  /** 会话目标（/goal）：非空时展示目标横幅 */
  goal?: string | null;
  /** 目标循环（/loop）运行状态：null=未开启 */
  loop: { count: number; max: number } | null;
  pendingApprovals: { id: string; action: string; reason: string; rememberable?: boolean; judge_opinion?: import("../types").JudgeOpinion | null; draft?: import("../types").ApprovalDraft | null }[];
  subAgentRecords: SubAgentProgress[];
  skillLoaded?: string[];
  onSend: (prompt: string) => void;
  onStop: () => void;
  onApprove: (approvalId: string, approved: boolean, remember?: boolean, edits?: Record<string, string>) => void;
  currentAgent: string;
  /** 任务结束时 TODO 仍有未完成项（展示「继续」按钮） */
  unfinished?: boolean;
  /** 点击「继续」按钮：续发推进指令 */
  onContinue?: () => void;
  /** 隔离工作树：会话已开启（任务在独立 worktree 执行） */
  worktreeEnabled?: boolean;
  /** 隔离工作树变更状态（非空 → 展示评审卡） */
  worktreeStatus?: WorktreeStatus | null;
  /** 合并冲突文件列表（合并中状态下展示） */
  worktreeConflicts?: string[];
  /** AI 合并进度（worktree:merge 事件） */
  worktreeMerge?: { phase: string; conflicts: string[]; files: number; commits: number; message: string } | null;
  onWorktreeDiff?: () => void;
  /** 直接 git merge（--no-ff） */
  onWorktreeMerge?: () => void;
  /** 交给 AI 合并（含冲突解决） */
  onWorktreeAiMerge?: () => void;
  /** 放弃进行中的合并（git merge --abort） */
  onWorktreeAbortMerge?: () => void;
  onWorktreeDiscard?: () => void;
  /** 展示折叠阈值（轮数）——可在设置中配置 */
  foldTurns?: number;
  /** 展示折叠阈值（消息条数）：高工具密度会话里 1 轮可含几十张工具卡片，
   *  只按轮数阈值会形同虚设，故补充消息数维度（v1.6.0） */
  foldMessages?: number;
  /** 输出量档位（精简 / 标准）：只影响渲染，不改变已落盘数据 */
  mode?: OutputMode;
  /** 贴底状态变化（true=停在底部）：供 Composer 做状态驱动的快捷键提示 */
  onStickChange?: (stick: boolean) => void;
  /** 空状态里的「从模板做 PPT」入口（未传则不显示） */
  onOpenTemplate?: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const prevUserSeqRef = useRef(0);
  const turnsCacheRef = useRef<TurnsCache | null>(null);

  // 增量构建：纯追加只构建新 turn、历史对象引用复用（memo 生效）；
  // 无新增时返回同一引用（StrictMode 双调用安全）；
  // 前缀指纹校验失败（编辑/删除）自动全量重建
  const turns = useMemo(() => {
    const built = buildTurnsCached(turnsCacheRef.current, messages);
    turnsCacheRef.current = built.cache;
    return built.turns;
  }, [messages]);

  // 流式内容并入末尾轮次：与历史轮次同一渲染通道，滚动逻辑统一处理。
  // msgCount 按「1 条 assistant + 每个工具项各 1 条」估：折叠判定按消息数
  // 滑窗，若把这一轮当成 1 条，工具密集的流式轮会被显著低估（展开历史时
  // 保留区算多了，等落盘后才突然开始折叠）。
  const displayTurns = useMemo<RenderTurn[]>(() => {
    if (!streaming) return turns;
    return [...turns, {
      key: `streaming-${streaming.turn ?? 0}`,
      items: streaming.items,
      streamTurn: streaming.turn,
      msgCount: 1 + streaming.items.length,
    }];
  }, [turns, streaming]);

  // ------------------------------------------------------------ 超长会话折叠
  // 滑窗语义：阈值内全部渲染；溢出多少就折叠最早的多少（不是「一律只留最近
  // 300 轮」——那会让 501 条时突然砍掉 201 条）。数据不删，仅 UI 折叠。
  //
  // 两个维度独立算、取更激进的那个：
  //   - 轮数：totalTurns - foldTurns（照顾「很多短轮次」）
  //   - 消息数：从尾部累计 msgCount（照顾「一条指令 + 几百次工具调用」，
  //     这种会话 1413 条消息只折算出 34 轮，只看轮数永远不会触发）
  // 折叠量夹在 [0, totalTurns-1]：至少留一轮，绝不把内容全折叠掉。
  const [foldExpanded, setFoldExpanded] = useState(0);
  // 审批卡分页索引：多个审批同时挂起时，用单个弹层 + 序号标签切换。
  // 此前每张待审批各自渲染一个全屏遮罩，多个遮罩互相覆盖——只有最后一张
  // 可见/可点，点掉一张后下一张在原位几乎原样弹出，用户以为「点了没反应 /
  // 卡在问权限前」，长任务里成批的外部路径读取尤其容易触发。
  const [activeApprovalIdx, setActiveApprovalIdx] = useState(0);
  useEffect(() => {
    setFoldExpanded(0);
    setActiveApprovalIdx(0);
  }, [sessionId]); // 切换会话重置展开与审批分页状态
  // 展开 = 把滑窗往前推 foldExpanded 轮（每次点击 +EXPAND_STEP）。
  // 不算进阈值里，是因为阈值是用户设的语义（「超 500 条才折叠」），
  // 展开只是临时多看几轮，不该改动这个判定。
  const foldFrom = Math.max(0, computeFoldFrom(displayTurns, foldTurns, foldMessages) - foldExpanded);
  const renderTurns = foldFrom > 0 ? displayTurns.slice(foldFrom) : displayTurns;
  // 折叠量以「消息数」还是「轮数」计——占位条文案要说清折叠的是哪一种，
  // 否则高工具密度会话（3 轮折了 400 条）会显示「折叠 3 轮」让人以为没生效。
  const foldedMsgCount = foldFrom > 0
    ? displayTurns.slice(0, foldFrom).reduce((n, t) => n + (t.msgCount ?? 1), 0)
    : 0;

  // 贴底状态只由真实用户滚动事件改变。此前用 Virtuoso 的
  // atBottomStateChange 时，流式内容快速长高会让"距底部距离"瞬间
  // 超过阈值而被误判为用户上翻 → stickRef 永久 false → 跟随断开。
  // 这是"随着对话变多就不跟随"的直接根因之一。
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stick = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
    if (stick !== stickRef.current) onStickChange?.(stick);
    stickRef.current = stick;
  }, [onStickChange]);

  // 用户新发消息（含运行中排队的补充指令）时强制回到底部：
  // 上翻浏览历史时发送新内容，也应立即跟随到最新
  const lastMsg = messages[messages.length - 1];
  const userSeq = lastMsg?.role === "user" ? messages.length : 0;
  if (userSeq > prevUserSeqRef.current) stickRef.current = true;
  prevUserSeqRef.current = userSeq;

  // 内容变化后同步贴底。useLayoutEffect 在 DOM 更新后、浏览器绘制前
  // 同步执行：读取 scrollHeight 触发同步 layout，随后设置 scrollTop，
  // 一次绘制内完成——没有虚拟列表"异步测量 vs 滚动"的竞态，
  // 流式气泡持续增高也能逐帧稳定跟随（这是弃用 Virtuoso 的原因）。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, streaming, displayTurns]);

  // 对话跳转（对齐 opencode v2 的 session.first / session.last）：
  //   Ctrl+G / Ctrl+Home      跳到最开头
  //   Ctrl+Alt+G / Ctrl+End   跳到最末尾
  // 焦点在输入框内时不劫持——那里 Ctrl+Home / Ctrl+End 是「光标移到文首/文末」。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const plainCtrl = e.ctrlKey && !e.altKey && !e.metaKey;
      const toFirst = plainCtrl && (e.code === "KeyG" || e.key === "Home");
      const toLast = (e.ctrlKey && e.altKey && !e.metaKey && e.code === "KeyG")
        || (plainCtrl && e.key === "End");
      if (!toFirst && !toLast) return;
      const el = scrollRef.current;
      if (!el) return;
      e.preventDefault();
      if (toLast) {
        stickRef.current = true; // 回到末尾即恢复贴底，后续流式继续跟随
        onStickChange?.(true);
        el.scrollTop = el.scrollHeight;
      } else {
        stickRef.current = false; // 上翻后不自动贴底
        onStickChange?.(false);
        el.scrollTop = 0;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onStickChange]);

  // 当前展示的待审批：分页索引越界时收敛到最后一项（当前项被批准/拒绝后，
  // 列表缩短仍能稳定落到下一张卡）。
  const approvalIdx = pendingApprovals.length > 0
    ? Math.min(activeApprovalIdx, pendingApprovals.length - 1)
    : 0;
  const activeApproval = pendingApprovals[approvalIdx];

  // 必须 useCallback 保持引用稳定：TurnItem 是 memo 组件，此前这里传的是
  // 内联箭头函数（每次渲染都是新引用）→ memo 判等永远失败 → 每个流式 delta
  // 都把全部历史轮次重新渲染一遍。长会话下这是流式卡顿的主因
  // （实测 262KB 对话单次全量渲染 117ms，80ms 节流下约 146% 单核）。
  const handleEmailDraftConfirm = useCallback(
    (edits: { id: string; to: string; cc?: string; bcc?: string; subject: string; body: string; html: string }) => onSend(
      `[邮件草稿 ${edits.id} 已确认] 请按以下最终内容正式发送（去掉 dry_run，会弹审批卡）：\n` +
      `收件人：${edits.to}\n` +
      (edits.cc ? `抄送：${edits.cc}\n` : "") +
      (edits.bcc ? `密送：${edits.bcc}\n` : "") +
      `主题：${edits.subject}\n` +
      `纯文本正文：\n${edits.body}\n` +
      `HTML 正文：\n${edits.html}`
    ),
    [onSend],
  );

  return (
    <div className="chat-view">
      {turns.length === 0 && !streaming ? (
        <div className="chat-scroll">
          <EmptyState currentAgent={currentAgent} onSend={onSend} onOpenTemplate={onOpenTemplate} />
        </div>
      ) : (
        <div className="chat-scroll" ref={scrollRef} onScroll={handleScroll}>
          <div className="session-badge">{sessionTitle}</div>
          {goal && (
            <div className="goal-banner" title={goal}>
              <span className="goal-icon">🎯</span>
              <span className="goal-text">{goal}</span>
              {loop && (
                <span className="goal-loop">
                  🔁 自动推进 第 {Math.max(1, loop.count)}/{loop.max} 轮
                </span>
              )}
            </div>
          )}
          {worktreeEnabled && (
            <div className="worktree-banner" title={worktreeStatus?.path}>
              <span className="worktree-icon">🛡️</span>
              <span className="worktree-text">
                隔离工作树{worktreeStatus?.branch ? ` · ${worktreeStatus.branch}` : ""}
                <small>改动不会影响主工作区，结束后可审查合并或丢弃</small>
              </span>
            </div>
          )}
          {foldFrom > 0 && (
            <button
              className="folded-divider"
              onClick={() => setFoldExpanded((e) => e + EXPAND_STEP)}
              title="展开更早的对话（每次 300 轮）"
            >
              ▲ 查看更早的 {foldedMsgCount} 条消息（{foldFrom} 轮）
            </button>
          )}
          {renderTurns.map((t, i) => (
            <TurnItem
              key={t.key}
              turn={t}
              sessionId={sessionId}
              mode={mode}
              onEmailDraftConfirm={handleEmailDraftConfirm}
              // 末尾几轮强制真实渲染：贴底是 scrollTop = scrollHeight，
              // 而屏外轮次的高度来自 contain-intrinsic-size 的估算值——
              // 底部区域若也在估算，滚到底后会因真实高度不同而继续长高，
              // 表现为「贴底了又往上飘一截」。末尾轮次永远在视口附近，
              // 本来就要布局，标记为 live 不损失 content-visibility 的收益。
              live={i >= renderTurns.length - TAIL_LIVE_TURNS}
            />
          ))}
          {skillLoaded && skillLoaded.length > 0 && (
            <div className="skill-loaded-hint">📦 已注入技能：{skillLoaded.join("、")}</div>
          )}
          {subAgentRecords.length > 0 && (
            <div className="subagent-records">
              {subAgentRecords.map((r, i) => (
                <div className="subagent-record" key={`${r.subagentId}-${i}`}>
                  <span className="subagent-record-role">◈ {r.role}</span>
                  <span className={r.status === "error" ? "rec-error" : "rec-done"}>
                    {r.status === "error" ? "✗ 异常" : "✓ 完成"}
                  </span>
                  {r.tokens != null && <span className="rec-tokens">{r.tokens} tokens</span>}
                  <span className="subagent-record-task" title={r.task}>{r.task}</span>
                </div>
              ))}
            </div>
          )}
          {/* 自动继续（/continue）关闭时：任务结束且 TODO 有未完成项 → 手动续推按钮 */}
          {unfinished && !running && onContinue && (
            <div className="continue-row">
              <button className="btn-continue" onClick={onContinue}
                title="模型提前收尾但 TODO 仍有未完成项；点击继续推进（或 /continue on 开启自动续推）">
                ⏭ 继续执行未完成的任务
              </button>
            </div>
          )}
          {/* AI 合并进度条：started → conflicts → merged / failed */}
          {worktreeMerge && (
            <div className={`worktree-merge-strip phase-${worktreeMerge.phase}`}>
              <span className="wtm-icon">
                {worktreeMerge.phase === "merged" ? "✅"
                  : worktreeMerge.phase === "failed" ? "✗"
                  : worktreeMerge.phase === "conflicts" ? "⚠" : "🛡️"}
              </span>
              <span className="wtm-text">
                {worktreeMerge.phase === "started" && "正在合并隔离工作树（Agent 执行 git merge）…"}
                {worktreeMerge.phase === "conflicts" && (
                  <>发现 {worktreeMerge.conflicts.length} 个冲突，AI 正在逐个解决
                    {worktreeMerge.conflicts.length > 0 && (
                      <small>{worktreeMerge.conflicts.slice(0, 6).join("、")}{worktreeMerge.conflicts.length > 6 ? " …" : ""}</small>
                    )}</>
                )}
                {worktreeMerge.phase === "merged" && (
                  <>已合并到主分支（{worktreeMerge.files} 个文件{worktreeMerge.commits ? ` / ${worktreeMerge.commits} 个提交` : ""}），工作树已清理</>
                )}
                {worktreeMerge.phase === "failed" && (
                  <>合并未完成：{worktreeMerge.message || "请检查 git 状态"}
                    <small>可继续对话让 AI 解决，或点「放弃合并」</small></>
                )}
              </span>
              {(worktreeMerge.phase === "started" || worktreeMerge.phase === "conflicts") && (
                <span className="wtm-spinner" />
              )}
            </div>
          )}
          {/* 隔离工作树评审卡：任务结束有待处理变更 → AI 合并 / 直接合并 / 丢弃 */}
          {worktreeStatus?.exists && !running && (() => {
            const changed = (worktreeStatus.files?.length ?? 0) > 0
              || (worktreeConflicts?.length ?? 0) > 0;
            return (
              <div className="worktree-review">
                <div className="worktree-review-head">
                  <span className="worktree-review-title">🛡️ 隔离工作树</span>
                  <span className="worktree-review-stat">
                    {worktreeStatus.branch ? `${worktreeStatus.branch} · ` : ""}
                    {changed
                      ? <>{worktreeStatus.files?.length ?? 0} 个文件
                        {typeof worktreeStatus.adds === "number" && (
                          <> · <span className="diff-add">+{worktreeStatus.adds}</span> <span className="diff-del">−{worktreeStatus.dels ?? 0}</span></>
                        )}
                        {worktreeStatus.commits ? ` · ${worktreeStatus.commits} 个提交` : ""}</>
                      : "尚无改动"}
                    {worktreeStatus.main_branch ? ` · 合并到 ${worktreeStatus.main_branch}` : ""}
                  </span>
                </div>
                {worktreeStatus.behind && (
                  <div className="worktree-behind" title="其他会话的合并让主分支前进了，本工作树基于旧的提交">
                    ⚠ 主分支已前进（其他会话合并过）：合并时可能需要解决冲突——推荐用「🤖 让 AI 合并」。
                  </div>
                )}
                {!changed && (
                  <div className="worktree-review-idle">
                    工作树已就绪；本会话任务都在这里执行，产物会出现在此卡，可审查后合并或丢弃。
                  </div>
                )}
                {changed && worktreeStatus.files && worktreeStatus.files.length > 0 && (
                  <div className="worktree-review-files">
                    {worktreeStatus.files.slice(0, 12).map((f) => (
                      <span key={f.path} className="worktree-file" title={f.path}>
                        <b className="worktree-file-status">{f.status}</b>{f.path}
                      </span>
                    ))}
                    {worktreeStatus.files.length > 12 && (
                      <span className="worktree-file-more">…还有 {worktreeStatus.files.length - 12} 个</span>
                    )}
                  </div>
                )}
                {worktreeConflicts && worktreeConflicts.length > 0 && (
                  <div className="worktree-conflicts">
                    <div className="worktree-conflicts-head">⚠ 合并冲突（{worktreeConflicts.length} 个文件）</div>
                    <div className="worktree-review-files">
                      {worktreeConflicts.map((p) => (
                        <span key={p} className="worktree-file" title={p}>
                          <b className="worktree-file-status">U</b>{p}
                        </span>
                      ))}
                    </div>
                    <div className="worktree-conflicts-hint">
                      让 AI 继续解决冲突（推荐），或放弃本次合并回到合并前状态。
                    </div>
                  </div>
                )}
                {changed && (
                  <div className="worktree-review-actions">
                    <button className="btn-test" onClick={onWorktreeDiff}>查看 diff</button>
                    <button className="btn-discard" onClick={onWorktreeDiscard} title="删除工作树与分支，主工作区不受影响">
                      ✗ 丢弃
                    </button>
                    {worktreeConflicts && worktreeConflicts.length > 0 ? (
                      <button className="btn-abort-merge" onClick={onWorktreeAbortMerge}
                        title="git merge --abort：主工作区回到合并前状态">
                        放弃合并
                      </button>
                    ) : (
                      <button className="btn-merge-manual" onClick={onWorktreeMerge}
                        title="直接执行 git merge --no-ff（冲突时再交给 AI 或放弃）">
                        直接合并
                      </button>
                    )}
                    <button className="btn-merge" onClick={onWorktreeAiMerge}
                      title="交给 AI：执行 git merge，遇到冲突逐个解决并完成合并提交">
                      🤖 让 AI 合并
                    </button>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {activeApproval && (
        <div className="approval-overlay" key="approval-overlay">
          <div className="approval-card">
            <div className="approval-icon">🛡️</div>
            <h3>
              需要你的确认
              {pendingApprovals.length > 1
                ? `（第 ${approvalIdx + 1}/${pendingApprovals.length} 个待审批）`
                : ""}
            </h3>
            {pendingApprovals.length > 1 && (
              <div className="approval-tabs">
                {pendingApprovals.map((p, i) => (
                  <button
                    key={p.id}
                    className={`approval-tab ${i === approvalIdx ? "active" : ""}`}
                    onClick={() => setActiveApprovalIdx(i)}
                    title={p.action}
                  >
                    {i + 1}
                  </button>
                ))}
              </div>
            )}
            {/* 中段统一滚动区（审批卡高度问题修复）：命令 / 原因 / 判定意见都放进
                .approval-body —— 长内容只出现一个滚动条，且底部按钮永不被挤出卡片。
                此前 action/reason 可缩（min-height:0）而 opinion 不可缩，收缩全压在
                action/reason 上：实测 reason 被压成 0px 完全不可见，小窗口下按钮还被
                挤出卡片被 overflow:hidden 裁掉（点不到「允许/拒绝」）。 */}
            <div className="approval-body">
              {activeApproval.draft ? (
                <EmailDraftCard
                  key={activeApproval.id}
                  draft={activeApproval.draft}
                  onApprove={onApprove}
                  approvalId={activeApproval.id}
                />
              ) : (
                <>
                  <p className="approval-action">{activeApproval.action}</p>
                  <p className="approval-reason">{activeApproval.reason}</p>
                </>
              )}

              {/* 判定意见（中立概念：核心只按字段渲染，插件名由 opinion.source 提供） */}
              {activeApproval.judge_opinion && (() => {
                const op = activeApproval.judge_opinion!;
                /** 选项语义 → 颜色（不依赖具体插件：按关键词归类，未知走中性色） */
                const toneOf = (key: string) =>
                  /拦截|否|高|危险/.test(key) ? "var(--red)"
                    : /放行|是|低|安全/.test(key) ? "var(--green)"
                      : /确认|中|也许/.test(key) ? "var(--yellow)" : "var(--text-2)";
                const entries = Object.entries(op.probabilities ?? {}).sort((a, b) => b[1] - a[1]);
                return (
                  <div className={`approval-opinion op-${op.choice}`}>
                    {/* 头：来源 + 等级徽章 + 置信度 */}
                    <div className="op-head">
                      <span className="op-title">{op.source ? `${op.source} 判定意见` : "判定意见"}</span>
                      <span className="op-level">{op.level}</span>
                      <span className="op-conf">
                        {Math.round((op.confidence ?? 0) * 100)}
                        <small>%</small>
                      </span>
                    </div>

                    {/* 置信度条（填色）+ 采信阈值刻度（白虚线，越过才算已采信） */}
                    <div className="op-bar">
                      <div className="op-bar-fill" style={{ width: `${Math.min(100, (op.confidence ?? 0) * 100)}%` }} />
                      {typeof op.threshold === "number" && (
                        <i className="op-bar-th" style={{ left: `${Math.min(100, op.threshold * 100)}%` }}
                          title={`采信阈值 ${op.threshold.toFixed(2)}`} />
                      )}
                    </div>
                    {typeof op.threshold === "number" && (
                      <div className="op-bar-scale">
                        <span>0</span>
                        <span className="op-bar-scale-th" style={{ left: `${Math.min(100, op.threshold * 100)}%` }}>
                          阈值 {op.threshold.toFixed(2)}
                        </span>
                        <span>1</span>
                      </div>
                    )}

                    {/* 理由（主要信息，正常文字色） */}
                    {op.why && <p className="op-why">{op.why}</p>}

                    {/* 行动概率：彩色堆叠条 + 图例（比一排小标签更直观） */}
                    {entries.length > 0 && (
                      <>
                        <div className="op-stack">
                          {entries.map(([k, v]) => (
                            <div key={k} className="op-stack-seg"
                              style={{ width: `${Math.max(0, v * 100)}%`, background: toneOf(k) }}
                              title={`${k} ${Math.round(v * 100)}%`} />
                          ))}
                        </div>
                        <div className="op-lg">
                          {entries.map(([k, v]) => (
                            <span className="op-lg-item" key={k}>
                              <i className="op-dot" style={{ background: toneOf(k) }} />
                              {k}
                              <b>{Math.round(v * 100)}%</b>
                            </span>
                          ))}
                        </div>
                      </>
                    )}

                    <div className="op-foot">
                      {op.model || ""}
                      {typeof op.threshold === "number" && ` · 阈值 ${op.threshold.toFixed(2)}`}
                      {" · 只给建议，最终由你决定"}
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="approval-buttons">
              <button className="btn-deny" onClick={() => onApprove(activeApproval.id, false)}>
                拒绝
              </button>
              <button className="btn-approve" onClick={() => onApprove(activeApproval.id, true)}>
                允许执行
              </button>
              {activeApproval.rememberable && (
                <button className="btn-approve btn-remember" title="本会话内同类操作自动允许（Claude Code 风格 Always allow）"
                  onClick={() => onApprove(activeApproval.id, true, true)}>
                  ⚡ 记住并允许同类
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      </div>
  );
}

// ---------------------------------------------------------------- 非阻塞提问条

export function QuestionBar({
  pendingQuestions,
  onAnswerQuestion,
}: {
  pendingQuestions: { id: string; question: string; options: string[]; multiSelect?: boolean }[];
  onAnswerQuestion: (questionId: string, answer: string) => void;
}) {
  const [activeQuestionIdx, setActiveQuestionIdx] = useState(0);
  const [customAnswer, setCustomAnswer] = useState("");
  const [picked, setPicked] = useState<string[]>([]);

  if (pendingQuestions.length === 0) return null;

  const active = pendingQuestions[activeQuestionIdx] ?? pendingQuestions[0];
  const multi = !!active.multiSelect && active.options.length > 0;

  /** 这次「提交」该送出什么：多选时勾选项优先，其次是手写内容；
   *  单选时就是手写内容。空串 = 还不能提交（按钮禁用）。 */
  const submitValue = (): string => {
    if (multi && picked.length > 0) {
      const typed = customAnswer.trim();
      // 勾选项 + 手写补充一起送，避免用户写了却被勾选项覆盖掉
      return typed ? `${picked.join("；")}；${typed}` : picked.join("；");
    }
    return customAnswer.trim();
  };

  return (
    <div className="question-bar">
      <div className="question-bar-header">
        <span className="question-bar-icon">❓</span>
        <span>Agent 需要你的回答</span>
      </div>
      {pendingQuestions.length > 1 && (
        <div className="question-tabs">
          {pendingQuestions.map((q, i) => (
            <button
              key={q.id}
              className={`question-tab ${i === activeQuestionIdx ? "active" : ""}`}
              onClick={() => { setActiveQuestionIdx(i); setCustomAnswer(""); setPicked([]); }}
            >
              问题 {i + 1}
            </button>
          ))}
        </div>
      )}
      <div className="question-card">
        <p className="question-text">{active.question}</p>
        {active.options.length > 0 && !multi && (
          <div className="question-options">
            {active.options.map((opt, i) => (
              <button
                key={i}
                className="btn-option"
                onClick={() => onAnswerQuestion(active.id, opt)}
              >
                {opt}
              </button>
            ))}
          </div>
        )}
        {multi && (
          <div className="question-options question-options-multi">
            {active.options.map((opt, i) => {
              const on = picked.includes(opt);
              return (
                <button
                  key={i}
                  className={`btn-option btn-option-check ${on ? "picked" : ""}`}
                  aria-pressed={on}
                  onClick={() =>
                    setPicked(on ? picked.filter((x) => x !== opt) : [...picked, opt])
                  }
                >
                  <span className="option-check">{on ? "☑" : "☐"}</span>
                  {opt}
                </button>
              );
            })}
          </div>
        )}
        {/* 统一提交行：单选（输入框 + 提交）与多选（勾选 + 提交）外观一致。
            此前多选的「提交所选」是塞在选项卡容器里的 .btn-approve（绿色审批
            按钮），和单选的「提交回答」并列成两个长相/位置都不同的按钮，
            用户每次都要判断「该点哪个」。现在都是同一行、同一颗按钮。
            多选也保留自定义输入：勾选项之外的答案常常需要手写（「C 和 D」），
            只是勾了就用勾的、没勾就用输入的。 */}
        {multi && (
          <div className="question-picked-row">
            {picked.length > 0 ? (
              <span className="question-picked-hint">
                已选 {picked.length} 项：{picked.join("、")}
              </span>
            ) : (
              <span className="question-picked-hint">勾选上方选项，或直接输入自定义回答</span>
            )}
          </div>
        )}
        <div className="question-submit-row">
          <input
            className="form-input question-custom-input"
            placeholder={multi
              ? (picked.length > 0 ? "勾选已足够可留空；补充其他答案…" : "输入自定义回答…")
              : (active.options.length > 0 ? "都不合适？输入自定义回答…" : "输入回答…")}
            value={customAnswer}
            onChange={(e) => setCustomAnswer(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              const text = submitValue();
              if (!text) return;
              onAnswerQuestion(active.id, text);
              setCustomAnswer("");
              setPicked([]);
            }}
          />
          <button
            className="btn-question-submit"
            disabled={!submitValue()}
            onClick={() => {
              const text = submitValue();
              if (!text) return;
              onAnswerQuestion(active.id, text);
              setCustomAnswer("");
              setPicked([]);
            }}
          >
            提交
          </button>
        </div>
      </div>
    </div>
  );
}

// 导出供 App 使用