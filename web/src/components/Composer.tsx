// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { AgentInfo, CollabMode, CommandInfo, LLMConfig, LLMProviderMeta, SessionModel, SkillInfo } from "../types";
import { AGENT_META } from "../lib/agentMeta";
import type { OutputMode } from "../lib/outputMode";

/** 输出量档位（与 lib/outputMode 的 OutputMode 同源，这里只提供下拉文案） */
const OUTPUT_MODE_OPTIONS: { value: OutputMode; label: string; title: string }[] = [
  { value: "concise", label: "精简", title: "工具活动只占一行「现在在做什么」，点开才看明细（默认）" },
  { value: "standard", label: "标准", title: "工具 chips 行 + 命令/diff/富结果独立卡片" },
];

/** 推理强度档位（会话级覆盖；"" = 跟随供应商默认）。
 *  App 的 Ctrl+T 循环切换复用此顺序，避免两处定义漂移。 */
export const REASONING_EFFORT_OPTIONS = [
  { value: "off", label: "关闭", desc: "常规回答（本会话）" },
  { value: "low", label: "低", desc: "轻量推理" },
  { value: "medium", label: "中", desc: "平衡速度与深度" },
  { value: "high", label: "高", desc: "深度推理" },
  { value: "max", label: "最大", desc: "极限推理（Token 消耗大）" },
] as const;

/**
 * 长文本粘贴折叠阈值：行数 ≥ PASTE_FOLD_LINES 或字符数 ≥ PASTE_FOLD_CHARS
 * 即折叠为「粘贴块」（短文本照常内联，不打扰输入体验）。
 */
const PASTE_FOLD_LINES = 8;
const PASTE_FOLD_CHARS = 800;

/** 粘贴块：折叠保存的长文本（如 CI 报错），发送时原样内联给 Agent。 */
interface PasteBlock {
  id: number;
  text: string;
  lines: number;
}

/** 协作模式图标：插件自带 logo（icon.svg 等），加载失败回退默认图。 */
function ModeIcon({ mode, size = 16 }: { mode: CollabMode; size?: number }) {
  const [failed, setFailed] = useState(false);
  if (mode.icon_url && !failed) {
    return (
      <img
        className="collab-mode-icon" src={mode.icon_url}
        width={size} height={size} alt=""
        onError={() => setFailed(true)}
      />
    );
  }
  return <span className="collab-mode-fallback" style={{ fontSize: size - 3 }}>🧩</span>;
}

/** 文件大小人类可读（与 Sidebar 的 fmtSize 口径一致）。 */
function fmtSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function Composer({
  disabled = false,
  running,
  agents,
  currentAgent,
  onSelectAgent,
  onSend,
  onStop,
  llmConfig,
  providerMeta,
  sessionModel,
  collabModes = [],
  sessionCollabMode = null,
  onSessionCollabMode,
  onCollabModesRefresh,
  onSessionModelChange,
  reasoningEffort = "",
  onReasoningEffortChange,
  outputMode = "standard",
  onOutputModeChange,
  tabCount = 0,
  scrolledUp = false,
  stopArmed = false,
  autoFocus = true,
  draftKey,
  draft,
  onDraftChange,
}: {
  disabled?: boolean;
  running: boolean;
  agents: AgentInfo[];
  currentAgent: string;
  onSelectAgent: (id: string) => void;
  onSend: (prompt: string) => void;
  onStop: () => void;
  llmConfig: LLMConfig | null;
  providerMeta?: LLMProviderMeta[];
  sessionModel: SessionModel | null;
  /** 已安装协作模式（/api/collab/modes）：选择器展示 + 会话级启用 */
  collabModes?: CollabMode[];
  /** 当前会话选定的协作模式（null=自动，跟随全局设置） */
  sessionCollabMode?: string | null;
  onSessionCollabMode?: (mode: string | null) => void;
  /** 打开选择器时请求刷新模式列表（安装新插件后即时可见） */
  onCollabModesRefresh?: () => void;
  onSessionModelChange: (model: SessionModel | null) => void;
  reasoningEffort?: string;
  onReasoningEffortChange?: (v: string) => void;
  /** 输出量档位：精简只在一行显示「现在在做什么」，标准保留工具卡片 */
  outputMode?: OutputMode;
  onOutputModeChange?: (m: OutputMode) => void;
  /** 打开的标签页数量：>1 时才在提示行展示标签页快捷键 */
  tabCount?: number;
  /** 对话区是否被上翻（非贴底）：为真时优先提示「回到最新」 */
  scrolledUp?: boolean;
  /** 已按过一次 Esc、等待第二次确认（App 的 Esc 停止任务待确认态） */
  stopArmed?: boolean;
  /** 挂载即聚焦输入框；移动端传 false（进聊天页不该自动弹软键盘） */
  autoFocus?: boolean;
  /** 当前聊天页签的 id：草稿（输入文字/粘贴块）按它隔离暂存，切换页签互不串台 */
  draftKey?: string;
  /** 该页签的草稿（App 托管：切页签 / 切到文件页签再到回来都不丢） */
  draft?: { text: string; pasteBlocks: PasteBlock[] };
  /** 草稿变化时上报（App 存下来；同时用于「空白页签可被历史会话接管」的判定） */
  onDraftChange?: (key: string, draft: { text: string; pasteBlocks: PasteBlock[] }) => void;
}) {
  const [text, setText] = useState(draft?.text ?? "");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [selIdx, setSelIdx] = useState(0);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  // 上传反馈提示（"上传中… / N 个文件已上传"）：操作反馈类，几秒后自动消失
  const [uploadToast, setUploadToast] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  // # 素材引用：候选＝工作区 素材/（用户上传的分析素材），选择后插入 #<相对路径>
  const [materials, setMaterials] = useState<{ name: string; path: string; size: number }[]>([]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const toastTimer = useRef<number | null>(null);

  // ------------------------------------------------------------ 粘贴块（长文本折叠）
  // 剪贴板里的长文本（CI 报错、堆栈日志等）自动折叠成输入框上方的「粘贴块」：
  // 输入区只占一行胶囊，点击展开预览、可单独删除；发送时正文原样内联给 Agent
  // （不落盘、不引用文件）。
  const [pasteBlocks, setPasteBlocks] = useState<PasteBlock[]>(draft?.pasteBlocks ?? []);
  const [expandedPaste, setExpandedPaste] = useState<number | null>(null);
  const pasteSeq = useRef(0);

  // ------------------------------------------------------------ 草稿按页签托管
  // 输入框是单实例（所有对话页签与文件/PPT 页签共处一棵树）：草稿必须由 App
  // 按页签 id 托管，否则——
  //   1) 切页签时 text 跟着走：在 A 打的字出现在 B 的输入框里；
  //   2) 切到文件/PPT 页签时本组件卸载，草稿直接丢失，而 App 侧「该页签有内容」
  //      的标记留在 ref 里，于是它永远不再被历史会话接管（本轮 bug 1 的根因）。
  const prevKeyRef = useRef<string>(draftKey ?? "");
  // 上一次上报的草稿（仅用于去重，避免每次按键都 setState 到 App）
  const lastSentRef = useRef<string>("");

  useEffect(() => {
    if ((draftKey ?? "") === prevKeyRef.current) return;
    prevKeyRef.current = draftKey ?? "";
    // 换页签：载入新页签的草稿（App 是唯一事实源）；无草稿则清空，
    // 绝不把上一个页签的文字带过来
    setText(draft?.text ?? "");
    setPasteBlocks(draft?.pasteBlocks ?? []);
    setExpandedPaste(null);
    setShowHistory(false);
    setHistoryIdx(-1);
    lastSentRef.current = JSON.stringify([draft?.text ?? "", draft?.pasteBlocks ?? []]);
    // draft 故意不入依赖：只在「切换页签」这一瞬间取新页签的初始值，
    // 之后的草稿变化由本组件的编辑流驱动（否则 App 每次 setState 都会回灌覆盖输入）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey]);

  // 编辑即上报（文字与粘贴块任一变化都算）：App 据此判定「空白页签可被接管」
  useEffect(() => {
    const key = draftKey ?? "";
    if (!key || !onDraftChange) return;
    const sig = JSON.stringify([text, pasteBlocks]);
    if (sig === lastSentRef.current) return;
    lastSentRef.current = sig;
    onDraftChange(key, { text, pasteBlocks });
  }, [draftKey, onDraftChange, text, pasteBlocks]);

  // 输入框临时放大：发送前放到约 5 倍高（受视口约束），发送后还原。
  // 不做常驻自适应——底部空间宝贵，长期占半屏会挤掉消息历史。
  const [zoomed, setZoomed] = useState(false);
  // 放大态的实际高度，按内容量决定（避免 2 行内容撑满整屏）
  const [zoomedHeight, setZoomedHeight] = useState(0);

  /** 内容超过「小窗」容量时才有必要放大（否则按钮是噪音）。 */
  const needsZoom = text.split("\n").length > 7 || text.length > 400;

  /** 移除某个粘贴块（同时收起它的预览）。 */
  const removePasteBlock = (id: number) => {
    setPasteBlocks((list) => list.filter((b) => b.id !== id));
    setExpandedPaste((cur) => (cur === id ? null : cur));
  };

  const showToast = (msg: string) => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    setUploadToast(msg);
    toastTimer.current = window.setTimeout(() => setUploadToast(null), 2500);
  };

  // 组件卸载时清理提示定时器
  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);

  // 协作模式：自动=按任务特征路由；选中模式会话级生效（后端注入 system prompt）
  const [collabOpen, setCollabOpen] = useState(false);
  // 可选协作模式（内置 + 本地覆盖，排除 default/review 两个策略项，由设置页配置）
  const modeChoices = useMemo(
    () => collabModes.filter((m) => m.name !== "default" && m.name !== "review"),
    [collabModes]
  );
  // 点击外部关闭 popover
  const collabRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!collabOpen) return;
    const close = (e: MouseEvent) => {
      if (collabRef.current && !collabRef.current.contains(e.target as Node)) setCollabOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [collabOpen]);
  // Agent 图标与中文名（共享模块；fallback：profile.icon → 内置映射 → 🤖）
  const agentMeta = (id: string) => {
    const p = agents.find((x) => x.id === id);
    if (p?.icon?.trim()) return { icon: p.icon.trim(), label: p.description || id };
    return AGENT_META[id] ?? { icon: "🤖", label: id };
  };

  // ------------------------------------------------------------ 输入历史

  // 发送过的输入历史（localStorage 持久化，最近 100 条）：
  // 输入框为空时按 ↑/↓ 翻阅；/history 命令查看列表
  const HISTORY_KEY = "litework.inputHistory";
  const HISTORY_MAX = 100;

  const [showHistory, setShowHistory] = useState(false);
  const [historyIdx, setHistoryIdx] = useState(-1); // -1 = 不在翻阅态
  const historyRef = useRef<string[]>([]);

  const loadHistory = useCallback((): string[] => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
    } catch {
      return [];
    }
  }, []);

  const pushHistory = useCallback((input: string) => {
    const t = input.trim();
    if (!t) return;
    const list = loadHistory();
    // 与最近一条相同不重复记录
    if (list[0] === t) return;
    list.unshift(t);
    if (list.length > HISTORY_MAX) list.length = HISTORY_MAX;
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
    } catch { /* 存储满等情况忽略 */ }
    historyRef.current = list;
  }, [loadHistory]);

  // 挂载时预热缓存（/history 面板与翻阅共用）
  useEffect(() => {
    historyRef.current = loadHistory();
  }, [loadHistory]);

  /** 输入框为空时按 ↑：翻上一条；↓：往回翻；到底恢复空。 */
  const navigateHistory = (dir: "up" | "down"): boolean => {
    const list = historyRef.current;
    if (list.length === 0) return false;
    let idx = historyIdx;
    if (dir === "up") {
      idx = idx < 0 ? 0 : Math.min(idx + 1, list.length - 1);
    } else {
      if (idx < 0) return false; // 不在翻阅态，↓ 无操作
      idx = idx - 1;
      if (idx < 0) {
        // 翻到底（最新之前）→ 恢复空输入，退出翻阅态
        setHistoryIdx(-1);
        setText("");
        return true;
      }
    }
    setHistoryIdx(idx);
    setText(list[idx]);
    return true;
  };

  /** 退出历史翻阅态（用户手动编辑时）。 */
  const exitHistoryMode = () => {
    if (historyIdx >= 0) setHistoryIdx(-1);
  };

  /** /history 面板：点击回填输入框。 */
  const pickHistory = (item: string) => {
    setText(item);
    setShowHistory(false);
    setHistoryIdx(-1);
    inputRef.current?.focus();
  };

  // 上传文件（📎 按钮 / 粘贴图片 / 拖拽文件共用）：
  // 成功后把工作区相对路径以引用形式插入输入框，随消息发给 Agent
  const uploadFiles = async (files: File[]) => {
    if (disabled || files.length === 0) return;
    setUploading(true);
    showToast("上传中…");
    let ok = 0;
    try {
      for (const file of files) {
        const isImage = file.type.startsWith("image/");
        try {
          const resp = await api.uploadFile(file);
          setText((t) => (t ? `${t}\n` : "") + `${isImage ? "🖼" : "📎"} 已上传${isImage ? "图片" : "文件"}：${resp.path}（请读取并处理该${isImage ? "图片" : "文件"}）`);
          ok++;
        } catch (err) {
          // 失败不静默：行内错误写进输入框，用户可见可删
          setText((t) => (t ? `${t}\n` : "") + `⚠ 文件上传失败：${file.name}（${err instanceof Error ? err.message : String(err)}）`);
        }
      }
      showToast(ok > 0 ? `已上传 ${ok} 个文件` : "上传失败，详情见输入框");
      inputRef.current?.focus();
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  // 📎 按钮选文件
  const handleFilesPicked = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    void uploadFiles(Array.from(files));
  };

  // 粘贴处理：
  // 1) 剪贴板里有图片文件 → 上传（原行为）；
  // 2) 纯文本且属于「长文本」（行数/字符数超阈值）→ 折叠为粘贴块，避免淹没输入框；
  // 3) 其余（短文本）→ 不接管，走浏览器默认内联粘贴。
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    const images = Array.from(e.clipboardData?.items ?? [])
      .filter((it) => it.kind === "file" && it.type.startsWith("image/"))
      .map((it) => it.getAsFile())
      .filter((f): f is File => f !== null);
    if (images.length > 0) {
      e.preventDefault();
      void uploadFiles(images);
      return;
    }
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    if (!pasted) return;
    // 统一换行（CRLF → LF）并去掉尾部换行，保证行数统计与预览整洁
    const normalized = pasted.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    const lines = normalized.split("\n").length;
    if (lines < PASTE_FOLD_LINES && normalized.length < PASTE_FOLD_CHARS) {
      // 未达折叠阈值：不折叠，但如果内容明显超出小窗（3 行 / 160px），
      // 自动临时放大——否则用户只能在 7 行小窗里滚动找内容。
      if (normalized.split("\n").length > 7 || normalized.length > 400) {
        setZoomed(true);
      }
      return;
    }
    e.preventDefault();
    pasteSeq.current += 1;
    const id = pasteSeq.current;
    setPasteBlocks((list) => [...list, { id, text: normalized, lines }]);
    setExpandedPaste(null);
    inputRef.current?.focus();
  };

  /** 放大态按内容算高度，上限视口 70%。
   *  只在放大态测量并用 rAF 合并——读 scrollHeight 会强制同步 reflow，
   *  放在按键路径上就是卡顿源。
   */
  useEffect(() => {
    if (!zoomed) {
      setZoomedHeight(0);
      return;
    }
    let raf = 0;
    raf = window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      const prev = el.style.height;
      el.style.height = "auto";            // 先复位才能测到真实内容高度
      const content = el.scrollHeight;
      el.style.height = prev;
      const cap = Math.round(window.innerHeight * 0.7);
      setZoomedHeight(Math.min(content + 8, cap));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [zoomed, text]);

  /** 收起放大（发送后 / Esc / 点按钮）。 */
  const collapseZoom = useCallback(() => setZoomed(false), []);

  // 拖拽文件：dataTransfer 里有文件才接管（阻止默认跳转），拖文本不受影响
  const handleDragOver = (e: React.DragEvent<HTMLTextAreaElement>) => {
    if (disabled) return;
    if (Array.from(e.dataTransfer.types).includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragOver(true);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    setDragOver(false);
    if (disabled) return;
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    void uploadFiles(files);
  };

  // 推理强度中文标签
  const reasoningLabel = (v: string) => {
    switch (v) {
      case "low": return "低";
      case "medium": return "中";
      case "high": return "高";
      case "max": return "最大";
      default: return "关";
    }
  };

  // ------------------------------------------------------------ 生效值计算
  // 模型下拉显示「当前对话实际生效的模型/effort」：
  // 会话级 override 优先，否则回退到全局 provider 配置（与后端 create_loop 语义一致）
  const allProviders = providerMeta && providerMeta.length > 0
    ? providerMeta
    : (llmConfig ? Object.entries(llmConfig.providers).map(([id, provider]) => ({
        id, name: provider.name || id, models: provider.models, has_key: provider.has_key,
        kind: "openai" as const, default_base_url: "", model: provider.model,
      })) : []);
  const effProviderId = sessionModel?.provider ?? llmConfig?.active ?? "";
  const effProviderMeta = allProviders.find((p) => p.id === effProviderId);
  const effProviderName = effProviderMeta?.name || effProviderId;
  const effProviderCfg = llmConfig?.providers?.[effProviderId];
  const globalModel = effProviderCfg?.model ?? "";
  // provider 级默认 effort（设置弹窗配的，config.json providers[pid].reasoning_effort）
  const providerEffort = effProviderCfg?.reasoning_effort ?? "";
  // 会话级 override：""=跟随 provider 默认，"off"=显式关闭，档位=具体值
  const hasEffortOverride = reasoningEffort !== undefined && reasoningEffort !== "";
  const displayEffort = hasEffortOverride ? reasoningEffort : (providerEffort || "off");
  // 生效模型：override 或全局 provider 默认
  const effModel = sessionModel?.model ?? globalModel;
  const effSelectValue = `${effProviderId}\n${effModel}`;
  // 全局（active provider）配置的默认模型：注意 globalModel 是「生效 provider」的默认模型
  // （会话 override 换了供应商时二者不同），全局默认项必须用 active provider 的模型，否则
  // 「选中带（默认）标记的项 → 清除会话 override」的比较会失配。
  const activeProviderModel = llmConfig?.active
    ? (llmConfig.providers[llmConfig.active]?.model ?? "")
    : "";
  const globalSelectValue = `${llmConfig?.active ?? ""}\n${activeProviderModel}`;
  const isDefaultModel = !sessionModel;
  // 会话 override 的 (provider, model) 是否已被下方「已配置 Key 的供应商模型列表」覆盖：
  // 已覆盖 → 不需要兜底项（否则与正常 option value 重复且排在前面，浏览器会选中兜底项，
  //          显示内部 ID 如 custom_xxx 而不是供应商显示名）；
  // 未覆盖（供应商被删 / Key 被清除 / 模型列表变更）→ 补一项避免 <select> 空白。
  const hasProviderOption = (pid: string, mid: string) =>
    allProviders.some((p) => p.id === pid && p.has_key && (p.models ?? []).includes(mid));
  const showFallbackOption = !isDefaultModel && !!sessionModel &&
    !(sessionModel.provider === llmConfig?.active && sessionModel.model === activeProviderModel) &&
    !hasProviderOption(sessionModel.provider, sessionModel.model);
  // 兜底项文案优先使用供应商显示名（自定义供应商配置的 name），查不到才退化为内部 ID
  const fallbackProviderName =
    allProviders.find((p) => p.id === sessionModel?.provider)?.name || sessionModel?.provider || "";
  // 全局默认模型是否已被下方「供应商模型列表」覆盖（active provider 有 Key 且模型在列表中）。
  // 是 → 不再单独渲染「全局默认」option，否则同一模型会重复出现两次
  //      （一次是裸名字的全局默认项，一次是带「（默认）」标记的供应商项）。
  const globalCovered = hasProviderOption(llmConfig?.active ?? "", activeProviderModel);

  // 打开面板时懒加载命令、技能与素材（# 引用）列表
  useEffect(() => {
    if (!paletteOpen) return;
    let cancelled = false;
    void (async () => {
      try {
        const [cmdResp, skillResp, upResp] = await Promise.all([
          api.commands().catch(() => ({ commands: [] })),
          api.skills().catch(() => ({ skills: [] })),
          api.uploads().catch(() => ({ items: [], total: 0 })),
        ]);
        if (!cancelled) {
          setCommands(cmdResp.commands);
          setSkills(skillResp.skills);
          // # 只引用「素材/」（用户上传的分析素材），不含 Agent 交付物
          setMaterials(
            upResp.items
              .map((i) => ({ name: i.name, path: i.path, size: i.size }))
          );
        }
      } catch {
        /* 面板数据加载失败不阻断输入 */
      }
    })();
    return () => { cancelled = true; };
  }, [paletteOpen]);

  // 面板打开时解析当前输入（/ 命令面板；@ 角色派生补全；# 素材引用——mention）
  const input = text;
  const startsWithSlash = input.startsWith("/");
  const startsWithAt = input.startsWith("@");
  // # 素材引用仅办公/调研 Agent 可用（其余 Agent 下 # 视为普通文本）
  const isMaterialAgent = currentAgent === "office" || currentAgent === "research";
  const startsWithHash = isMaterialAgent && input.startsWith("#");
  // 运行中也可用：追加指令走队列，面板保持一致体验
  const panelVisible = paletteOpen && (startsWithSlash || startsWithAt || startsWithHash);
  const tokens = startsWithSlash ? input.slice(1).split(/\s+/) : [];
  const cmdToken = tokens[0] ?? "";
  const restAfterCmd = input.slice(1 + cmdToken.length).replace(/^\s+/, "");
  const pickingSkill = cmdToken.toLowerCase() === "skill" && !restAfterCmd.includes(" ");
  const atToken = startsWithAt ? (input.slice(1).split(/\s+/)[0] ?? "") : "";
  const pickingAgent = startsWithAt && !atToken.includes(" ") || (startsWithAt && input === "@");
  const hashToken = startsWithHash ? (input.slice(1).split(/\s+/)[0] ?? "") : "";
  const pickingMaterial = startsWithHash;

  // @-mention 候选：主 Agent（@任务 = 以该 Agent 身份派生执行）+ 内置 spawn 角色
  // + 用户自定义 subagent（去重）
  const MENTION_ROLES: { name: string; description: string }[] = [
    { name: "explorer", description: "只读调研员：搜索与分析代码" },
    { name: "critic", description: "批判审查员：找漏洞/风险/未验证假设" },
    { name: "tester", description: "测试执行员：跑测试并分析结果" },
    { name: "general", description: "通用专家工人" },
  ];
  const mentionCandidates = useMemo(() => {
    const primary = agents
      .filter((a) => a.mode === "primary")
      .map((a) => ({ name: a.id, description: `${a.description || "主 Agent"}（以该 Agent 身份派生执行）` }));
    const custom = agents
      .filter((a) => a.mode === "subagent")
      .map((a) => ({ name: a.id, description: a.description || "自定义 subagent" }));
    const merged = [...primary, ...MENTION_ROLES];
    for (const c of custom) {
      if (!merged.some((m) => m.name === c.name)) merged.push(c);
    }
    const q = atToken.toLowerCase();
    return merged.filter((m) => m.name.toLowerCase().startsWith(q));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, atToken]);

  const filtered = useMemo(() => {
    const q = cmdToken.toLowerCase();
    return commands.filter((c) => c.name.toLowerCase().startsWith(q));
  }, [commands, cmdToken]);

  const filteredSkills = useMemo(() => {
    if (!pickingSkill) return [];
    const q = restAfterCmd.toLowerCase();
    return skills.filter((s) => s.name.toLowerCase().includes(q));
  }, [skills, pickingSkill, restAfterCmd]);

  // # 素材候选：按文件名/路径子串过滤（大小写不敏感）
  const materialCandidates = useMemo(() => {
    const q = hashToken.toLowerCase();
    return materials.filter(
      (m) => m.name.toLowerCase().includes(q) || m.path.toLowerCase().includes(q)
    );
  }, [materials, hashToken]);

  const candidates: { name: string; description: string; hint: string }[] = startsWithAt
    ? mentionCandidates.map((m) => ({ ...m, hint: "agent" }))
    : pickingMaterial
      ? materialCandidates.map((m) => ({ name: m.path, description: `${m.name} · ${fmtSize(m.size)}`, hint: "file" }))
      : pickingSkill
        ? filteredSkills.map((s) => ({ name: s.name, description: s.description || "技能", hint: "skill" }))
        : filtered.map((c) => ({ name: c.name, description: c.description, hint: c.argsHint }));

  // 输入变化时重置选中索引
  useEffect(() => { setSelIdx(0); }, [input]);

  const applySuggestion = (name: string) => {
    if (startsWithAt) {
      setText(`@${name} `);
    } else if (pickingMaterial) {
      setText(`#${name} `);
    } else if (pickingSkill) {
      setText(`/skill ${name} `);
    } else {
      setText(`/${name} `);
    }
    inputRef.current?.focus();
  };

  const submit = () => {
    const t = text.trim();
    // 只剩粘贴块（无文字指令）也允许发送
    if ((!t && pasteBlocks.length === 0) || disabled) return;
    setPaletteOpen(false);
    // /history：本地命令（不消耗 LLM），弹出历史输入列表
    if (t === "/history" || t === "/history ") {
      historyRef.current = loadHistory();
      setShowHistory(true);
      setText("");
      return;
    }
    // @role 任务 → 显式派生指令（@-mention 触发多 Agent）
    // （协作模式已全会话级生效——由后端注入 system prompt，发送不再改写）
    let instruction = t;
    const atMatch = /^@([A-Za-z0-9_\-]+)\s+(.+)$/s.exec(t);
    if (atMatch) {
      const [, role, rest] = atMatch;
      instruction = `请使用 spawn_agent 工具派生 role=${role} 的子 Agent 执行以下任务，派生后继续你自己的工作，结果会自动送达：\n${rest}`;
    }
    // 输入历史只记指令本身（不含粘贴块正文，避免把日志塞进 localStorage）
    if (instruction) pushHistory(instruction);
    setHistoryIdx(-1);
    // 粘贴块正文原样内联（附在指令之后，Agent 可结合上下文；内容不丢）
    const pasted = pasteBlocks.map((b) => b.text).join("\n\n");
    const outgoing = pasted ? (instruction ? `${instruction}\n\n${pasted}` : pasted) : instruction;
    onSend(outgoing);
    setText("");
    setPasteBlocks([]);
    setExpandedPaste(null);
    setZoomed(false);          // 发送后还原，给消息区让出空间
  };

  // 发送可用性：有文字指令或有粘贴块即可（仅有粘贴块也能发）
  const canSend = !disabled && (text.trim() !== "" || pasteBlocks.length > 0);

  const primary = agents.filter((a) => a.mode !== "subagent");

  // 快捷键修饰键按平台显示：macOS 用 ⌃/⌥，其余（Windows/Linux）用 Ctrl/Alt
  const isMac = navigator.platform.toUpperCase().includes("MAC");
  const modKey = isMac ? "Option" : "Alt";
  const kCtrl = isMac ? "⌃" : "Ctrl+";
  const kAlt = isMac ? "⌥" : "Alt+";

  // 状态驱动的快捷键提示：只显示「当下最有用」的一条，都没命中时回落到原提示文案。
  // 刻意不做随机/轮播——流式输出期间本行高频重渲染，随机文本会跳动，且纯属噪音。
  // 也刻意不因「Agent 多于 1 个」提示 Shift+Tab：默认就有 4 个 Agent，那等于把安全提示永久挤掉。
  // stopArmed（已按过一次 Esc，等第二次确认）优先级最高：那是一次进行中的确认，必须盖过其它提示。
  const hint = stopArmed
    ? "再按一次 Esc 停止任务"
    : scrolledUp
      ? `${kCtrl}End 回到对话最新`
      : running
        ? `连按两次 Esc 停止任务 · 输入将加入待发送队列（上方），点击队列项 ➤ 立即发送，或任务结束后自动逐条发送`
        : tabCount > 1
          ? `${kCtrl}Tab 切换标签页 · ${kCtrl}1–9 直选 · ${kAlt}W 关闭`
          : "工具执行受安全策略保护，中危操作会请求你确认";

  return (
    <div className="composer-wrap">
      {primary.length > 0 && (
        <div className="agent-bar" role="group" aria-label="选择 Agent">
          <span className="agent-bar-label">Agent:</span>
          {primary.map((a, i) => {
            const meta = agentMeta(a.id);
            return (
              <button
                key={a.id}
                className={`agent-btn ${currentAgent === a.id ? "active" : ""}`}
                title={`${a.description}（快捷键 ${modKey}+${i + 1}）`}
                onClick={() => onSelectAgent(a.id)}
                disabled={disabled || running}
              >
                <span className="agent-btn-icon" aria-hidden>{meta.icon}</span>
                <span className="agent-btn-label">{meta.label}</span>
              </button>
             );
           })}
          {/* 协作模式：按钮显示当前模式 + popover 选择（会话级生效，后端注入 system prompt） */}
          <div className="collab-picker" ref={collabRef}>
            <button
              className={`collab-btn ${sessionCollabMode ? "active" : ""}`}
              onClick={() => {
                const next = !collabOpen;
                setCollabOpen(next);
                if (next) onCollabModesRefresh?.();
              }}
              disabled={disabled || running}
              title="多 Agent 协作模式：选中后本会话持续生效；自动=按任务特征路由"
            >
              {(() => {
                if (sessionCollabMode) {
                  const m = modeChoices.find((p) => p.name === sessionCollabMode);
                  if (m) return <><ModeIcon mode={m} size={14} /> {m.display_name}</>;
                }
                return "🤝 自动";
              })()}
            </button>
            {collabOpen && (
              <div className="collab-popover">
                <button
                  className={`collab-option ${!sessionCollabMode ? "on" : ""}`}
                  onClick={() => { onSessionCollabMode?.(null); setCollabOpen(false); }}
                  title="跟随设置中的全局协作模式（默认：模型按任务特征路由）"
                >
                  <span className="collab-option-label">🤝 自动</span>
                  <span className="collab-option-desc">跟随全局设置，模型按任务特征路由</span>
                </button>
                {modeChoices.length > 0 && (
                  <>
                    <div className="collab-popover-group">协作模式（本会话生效）</div>
                    {modeChoices.map((m) => (
                      <button
                        key={m.name}
                        className={`collab-option with-icon ${sessionCollabMode === m.name ? "on" : ""}`}
                        onClick={() => { onSessionCollabMode?.(m.name); setCollabOpen(false); }}
                        title={m.description}
                      >
                        <span className="collab-option-label">
                          <ModeIcon mode={m} size={16} />
                          {m.display_name}
                          {m.source === "plugin" && (
                            <span className="collab-mode-src" title="本地安装的社区版本">社区版</span>
                          )}
                        </span>
                        <span className="collab-option-desc">{m.description}</span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}
      {pasteBlocks.length > 0 && (
        <div className="paste-blocks">
          <div className="paste-chips">
            {pasteBlocks.map((b, i) => (
              <span
                key={b.id}
                className={`paste-chip ${expandedPaste === b.id ? "active" : ""}`}
              >
                <button
                  type="button"
                  className="paste-chip-main"
                  onClick={() => setExpandedPaste((cur) => (cur === b.id ? null : b.id))}
                  title="点击展开 / 收起预览"
                >
                  <span className="paste-chip-icon" aria-hidden>📋</span>
                  粘贴内容 {i + 1} · {b.lines} 行
                </button>
                <button
                  type="button"
                  className="paste-chip-x"
                  onClick={() => removePasteBlock(b.id)}
                  title="移除该粘贴块"
                  aria-label={`移除粘贴内容 ${i + 1}`}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
          {expandedPaste !== null && (() => {
            const b = pasteBlocks.find((p) => p.id === expandedPaste);
            if (!b) return null;
            return <pre className="paste-preview">{b.text}</pre>;
          })()}
        </div>
      )}
      <div className={`composer ${dragOver ? "drag-over" : ""}`}>
        {panelVisible && candidates.length > 0 && (
          <div className="command-palette" role="listbox">
            {candidates.slice(0, 8).map((c, i) => (
              <button
                key={c.name}
                className={`command-palette-item ${i === selIdx ? "active" : ""}`}
                onMouseDown={(e) => { e.preventDefault(); applySuggestion(c.name); }}
                onMouseEnter={() => setSelIdx(i)}
              >
                <span className="command-palette-name">{c.hint === "agent" ? "@" : c.hint === "file" ? "#" : "/"}{c.name}</span>
                <span className="command-palette-desc">{c.description}</span>
                {c.hint && <span className="command-palette-hint">{c.hint}</span>}
              </button>
            ))}
          </div>
        )}
        {/* /history：历史输入面板（本地命令，不消耗 LLM） */}
        {showHistory && (
          <div className="history-panel" role="listbox">
            <div className="history-header">
              <span className="history-title">🕘 历史输入（{historyRef.current.length}）</span>
              <span className="history-hint">点击回填 · Esc 关闭</span>
            </div>
            {historyRef.current.length === 0 ? (
              <div className="history-empty">还没有历史输入</div>
            ) : (
              <div className="history-list">
                {historyRef.current.slice(0, 30).map((item, i) => (
                  <button
                    key={`${i}-${item.slice(0, 20)}`}
                    className="history-item"
                    title={item}
                    onClick={() => pickHistory(item)}
                  >
                    <span className="history-item-time">{historyRef.current.length - i}</span>
                    <span className="history-item-text">{item.length > 80 ? item.slice(0, 80) + "…" : item}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <textarea
          autoFocus={autoFocus}
          ref={inputRef}
          value={text}
          onChange={(e) => {
            const v = e.target.value;
            setText(v);
            // 用户手动编辑 → 退出历史翻阅态（下次 ↑ 从最新开始）
            exitHistoryMode();
            // 首字符输入 "/"（命令）、"@"（角色派生）或 "#"（素材引用，仅办公/调研）时触发面板
            const trigger = v.startsWith("/") || v.startsWith("@") || (isMaterialAgent && v.startsWith("#"));
            if (trigger && !paletteOpen) setPaletteOpen(true);
            if (!trigger) setPaletteOpen(false);
          }}
          onKeyDown={(e) => {
            if (panelVisible && candidates.length > 0) {
              if (e.key === "ArrowDown" && !e.ctrlKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
                setSelIdx((i) => (i + 1) % candidates.length);
                return;
              }
              if (e.key === "ArrowUp" && !e.ctrlKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
                setSelIdx((i) => (i - 1 + candidates.length) % candidates.length);
                return;
              }
              if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
                applySuggestion(candidates[Math.min(selIdx, candidates.length - 1)].name);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                // # 素材引用：Enter 直接补全选中文件（无参数概念）
                if (pickingMaterial) {
                  if (candidates.length > 0) {
                    applySuggestion(candidates[Math.min(selIdx, candidates.length - 1)].name);
                  }
                  return;
                }
                // 有候选且尚未带参数时，Enter 选中补全；已有参数则直接发送
                const needsArgs = pickingSkill ? false : (filtered[selIdx]?.argsHint ?? "") !== "";
                if (needsArgs && !restAfterCmd) {
                  applySuggestion(candidates[Math.min(selIdx, candidates.length - 1)].name);
                } else if (pickingSkill && filteredSkills[selIdx]) {
                  applySuggestion(filteredSkills[selIdx].name);
                } else {
                  submit();
                }
                return;
              }
            }
            // 命令面板：Esc 关闭（只要面板可见就吞掉，含「无候选」的空面板）。
            // preventDefault 同时声明这个 Esc 已被面板占用，不会冒泡到全局
            // 「Esc 停止任务」——不会一边关面板一边把任务打断。
            if (e.key === "Escape" && panelVisible) {
              e.preventDefault();
              setPaletteOpen(false);
              return;
            }
            // /history 面板：Esc 关闭
            if (e.key === "Escape" && showHistory) {
              e.preventDefault();
              setShowHistory(false);
              return;
            }
            // 输入历史翻阅：命令面板未打开时，空输入 ↑ 翻上一条、↓ 往回。
            // 注意 ↑ 的条件是「输入为空 **或** 已在翻阅态」：翻出第一条后输入框
            // 已非空，若只判 `!text` 则第二次 ↑ 被挡（只能往前翻一条的 bug）。
            // 手动编辑会经 onChange → exitHistoryMode 退出翻阅态，故不影响正常编辑。
            if (!panelVisible && !showHistory && !e.ctrlKey && !e.metaKey && !e.altKey) {
              if (e.key === "ArrowUp" && (!text || historyIdx >= 0)) {
                if (navigateHistory("up")) {
                  e.preventDefault();
                  return;
                }
              }
              if (e.key === "ArrowDown") {
                if (navigateHistory("down")) {
                  e.preventDefault();
                  return;
                }
              }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
          onBlur={() => setTimeout(() => setPaletteOpen(false), 150)}
          onPaste={handlePaste}
          onDragOver={handleDragOver}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleDrop}
          placeholder={running ? "任务进行中：输入将加入待发送队列" : `给 lite-work 下达任务…（/ 命令 · @ 角色派生${isMaterialAgent ? " · # 引用素材" : ""}）`}
          rows={3}
          disabled={disabled}
          className={zoomed ? "composer-zoomed" : undefined}
          style={zoomed && zoomedHeight ? { height: zoomedHeight } : undefined}
          onKeyDownCapture={(e) => {
            // 放大态下 Esc 先收起放大（不打断输入内容）
            if (e.key === "Escape" && zoomed) {
              e.stopPropagation();
              collapseZoom();
            }
          }}
        />
        {running ? (
          <>
            <button className="btn-send" onClick={submit} disabled={!canSend} title="加入待发送队列">
              ➤
            </button>
            <button className="btn-send btn-stop" onClick={onStop} title="停止任务">
              <span className="stop-icon" />
            </button>
          </>
        ) : (
          <>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              onChange={(e) => void handleFilesPicked(e.target.files)}
            />
            {/* 临时放大：内容超出小窗时才出现，点开约 5 倍高 + 滚动条，发送后还原 */}
            {(needsZoom || zoomed) && (
              <button
                className={`btn-zoom ${zoomed ? "on" : ""}`}
                onClick={() => (zoomed ? collapseZoom() : setZoomed(true))}
                title={zoomed ? "收起输入框（Esc）" : "放大输入框（临时，发送后还原）"}
              >
                {zoomed ? "⤡" : "⤢"}
              </button>
            )}
            <button
              className="btn-upload"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || uploading}
              title={uploading ? "上传中…" : "上传文件（CSV/Excel/文档等素材，交给 Agent 处理）"}
            >
              {uploading ? "…" : "📎"}
            </button>
            <button className="btn-send" onClick={submit} disabled={!canSend}>
              ➤
            </button>
          </>
        )}
      </div>
      <div className="composer-bottom">
        <div className="composer-bottom-left">
          <span className="agent-bar-label">模型:</span>
          <select
            className="model-select"
            value={isDefaultModel && !globalCovered ? "__global__" : effSelectValue}
            onChange={(e) => {
              const v = e.target.value;
              if (!v) return;
              if (v === globalSelectValue || v === "__global__") {
                // 选回全局默认 → 清除会话 override
                onSessionModelChange(null);
                return;
              }
              const [provider, model] = v.split("\n");
              onSessionModelChange({ provider, model });
            }}
            disabled={disabled || running}
            title={isDefaultModel ? `当前使用全局默认模型（${effProviderName} / ${effModel}），选择可切换为会话专用` : `当前会话模型：${effProviderName} / ${effModel}；选中“全局默认”可恢复`}
          >
            {/* 「全局默认」入口：仅当全局默认模型未被下方供应商列表覆盖时才渲染，
                否则会与列表项重复（同一模型出现两次：一次裸名字、一次带「（默认）」）。
                被覆盖时，列表项自带的「（默认）」即代表全局默认，选中它同样会清除会话 override。 */}
            {!globalCovered && (
              <option value="__global__">
                {llmConfig?.active ? `${allProviders.find((p) => p.id === llmConfig.active)?.name || llmConfig.active} / ${llmConfig.providers[llmConfig.active]?.model || "未配置"}` : "未配置全局模型"}
                {llmConfig?.active ? "（默认）" : ""}
              </option>
            )}
            {showFallbackOption && sessionModel && (
              // 会话 override 确实不在任何已配置的 provider 模型列表里（供应商被删/模型列表变更）
              // 才补这一项避免 select 空白；文案用供应商显示名而非内部 ID（如 custom_xxx）
              <option value={`${sessionModel.provider}\n${sessionModel.model}`}>
                {fallbackProviderName} / {sessionModel.model}（会话）
              </option>
            )}
            {allProviders.map((provider) =>
              provider.has_key && (provider.models ?? []).map((model) => (
                <option key={`${provider.id}:${model}`} value={`${provider.id}\n${model}`}>
                  {provider.name || provider.id} / {model}
                  {provider.id === llmConfig?.active && model === activeProviderModel ? "（默认）" : ""}
                </option>
              ))
            )}
          </select>
          {onReasoningEffortChange && (
            <div className="reasoning-popover reasoning-quick">
              <button
                type="button"
                className={`reasoning-trigger reasoning-quick-trigger reasoning-effort-${displayEffort === "off" ? "off" : displayEffort}`}
                onClick={() => setReasoningOpen(!reasoningOpen)}
                title={
                  hasEffortOverride
                    ? `推理强度：${reasoningLabel(reasoningEffort)}（会话级）`
                    : providerEffort
                      ? `推理强度：${reasoningLabel(providerEffort)}（供应商默认，${effProviderName} 设置中配置）`
                      : "推理强度：关闭（未配置）"
                }
              >
                {reasoningLabel(displayEffort)}
              </button>
              {reasoningOpen && (
                <div className="reasoning-menu">
                  <div className="reasoning-track">
                    {providerEffort && (
                      <button
                        className={`reasoning-option ${!hasEffortOverride ? "active" : ""}`}
                        onClick={() => { onReasoningEffortChange(""); setReasoningOpen(false); }}
                        type="button"
                      >
                        <span className="reasoning-option-label">跟随全局 · {reasoningLabel(providerEffort)}</span>
                        <span className="reasoning-option-desc">使用供应商默认（{effProviderName} 设置中配置）</span>
                      </button>
                    )}
                    {REASONING_EFFORT_OPTIONS.map((item) => (
                      <button
                        key={item.value}
                        className={`reasoning-option ${hasEffortOverride && reasoningEffort === item.value ? "active" : ""}`}
                        onClick={() => { onReasoningEffortChange(item.value); setReasoningOpen(false); }}
                        type="button"
                      >
                        <span className="reasoning-option-label">{item.label}</span>
                        <span className="reasoning-option-desc">{item.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {onOutputModeChange && (
            <select
              className="model-select output-mode-select"
              value={outputMode}
              onChange={(e) => onOutputModeChange(e.target.value as OutputMode)}
              title="输出量：精简只在一行显示「现在在做什么」（默认），标准保留工具卡片明细"
            >
              {OUTPUT_MODE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value} title={o.title}>输出：{o.label}</option>
              ))}
            </select>
          )}
        </div>
        <div className="composer-hint">
        {uploadToast && <span className="upload-toast">{uploadToast}</span>}
        {uploadToast ? " · " : ""}
        {hint}
        </div>
      </div>
    </div>
  );
}

// memo：输入框的 text 状态在本组件内，App 不需要因打字重渲染；
// 反过来 App 的流式刷新（80ms 一次）也不该把输入框一起重渲染——否则
// 打字时每次按键都与流式 flush 竞争主线程，表现为输入卡顿。
// 前提是 App 侧传的 props 引用稳定（回调已收口到 useCallback）。
export default memo(Composer);
