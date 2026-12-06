// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { parseHeaderText } from "../lib/headerText";
import type { InstallJobStatus, InstallPluginPayload, InstallSkillPayload } from "../api";
import type { UiTheme } from "../App";
import type { BuiltinPluginInfo, CollabMode, CommunityManifest, LLMConfig, LLMProviderMeta, LLMProviderSettings, MCPServerConfig, MCPServerStatus, PluginInfo, PricingStatus, SkillInfo } from "../types";
import { ICON_CHOICES } from "../lib/agentMeta";

// 职责域 UI 定义（与后端 core/permissions.py 的 DOMAIN_ORDER/DOMAIN_LABELS 对齐）
const AGENT_DOMAINS_UI: { key: string; label: string }[] = [
  { key: "read", label: "读取与搜索（文件/AST/Git 查看/代码审查）" },
  { key: "plan", label: "规划产出（plan_save 写计划文件）" },
  { key: "edit", label: "修改文件（写入/精确编辑/删除）" },
  { key: "execute", label: "执行命令（终端/脚本）" },
  { key: "git_write", label: "Git 写入（提交）" },
  { key: "web", label: "联网（webfetch / 批量抓取）" },
  { key: "office", label: "办公生产力（文档/表格/PPT/PDF/OCR/图表）" },
  { key: "collab", label: "多 Agent 协作（派生/消息/共享任务）" },
  { key: "interactive", label: "交互（提问/待办/技能加载）" },
  { key: "misc", label: "其他/未分类（MCP 与插件动态工具）" },
];
const AGENT_DOMAIN_ACTIONS: { value: "allow" | "deny" | "ask"; label: string }[] = [
  { value: "allow", label: "允许" },
  { value: "ask", label: "询问" },
  { value: "deny", label: "禁止" },
];
// 后端 core/permissions.py 的 DEFAULT_DOMAIN_ACTIONS 同款（前端兜底显示）
const AGENT_DEFAULT_DOMAINS: Record<string, "allow" | "deny" | "ask"> = {
  read: "allow", plan: "deny", edit: "deny", execute: "deny", git_write: "deny",
  web: "allow", office: "deny", collab: "allow", interactive: "allow", misc: "ask",
};

// 权限档位（预设）：与内置 agent 的职责域配置精确对应，点选即整组写入 domains。
// 当前域配置与任何档位都不匹配（如手动微调过）时，界面显示「自定义」。
type DomainAction = "allow" | "deny" | "ask";
const AGENT_TIERS: { key: string; label: string; desc: string; domains: Record<string, DomainAction> }[] = [
  {
    key: "full", label: "全能",
    desc: "开发 Agent：读写文件、执行命令、Git 提交、联网、办公、MCP（调用时确认）全开",
    domains: { read: "allow", plan: "deny", edit: "allow", execute: "allow", git_write: "allow", web: "allow", office: "allow", collab: "allow", interactive: "allow", misc: "ask" },
  },
  {
    key: "office", label: "办公",
    desc: "办公助手：可读写文件与办公产出，执行命令需确认，无 Git 写入，MCP（调用时确认）",
    domains: { read: "allow", plan: "deny", edit: "allow", execute: "ask", git_write: "deny", web: "allow", office: "allow", collab: "allow", interactive: "allow", misc: "ask" },
  },
  {
    key: "research", label: "调研",
    desc: "调研助手：只读 + 联网查证 + 办公产出，不修改文件、不执行命令，MCP（调用时确认）",
    domains: { read: "allow", plan: "deny", edit: "deny", execute: "deny", git_write: "deny", web: "allow", office: "allow", collab: "allow", interactive: "allow", misc: "ask" },
  },
  {
    key: "readonly", label: "只读",
    desc: "规划 Agent：仅读取与搜索、联网抓取、写计划文件，改文件/跑命令/Git 提交全部禁止",
    domains: { read: "allow", plan: "allow", edit: "deny", execute: "deny", git_write: "deny", web: "allow", office: "deny", collab: "allow", interactive: "allow", misc: "ask" },
  },
];

/** 将 agent 当前 domains（可能稀疏）补全默认值后，与档位精确比对；匹配返回档位 key，否则 null。 */
function matchAgentTier(domains?: Record<string, DomainAction> | null): string | null {
  if (!domains) return null;
  const resolved: Record<string, DomainAction> = { ...AGENT_DEFAULT_DOMAINS, ...domains };
  for (const t of AGENT_TIERS) {
    if (Object.entries(t.domains).every(([k, v]) => resolved[k] === v)) return t.key;
  }
  return null;
}

/** 把 headers dict 格式化成「每行 Key: Value」文本（与 LLM 页显示一致）。 */
function formatHeadersForDisplay(val: unknown): string {
  if (typeof val === "string") return val;
  if (!val || typeof val !== "object" || Array.isArray(val)) return "";
  return Object.entries(val as Record<string, string>)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

// 语义化版本比较（与后端 plugin_loader.semver_compare 口径一致）：
// 返回 >0（a 更新）/ 0 / <0；解析失败回退字符串比较。
// "1.0.0rc0" 视作 1.0.0 的预发布版（1.0.0 > 1.0.0rc0 > 1.0.0-beta）
function verCompare(a: string, b: string): number {
  const parse = (v: string): [number, number, number, string] | null => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(.+)?$/.exec((v || "").trim());
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] || ""] : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return (a || "").localeCompare(b || "");
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number);
  }
  if (pa[3] === pb[3]) return 0;
  if (!pa[3]) return 1;
  if (!pb[3]) return -1;
  return pa[3] < pb[3] ? -1 : 1;
}

/** models.dev 缓存年龄的可读文案（设置页展示上次同步时间）。 */
function fmtAge(seconds: number | null): string {
  if (seconds === null || seconds === undefined) return "";
  if (seconds < 90) return "刚刚同步";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/** W4：插件权限声明徽标——显示"这个插件能做什么"（有 exec 等高危权限时醒目）。 */
function PermissionBadge({ permissions }: { permissions?: Record<string, string[]> }) {
  if (!permissions || Object.keys(permissions).length === 0) return null;
  const hasExec = (permissions.exec?.length ?? 0) > 0;
  const hasNet = (permissions.network?.length ?? 0) > 0;
  const parts: string[] = [];
  if (hasExec) parts.push("⚠ 可执行命令");
  if (hasNet) parts.push("🌐 可联网");
  const other = Object.keys(permissions).filter((k) => k !== "exec" && k !== "network");
  if (other.length > 0) parts.push(`${other.length} 项其他权限`);
  if (parts.length === 0) return null;
  return <span className={`plugin-perm-badge ${hasExec ? "danger" : ""}`}>{parts.join(" · ")}</span>;
}

/** 安装进度卡：步骤链 + 下载进度条（可续传下载时显示已下载/总字节）。 */
function InstallProgressCard({ job, onControl }: {
  job: InstallJobStatus | null;
  /** 暂停/继续/取消控制（由父组件接 API）；取消会清理下载缓存 */
  onControl?: (action: "pause" | "resume" | "cancel") => void;
}) {
  if (!job) return null;
  const running = job.status === "running";
  const paused = job.status === "paused";
  const cancelling = job.status === "cancelling";
  const mb = (n: number) => (n / 1024 / 1024).toFixed(1);
  const title = running ? "安装中…"
    : paused ? "已暂停"
    : job.status === "cancelling" ? "取消中…"
    : job.status === "cancelled" ? "已取消"
    : job.status === "done" ? "安装完成" : "安装失败";
  return (
    <div className={`install-progress ${job.status}`}>
      <div className="install-progress-head">
        <span>{job.kind === "skill" ? "技能" : "插件"} · {title}</span>
        <span className="install-progress-pct">
          {job.percent}%
          {(running || paused) && onControl && (
            <>
              {running && (
                <button className="install-ctl-btn" title="暂停下载（断点保留，可继续）"
                  onClick={() => onControl("pause")}>暂停</button>
              )}
              {paused && (
                <button className="install-ctl-btn" title="从断点继续下载"
                  onClick={() => onControl("resume")}>继续</button>
              )}
              {(running || paused) && (
                <button className="install-ctl-btn danger" title="取消安装并删除已下载缓存"
                  onClick={() => onControl("cancel")}>取消</button>
              )}
            </>
          )}
        </span>
      </div>
      <div className="install-progress-bar">
        <div className={`install-progress-fill ${job.status}`} style={{ width: `${job.percent}%` }} />
      </div>
      <div className="install-progress-steps">
        {job.steps.map((s, i) => (
          <span key={`${s}-${i}`}
            className={i < job.step ? "done" : i === job.step ? "active" : ""}>
            {i < job.step ? "✓ " : i === job.step ? "● " : "○ "}{s}
          </span>
        ))}
      </div>
      <div className="install-progress-msg">
        {job.message}
        {running && job.bytes_total > 0
          ? ` · ${mb(job.bytes_done)}/${mb(job.bytes_total)} MB`
          : ""}
        {job.error ? ` · ${job.error}` : ""}
      </div>
    </div>
  );
}

export default function SettingsModal({
  onClose,
  onSaved,
  theme,
  onThemeChange,
}: {
  onClose: () => void;
  onSaved: () => void;
  /** 当前 UI 主题（App 持有并持久化到后端 config） */
  theme: UiTheme;
  onThemeChange: (t: UiTheme) => void;
}) {
  const [providers, setProviders] = useState<LLMProviderMeta[]>([]);
  const [activeProvider, setActiveProvider] = useState("");
  const [editing, setEditing] = useState<Record<string, Partial<LLMProviderSettings>>>({});
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState(false);
  // 模型列表拉取中（调 /api/llm/models）
  const [fetchingModels, setFetchingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [activeTab, setActiveTab] = useState<"llm" | "mcp" | "skills" | "general" | "plugins" | "agents">("llm");
  // 综合设置：孤儿会话清理
  const [cleaning, setCleaning] = useState(false);
  const [cleanResult, setCleanResult] = useState<{ ok: boolean; text: string } | null>(null);
  // 综合设置：zip 大小上限（MB）
  const [maxZipSize, setMaxZipSize] = useState<number>(20);
  const [zipSaved, setZipSaved] = useState(false);
  // 综合设置：任务/工具/子 Agent 超时（秒）
  const [toolTimeout, setToolTimeout] = useState<number>(120);
  // 证据收据 reducer（opt-in 小模型：空=停用）
  const [reducerModel, setReducerModel] = useState("");
  const [reducerProvider, setReducerProvider] = useState("");
  const [reducerSaved, setReducerSaved] = useState(false);
  const [llmTimeout, setLlmTimeout] = useState<number>(300);
  const [subagentTimeout, setSubagentTimeout] = useState<number>(600);
  const [maxSteps, setMaxSteps] = useState<number>(100);
  const [timeoutSaved, setTimeoutSaved] = useState(false);
  // 思考模式推理回传策略（LLM 页签底部；详见 types.ts 的 ReasoningReplayConfig）
  const [rrMode, setRrMode] = useState<"auto" | "always" | "never">("auto");
  const [rrExtraPro, setRrExtraPro] = useState("");   // 追加供应商，每行一个
  const [rrHints, setRrHints] = useState("");         // 追加模型名子串，每行一个
  const [rrExcluded, setRrExcluded] = useState("");   // 剔除供应商，每行一个
  const [rrSaved, setRrSaved] = useState(false);
  // 综合设置：聊天区展示折叠阈值（轮数/消息数任一超限即折叠，数据不删仅 UI 折叠）
  const [foldTurns, setFoldTurns] = useState<number>(500);
  const [foldMessages, setFoldMessages] = useState<number>(500);
  const [foldSaved, setFoldSaved] = useState(false);
  // 综合设置：定价数据源状态（models.dev + 定价插件各官方源）。
  // 同步是逐源手动触发的（不自动联网），因此每源单独维护「同步中/结果」。
  const [pricing, setPricing] = useState<PricingStatus | null>(null);
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [syncResults, setSyncResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  // 「价格检查过期」窗口（天；0 = 永不过期）：主程序侧的纯展示策略，插件源与
  // models.dev 共用。改完立即重拉状态，让「建议同步」标签按新窗口刷新。
  const [pricingTtlDays, setPricingTtlDays] = useState<number>(7);
  const [ttlSaved, setTtlSaved] = useState(false);
  // 综合设置：多智能体限额与行为（docs/multi-agent-design.md §3）
  const [maParallel, setMaParallel] = useState<number>(4);
  const [maTotal, setMaTotal] = useState<number>(16);
  const [maSteps, setMaSteps] = useState<number>(12);
  const [maStepsCap, setMaStepsCap] = useState<number>(50);
  const [maDepth, setMaDepth] = useState<number>(2);
  const [maMsgChars, setMaMsgChars] = useState<number>(8000);
  const [maMeetingRounds, setMaMeetingRounds] = useState<number>(3);
  const [maCollabMode, setMaCollabMode] = useState<"explicit" | "proactive">("explicit");
  const [maLedgerInterval, setMaLedgerInterval] = useState<number>(5);
  const [maPersistMax, setMaPersistMax] = useState<number>(20);
  const [maSaved, setMaSaved] = useState(false);
  // 效率与诊断机制（v1.6.0 + W7 轨迹）：观察打包 / 压缩经济学 / 工具指标 /
  // 轨迹 / 完成证据门禁 / 并行工具执行。之前只做了后端配置键，设置页没透出
  const [observationPack, setObservationPack] = useState(true);
  const [compactionEconomics, setCompactionEconomics] = useState(true);
  const [toolMetrics, setToolMetrics] = useState(true);
  const [trajectoryEnabled, setTrajectoryEnabled] = useState(false);
  const [completionGate, setCompletionGate] = useState<"off" | "advisory" | "enforced">("advisory");
  const [gateRetries, setGateRetries] = useState<number>(2);
  const [parallelToolCalls, setParallelToolCalls] = useState<"auto" | "always" | "never">("auto");
  const [mechSaved, setMechSaved] = useState(false);
  // LLM 瞬时故障自动重试次数（与超时配置同区）
  const [llmRetries, setLlmRetries] = useState<number>(2);
  // 流式空闲看门狗 / Token 预算 / 上下文压缩保留轮数（执行与上下文配置）
  const [llmIdleTimeout, setLlmIdleTimeout] = useState<number>(120);
  const [tokenBudget, setTokenBudget] = useState<number>(48000);
  const [contextFullTurns, setContextFullTurns] = useState<number>(2);
  // 安全与审批：自动放行工具审批（高危，默认关）+ 审批卡等待上限
  const [autoApprove, setAutoApprove] = useState(false);
  const [approvalTimeout, setApprovalTimeout] = useState<number>(600);
  const [approvalSaved, setApprovalSaved] = useState(false);
  // 自定义协作配方文本（collab_recipe）：优先级 > collab_policy，留空用模式默认
  const [collabRecipe, setCollabRecipe] = useState("");
  // 协作模式（collab_policy）：内置策略 + 已安装模式插件；社区 kind=collab 包可安装
  const [collabModes, setCollabModes] = useState<CollabMode[]>([]);
  const [collabPolicy, setCollabPolicy] = useState("default");
  const [collabInstallOpen, setCollabInstallOpen] = useState(false);
  const [collabBusy, setCollabBusy] = useState<string | null>(null);
  const [collabMsg, setCollabMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Skills triggers 匹配模式
  const [triggerMode, setTriggerMode] = useState<"substring" | "advanced">("substring");
  const [triggerModeSaved, setTriggerModeSaved] = useState(false);

  // —— 网络与代理（出网分流；core/proxy.py 同款归一化的前端轻量版）——
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [proxyUrl, setProxyUrl] = useState("");
  const [proxyScopes, setProxyScopes] = useState<string[]>(["llm", "webfetch"]);
  const [proxyBypass, setProxyBypass] = useState("");
  const [proxySaved, setProxySaved] = useState(false);
  const [proxyTesting, setProxyTesting] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [proxySslVerify, setProxySslVerify] = useState(true);
  const [systemProxy, setSystemProxy] = useState<{ url: string; source: string } | null>(null);

  // Skills 管理（独立于 LLM/MCP 配置，操作即时生效）
  // 各区块"加载失败"可见状态（原实现静默 catch → 页面空白且无提示）
  const [llmLoadError, setLlmLoadError] = useState<string>("");
  const [mcpLoadError, setMcpLoadError] = useState<string>("");
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [skillContent, setSkillContent] = useState<{ name: string; content: string } | null>(null);
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillMsg, setSkillMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [newSkill, setNewSkill] = useState({ name: "", description: "" });
  const [editSkill, setEditSkill] = useState<{ name: string; scope: string; description: string } | null>(null);
  // 技能权限规则（glob → allow/deny/ask），保存走 /api/config
  const [permRules, setPermRules] = useState<Array<{ pattern: string; action: "allow" | "deny" | "ask" }>>([]);
  const [permDirty, setPermDirty] = useState(false);

  // Plugins 管理

  // Header 文本解析统一走 ../lib/headerText（有 vitest 用例：每行 k: v / k=v / curl -H / JSON）
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  // 通用插件 UI 协议：插件的设置项 schema 与当前值（展开时懒加载；按插件名缓存）
  const [pluginCfg, setPluginCfg] = useState<Record<string, { schema: any[]; values: Record<string, any> }>>({});
  const [pluginCfgOpen, setPluginCfgOpen] = useState<Record<string, boolean>>({});
  const [pluginCfgDraft, setPluginCfgDraft] = useState<Record<string, Record<string, any>>>({});

  /** 展开/收起某插件的配置区；首次展开时拉取 schema 与当前值 */
  async function togglePluginCfg(name: string) {
    const next = !pluginCfgOpen[name];
    setPluginCfgOpen((prev) => ({ ...prev, [name]: next }));
    if (!next || pluginCfg[name]) return;
    try {
      const r = await api.pluginSettings(name);
      setPluginCfg((prev) => ({ ...prev, [name]: { schema: r.schema || [], values: r.values || {} } }));
      setPluginCfgDraft((prev) => ({ ...prev, [name]: { ...(r.values || {}) } }));
    } catch (e) {
      setPluginMsg({ ok: false, text: `读取插件设置失败：${(e as Error).message}` });
    }
  }

  /** 保存：只提交有变化的字段；未修改的密文字段跳过（后端回的是 •••••• 占位而非真值） */
  async function savePluginCfg(name: string) {
    const draft = pluginCfgDraft[name] || {};
    const base = pluginCfg[name]?.values || {};
    const schema = pluginCfg[name]?.schema || [];
    const payload: Record<string, any> = {};
    for (const [k, v] of Object.entries(draft)) {
      const spec = schema.find((s: any) => s?.key === k);
      const isSecret = Boolean(spec?.secret) || spec?.type === "secret";
      const isMap = spec?.type === "map";
      let value: any = v;
      if (isMap) {
        // map 字段在 UI 里始终是「原始文本」，保存时才解析（避免边打字边重排格式）
        const parsedMap = parseHeaderText(typeof v === "string" ? v : "");
        if (parsedMap === null) {
          setPluginMsg({
            ok: false,
            text: `${spec?.label || k} 解析失败：每行「Key: Value」或「Key=Value」，也支持 JSON / curl 的 -H "k: v"`,
          });
          return;
        }
        value = parsedMap;
        // headers 等 map 字段：即使未改动也提交（整体覆盖命名空间，跳过会丢兄弟键）
      } else {
        if (isSecret && v === base[k]) continue;   // 占位未改动 → 不覆盖既有密钥
        // 非密文字段即使未改动也一并提交：插件配置是【整体覆盖命名空间】，
        // 只提交改动字段会把兄弟键（如 api_key）丢掉——实测事故

      }
      payload[k] = value;
    }
    if (Object.keys(payload).length === 0) {
      setPluginMsg({ ok: true, text: `${name}：没有改动需要保存` });
      return;
    }
    try {
      await api.savePluginConfig(name, payload);
      setPluginMsg({ ok: true, text: `${name} 配置已即时生效` });
      const r = await api.pluginSettings(name);
      setPluginCfg((prev) => ({ ...prev, [name]: { schema: r.schema || [], values: r.values || {} } }));
      setPluginCfgDraft((prev) => ({ ...prev, [name]: { ...(r.values || {}) } }));
      refreshPlugins();
    } catch (e) {
      setPluginMsg({ ok: false, text: `保存失败：${(e as Error).message}` });
    }
  }

  const [pluginBusy, setPluginBusy] = useState(false);
  const [pluginMsg, setPluginMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pluginActionMsg, setPluginActionMsg] = useState<
    Record<string, { key: string; ok: boolean; message: string }>
  >({});
  const [pluginActionBusy, setPluginActionBusy] = useState<Record<string, boolean>>({});

  /** 设置页动作按钮（type: "action"）：调后端执行，message 原样回显在按钮旁 */
  async function runPluginAction(name: string, key: string) {
    setPluginActionBusy((prev) => ({ ...prev, [name]: true }));
    setPluginActionMsg((prev) => ({ ...prev, [name]: { key, ok: true, message: "执行中…" } }));
    try {
      const r = await api.pluginSettingsAction(name, key);
      setPluginActionMsg((prev) => ({ ...prev, [name]: { key, ok: r.ok, message: r.message || (r.ok ? "完成" : "失败") } }));
      if (r.ok) {
        refreshPlugins();   // 状态行（如「未启动」→「运行中」）即时更新
      }
    } catch (e) {
      setPluginActionMsg((prev) => ({ ...prev, [name]: { key, ok: false, message: `执行失败：${(e as Error).message}` } }));
    } finally {
      setPluginActionBusy((prev) => ({ ...prev, [name]: false }));
    }
  }
  // 同名插件已存在时覆盖安装（更新）
  const [pluginOverwrite, setPluginOverwrite] = useState(false);
  // 安装任务进度（步骤 + 下载进度条）
  const [installJob, setInstallJob] = useState<InstallJobStatus | null>(null);
  // 内置插件元信息（只读展示 + 社区版本对比）
  const [builtinPlugins, setBuiltinPlugins] = useState<BuiltinPluginInfo[]>([]);
  const [community, setCommunity] = useState<CommunityManifest | null>(null);
  const [communityBusy, setCommunityBusy] = useState(false);

  // Agents 管理
  const [agents, setAgents] = useState<import("../types").AgentInfo[]>([]);
  const [agentAllTools, setAgentAllTools] = useState<{ name: string; description: string }[]>([]);
  const [agentBusy, setAgentBusy] = useState(false);
  const [agentMsg, setAgentMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  // 展开某个 Agent 的编辑区时，把该卡滚动到可视区（弹窗唯一滚动层内就近显示）
  useEffect(() => {
    if (!editingAgent || !bodyRef.current) return;
    const el = bodyRef.current.querySelector(`[data-agent-id="${editingAgent}"]`);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [editingAgent]);
  const [agentDrafts, setAgentDrafts] = useState<Record<string, {
    tools: string[];
    useAll: boolean;
    model?: string;
    icon?: string;
    domains?: Record<string, "allow" | "deny" | "ask"> | null;
    extraTools?: string[];
  }>>({});
  const [newAgentForm, setNewAgentForm] = useState({ name: "", description: "", prompt: "",
    mode: "subagent" as "primary" | "subagent", model: "", icon: "" });

  // 设置弹窗滚动容器：所有 tab 面板同格叠加渲染后，弹窗高度固定为最高面板；
  // 切 tab 时把内部滚动复位到顶部，避免停留在上个 tab 的滚动位置。
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [activeTab]);

  // Agent 权限「高级微调」折叠容器：点「自定义」档位时自动展开
  const advRef = useRef<HTMLDetailsElement>(null);

  const refreshSkills = useCallback(() => {
    api.skills()
      .then((r) => { setSkills(r.skills); setSkillMsg(null); })
      .catch((e) => { setSkills([]); setSkillMsg({ ok: false, text: `技能列表加载失败：${(e as Error).message}` }); });
  }, []);

  const refreshPlugins = useCallback(() => {
    Promise.all([
      api.plugins(),
      api.pluginsBuiltin(),
    ]).then(([u, b]) => {
      setPlugins(u.plugins);
      setBuiltinPlugins(b.plugins);
    }).catch((e) => {
      setPlugins([]); setBuiltinPlugins([]);
      setPluginMsg({ ok: false, text: `插件列表加载失败：${(e as Error).message}（可点下方"重试加载"）` });
    });
  }, []);

  const fetchCommunity = useCallback(async (url?: string) => {
    setCommunityBusy(true);
    try {
      const m = await api.pluginsCommunity(url);
      setCommunity(m);
    } catch (err) {
      setPluginMsg({ ok: false, text: `拉取社区清单失败: ${(err as Error).message}` });
    } finally {
      setCommunityBusy(false);
    }
  }, []);

  // 社区发现过滤：只显示「比当前生效版本新的更新」和「尚未安装的新插件」；
  // 已是最新（或本地版更新）的隐藏，避免与已安装区重复
  const communityUpdates = useMemo(() => {
    const updates: { cp: CommunityManifest["plugins"][number]; currentVer: string; isLocal: boolean }[] = [];
    const fresh: CommunityManifest["plugins"][number][] = [];
    if (community) {
      for (const cp of community.plugins) {
        const local = plugins.find((p) => p.name === cp.name);
        const builtin = builtinPlugins.find((b) => b.name === cp.name);
        const currentVer = local?.version || builtin?.version || "";
        if (!currentVer) {
          fresh.push(cp);
        } else if (verCompare(cp.version, currentVer) > 0) {
          updates.push({ cp, currentVer, isLocal: !!local });
        }
      }
    }
    return { updates, fresh };
  }, [community, plugins, builtinPlugins]);

  // 社区插件安装源 URL（manifest.path → GitHub 子目录）；无源返回 ""
  const communitySrc = useCallback((name: string) => {
    const cp = community?.plugins.find((p) => p.name === name);
    return cp?.path ? `https://github.com/laynepeng/lite-work-plugins/tree/main/${cp.path}` : "";
  }, [community]);

  // 社区协作模式清单（kind === "collab"）：与其他插件同一版本对比语义
  // —— 内置/本地已装同版本隐藏，社区新版显示「更新」，完全未装显示「安装」。
  // （7 个协作模式已内置随主程序发布，社区包用于独立升级覆盖）
  const communityCollabModes = useMemo(() => {
    const updates: { cp: CommunityManifest["plugins"][number]; currentVer: string; isLocal: boolean }[] = [];
    const fresh: CommunityManifest["plugins"][number][] = [];
    if (community) {
      for (const cp of community.plugins) {
        if (cp.kind !== "collab") continue;
        // 生效版本：本地覆盖版（/api/plugins）> 内置版（/api/plugins/builtin）
        const pkgName = cp.name;
        const local = plugins.find((p) => p.name === pkgName);
        const builtin = builtinPlugins.find((b) => b.name === pkgName);
        const currentVer = local?.version || builtin?.version || "";
        if (!currentVer) {
          fresh.push(cp);
        } else if (verCompare(cp.version, currentVer) > 0) {
          updates.push({ cp, currentVer, isLocal: !!local });
        }
      }
    }
    return { updates, fresh };
  }, [community, plugins, builtinPlugins]);

  // 后台安装任务：轮询进度快照直到终态（done / cancelled 正常返回，error 抛出）。
  // paused / cancelling 是中间态：继续轮询，让用户看到「已暂停 / 取消中…」的实时反馈
  const pollInstallJob = useCallback(async (jobId: string): Promise<InstallJobStatus> => {
    for (;;) {
      const s = await api.installJob(jobId);
      setInstallJob(s);
      if (s.status === "done") return s;
      if (s.status === "cancelled") return s;
      if (s.status === "error") throw new Error(s.error || "安装失败");
      await new Promise((r) => setTimeout(r, 400));
    }
  }, []);

  const runInstallJob = useCallback(async (
    kind: "plugin" | "skill",
    payload: InstallPluginPayload | InstallSkillPayload,
  ): Promise<InstallJobStatus> => {
    setInstallJob({
      id: "", kind, steps: [], status: "running", step: 0, message: "准备中…",
      files_done: 0, files_total: 0, bytes_done: 0, bytes_total: 0, percent: 0, error: "",
    });
    const { job_id } = kind === "plugin"
      ? await api.startInstallPlugin(payload as InstallPluginPayload)
      : await api.startInstallSkill(payload as InstallSkillPayload);
    try {
      const s = await pollInstallJob(job_id);
      // 终态短暂展示结果（全绿 ✓ / 已取消）后自动收起——技能安装不重启 Core，
      // 卡片不会因页面刷新而消失，必须显式清理；id 守卫避免误清新任务
      if (s.status === "done" || s.status === "cancelled") {
        setTimeout(() => setInstallJob((cur) => (cur && cur.id === s.id ? null : cur)), 2500);
      }
      return s;
    } catch (e) {
      // 失败也收起（错误文本已由 pluginMsg/skillMsg 展示），避免卡片永久滞留
      setTimeout(() => setInstallJob((cur) => (cur && cur.id === job_id ? null : cur)), 6000);
      throw e;
    }
  }, [pollInstallJob]);

  /** 安装任务结果 → 用户可读文本；cancelled 返回中性提示（result 为空，不拼空名字） */
  const jobDoneText = useCallback((job: InstallJobStatus, okPrefix: string): string => {
    if (job.status === "cancelled") return "已取消安装，下载缓存已清理";
    const names = (job.result as { name: string }[] | undefined)?.map((s) => s.name).join(", ") ?? "";
    return `${okPrefix}: ${names}`;
  }, []);

  /** 安装任务控制：暂停 / 继续 / 取消（取消会清理下载缓存并收口 cancelled 终态） */
  const controlInstallJob = useCallback((action: "pause" | "resume" | "cancel") => {
    const id = installJob?.id;
    if (!id) return;
    void api.installJobControl(id, action).catch(() => {});
  }, [installJob]);

  const installCollabMode = useCallback(async (name: string, version?: string) => {
    const src = communitySrc(name);
    if (!src) return;
    setCollabBusy(name);
    setCollabMsg(null);
    try {
      await runInstallJob("plugin", { source: src, name: undefined, overwrite: true, version });
      // 安装后立即拉取新模式列表并自动选中新装的模式（本地覆盖版 source=plugin）
      const r = await api.collabModes();
      setCollabModes(r.modes);
      const freshMode = r.modes.find((m) => m.source === "plugin" && m.name === name.replace(/^collab-/, ""));
      if (freshMode) setCollabPolicy(freshMode.name);
      setCollabMsg({ ok: true, text: `已安装协作模式「${name}」${freshMode ? "并已选中（记得保存）" : ""}` });
      refreshPlugins();
    } catch (e) {
      setCollabMsg({ ok: false, text: `安装失败: ${(e as Error).message}` });
    } finally {
      setCollabBusy(null);
    }
  }, [communitySrc, refreshPlugins, runInstallJob]);

  // 社区技能过滤：只显示「未安装」和「已安装但社区有更新版」的
  // （更新检测依赖 SKILL.md frontmatter 的 version 字段，社区技能补上后自动生效）
  const communitySkillsView = useMemo(() => {
    const updates: { cs: CommunityManifest["skills"][number]; currentVer: string }[] = [];
    const fresh: CommunityManifest["skills"][number][] = [];
    if (community) {
      for (const cs of community.skills) {
        const installed = skills.find((s) => s.name === cs.name);
        if (!installed) {
          fresh.push(cs);
        } else if (cs.version && installed.version && verCompare(cs.version, installed.version) > 0) {
          updates.push({ cs, currentVer: installed.version });
        }
      }
    }
    return { updates, fresh };
  }, [community, skills]);

  // 已安装插件统一视图：内置 + 本地用户版合并。
  // 版本感知覆盖：本地版 >= 内置版才生效（effectiveVer = 本地）；本地旧版被
  // 内置版旁路（effectiveVer = 内置，标记 staleLocal 供清理提示）——装新版
  // lite-work 后内置即为最新，无需再手动更新一遍社区插件。
  const installedView = useMemo(() => {
    const userByName = new Map(plugins.map((p) => [p.name, p]));
    const updateByName = new Map(communityUpdates.updates.map((u) => [u.cp.name, u.cp.version]));
    const items: Array<{
      name: string;
      description: string;
      tools: string[];
      removedTools?: string[];
      effectiveVer: string;
      builtinVer?: string;
      source?: string;
      isLocal: boolean;
      /** 本地旧版被内置版旁路（可删除本地旧版） */
      staleLocal?: boolean;
      /** staleLocal 时本地旧版的版本号 */
      localStaleVer?: string;
      updateTo?: string;
      kind?: "tool" | "collab";
      /** 插件加载失败原因（透传自后端列表项） */
      error?: string;
      /** 通用插件 UI 协议：设置项/面板声明（透传自后端列表项） */
      contributes?: PluginInfo["contributes"];
      /** 插件自述运行状态（「未启动 + 原因」；缺省 = 不声明） */
      status?: PluginInfo["status"];
    }> = builtinPlugins.map((bp) => {
      const u = userByName.get(bp.name);
      // 后端版本感知裁决：stale_local = 本地存在但落后 → 内置生效
      const stale = !!bp.stale_local;
      return {
        name: bp.name,
        description: (!stale && u?.description) || bp.description,
        tools: (!stale && u) ? u.tools : bp.tools,
        removedTools: !stale ? u?.removed_tools : undefined,
        effectiveVer: stale ? bp.version : (u?.version || bp.version),
        error: u?.error || "",
        builtinVer: bp.version,
        source: u?.source,
        isLocal: !!u && !stale,
        staleLocal: stale,
        localStaleVer: bp.local_version,
        updateTo: updateByName.get(bp.name),
        kind: u?.kind || bp.kind,
        contributes: u?.contributes,
        status: u?.status,
      };
    });
    // 纯本地插件（无内置对应）
    for (const p of plugins) {
      if (!builtinPlugins.some((b) => b.name === p.name)) {
        items.push({
          name: p.name,
          description: p.description,
          tools: p.tools,
          removedTools: p.removed_tools,
          effectiveVer: p.version || "—",
          source: p.source,
          isLocal: true,
          updateTo: updateByName.get(p.name),
          kind: p.kind,
          contributes: p.contributes,
          status: p.status,
        });
      }
    }
    return items;
  }, [plugins, builtinPlugins, communityUpdates]);

  const refreshAgents = useCallback(async () => {
    try {
      const r = await api.agentsTools();
      setAgents(Object.values(r.agents));
      setAgentAllTools(r.tools);
      // 初始化草稿（首次进入时）
      setAgentDrafts((prev) => {
        const next = { ...prev };
        for (const a of Object.values(r.agents)) {
          if (!next[a.id]) {
            const t = a.tools;
            next[a.id] = {
              tools: Array.isArray(t) ? t : r.tools.map((x) => x.name),
              useAll: !Array.isArray(t),
              model: a.model || "",
              icon: a.icon || "",
              // UI 直接读写完整域对象：未配置时展开为后端默认（所见即所得）；
              // 保存时整对象提交（用户改过任一域即持久化完整域配置）
              domains: a.domains ? { ...a.domains } : { ...AGENT_DEFAULT_DOMAINS },
              extraTools: a.extra_tools ?? [],
            };
          }
        }
        return next;
      });
    } catch (err) {
      setAgentMsg({ ok: false, text: `加载 Agents 失败: ${(err as Error).message}` });
    }
  }, []);

  useEffect(() => {
    refreshSkills();
    refreshPlugins();
    refreshAgents();
    // 定价数据源状态（上下文窗口 / 计费单价的来源）
    api.pricingStatus().then(setPricing).catch(() => setPricing(null));
    // 拉取技能权限规则（config.json 的 skill_permissions）与综合设置项
    api.config().then((c) => {
      const rules = c.skill_permissions || {};
      setPermRules(Object.entries(rules).map(([pattern, action]) => ({
        pattern, action: (action as "allow" | "deny" | "ask") || "allow",
      })));
      setPermDirty(false);
      if (typeof c.max_zip_size_mb === "number" && c.max_zip_size_mb > 0) {
        setMaxZipSize(c.max_zip_size_mb);
      }
      // 价格检查过期窗口（0 也要回显——它就是「永不过期」）
      if (typeof c.pricing_check_ttl_days === "number" && c.pricing_check_ttl_days >= 0) {
        setPricingTtlDays(c.pricing_check_ttl_days);
      }
      if (c.skill_trigger_mode === "substring" || c.skill_trigger_mode === "advanced") {
        setTriggerMode(c.skill_trigger_mode);
      }
      // 网络与代理（出网分流）
      if (c.proxy && typeof c.proxy === "object") {
        setProxyEnabled(!!c.proxy.enabled);
        setProxyUrl(typeof c.proxy.url === "string" ? c.proxy.url : "");
        setProxyScopes(Array.isArray(c.proxy.scope)
          ? c.proxy.scope.filter((s: unknown): s is string => typeof s === "string")
          : ["llm", "webfetch"]);
        setProxyBypass(Array.isArray(c.proxy.bypass) ? c.proxy.bypass.join(", ") : "");
        setProxySslVerify(c.proxy.ssl_verify !== false);
      }
      // 系统代理检测（未保存过代理时预填显示——「已有代理直接显示，控制范围即可」）
      if (!c.proxy || !c.proxy.url) {
        api.detectProxy().then((d) => {
          if (d && d.url) {
            setSystemProxy(d);
            setProxyUrl(d.url);
          }
        }).catch(() => {});
      }
      if (typeof c.tool_timeout === "number" && c.tool_timeout > 0) setToolTimeout(c.tool_timeout);
      if (typeof c.llm_timeout === "number" && c.llm_timeout > 0) setLlmTimeout(c.llm_timeout);
      if (typeof c.subagent_timeout === "number" && c.subagent_timeout > 0) setSubagentTimeout(c.subagent_timeout);
      if (typeof c.max_steps === "number" && c.max_steps > 0) setMaxSteps(c.max_steps);
      // 聊天区折叠阈值
      if (typeof c.chat_fold_turns === "number" && c.chat_fold_turns > 0) setFoldTurns(c.chat_fold_turns);
      if (typeof c.chat_fold_messages === "number" && c.chat_fold_messages > 0) setFoldMessages(c.chat_fold_messages);
      // 证据收据 reducer（opt-in 小模型）
      if (typeof c.reducer_model === "string") setReducerModel(c.reducer_model);
      if (typeof c.reducer_provider === "string") setReducerProvider(c.reducer_provider);
      // 多智能体配置
      if (typeof c.max_parallel_agents === "number" && c.max_parallel_agents > 0) setMaParallel(c.max_parallel_agents);
      if (typeof c.agent_total_limit === "number" && c.agent_total_limit > 0) setMaTotal(c.agent_total_limit);
      if (typeof c.agent_max_steps === "number" && c.agent_max_steps > 0) setMaSteps(c.agent_max_steps);
      if (typeof c.agent_max_steps_cap === "number" && c.agent_max_steps_cap > 0) setMaStepsCap(c.agent_max_steps_cap);
      if (typeof c.agent_spawn_depth === "number" && c.agent_spawn_depth > 0) setMaDepth(c.agent_spawn_depth);
      if (typeof c.agent_message_max_chars === "number" && c.agent_message_max_chars > 0) setMaMsgChars(c.agent_message_max_chars);
      if (typeof c.agent_meeting_rounds === "number" && c.agent_meeting_rounds > 0) setMaMeetingRounds(c.agent_meeting_rounds);
      if (c.agent_collab_mode === "proactive") setMaCollabMode("proactive");
      if (typeof c.agent_ledger_interval === "number" && c.agent_ledger_interval > 0) setMaLedgerInterval(c.agent_ledger_interval);
      if (typeof c.agent_persist_max === "number" && c.agent_persist_max > 0) setMaPersistMax(c.agent_persist_max);
      if (typeof c.collab_policy === "string" && c.collab_policy) setCollabPolicy(c.collab_policy);
      // 效率与诊断机制（默认值与后端 DEFAULT_CONFIG 对齐）
      if (typeof c.observation_pack === "boolean") setObservationPack(c.observation_pack);
      if (typeof c.compaction_economics === "boolean") setCompactionEconomics(c.compaction_economics);
      if (typeof c.tool_metrics === "boolean") setToolMetrics(c.tool_metrics);
      if (typeof c.trajectory_enabled === "boolean") setTrajectoryEnabled(c.trajectory_enabled);
      if (c.completion_gate === "off" || c.completion_gate === "advisory" || c.completion_gate === "enforced") {
        setCompletionGate(c.completion_gate);
      }
      if (typeof c.completion_gate_retries === "number" && c.completion_gate_retries >= 0) setGateRetries(c.completion_gate_retries);
      if (c.parallel_tool_calls === "auto" || c.parallel_tool_calls === "always" || c.parallel_tool_calls === "never") {
        setParallelToolCalls(c.parallel_tool_calls);
      }
      if (typeof c.llm_retries === "number" && c.llm_retries >= 0) setLlmRetries(c.llm_retries);
      if (typeof c.llm_idle_timeout === "number" && c.llm_idle_timeout > 0) setLlmIdleTimeout(c.llm_idle_timeout);
      // Token 预算与上下文压缩保留轮数（0 不回显——都是有效值域之外）
      if (typeof c.token_budget === "number" && c.token_budget > 0) setTokenBudget(c.token_budget);
      if (typeof c.context_full_turns === "number" && c.context_full_turns > 0) setContextFullTurns(c.context_full_turns);
      // 安全与审批
      if (typeof c.auto_approve === "boolean") setAutoApprove(c.auto_approve);
      if (typeof c.approval_timeout === "number" && c.approval_timeout > 0) setApprovalTimeout(c.approval_timeout);
      // 自定义协作配方
      if (typeof c.collab_recipe === "string") setCollabRecipe(c.collab_recipe);
    }).catch(() => { /* 配置拉取失败不阻塞技能页 */ });
  }, [refreshSkills]);

  const refreshCollabModes = useCallback(() => {
    api.collabModes().then((r) => setCollabModes(r.modes)).catch(() => setCollabModes([]));
  }, []);

  useEffect(() => { refreshCollabModes(); }, [refreshCollabModes]);

  const savePermRules = useCallback(async () => {
    const rules: Record<string, "allow" | "deny" | "ask"> = {};
    for (const r of permRules) {
      const p = r.pattern.trim().toLowerCase();
      if (p) rules[p] = r.action;
    }
    await api.updateConfig({ skill_permissions: rules });
    setPermRules(Object.entries(rules).map(([pattern, action]) => ({ pattern, action })));
    setPermDirty(false);
    setSkillMsg({ ok: true, text: "技能权限规则已保存并即时生效" });
    refreshSkills();
  }, [permRules, refreshSkills]);

  // ------------------------------------------------------------ Skills 操作

  const skillAction = useCallback(async (fn: () => Promise<string>) => {
    setSkillBusy(true);
    setSkillMsg(null);
    try {
      const text = await fn();
      setSkillMsg({ ok: true, text });
      refreshSkills();
    } catch (e) {
      setSkillMsg({ ok: false, text: (e as Error).message });
    } finally {
      setSkillBusy(false);
    }
  }, [refreshSkills]);

  const handleImport = (source?: string, zipBase64?: string) => {
    const scope = window.prompt("导入到哪个范围？输入 workspace（需已打开项目）或 user", "workspace");
    if (!scope) return;
    void skillAction(async () => {
      const job = await runInstallJob("skill", { source, zip_base64: zipBase64, scope, name: undefined });
      if (job.status === "cancelled") return jobDoneText(job, "已导入");
      const skills = (job.result as (import("../types").SkillInfo & { deps?: import("../types").SkillDepsReport })[]) ?? [];
      const names = skills.map((s) => s.name).join(", ");
      const depsLines: string[] = [];
      for (const s of skills) {
        if (!s.deps) continue;
        const parts: string[] = [];
        if (s.deps.pip) parts.push(s.deps.pip.ok ? "pip ✅" : "pip ❌");
        if (s.deps.npm) parts.push(s.deps.npm.ok ? "npm ✅" : "npm ❌");
        if (s.deps.env) parts.push("env ✅");
        if (parts.length) depsLines.push(`${s.name}: ${parts.join(", ")}`);
      }
      const msg = depsLines.length ? `已导入 ${names}\n依赖: ${depsLines.join("；")}` : `已导入: ${names}`;
      return msg;
    });
  };

  const handleZipFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = (reader.result as string).split(",")[1] ?? "";
      handleImport(undefined, base64);
    };
    reader.readAsDataURL(file);
  };

  // Plugins 管理（Cordis 插件：~/.lite-work/plugins/ 自动发现）
  const pluginAction = useCallback(async (fn: () => Promise<string>) => {
    setPluginBusy(true);
    setPluginMsg(null);
    try {
      const text = await fn();
      // Electron 本地模式：插件变更后自动重启 Core（全新进程状态，页面随之刷新）。
      // 任务运行中 / 非 Electron 环境则跳过重启——缓存失效机制保证
      // 下一个任务同样能加载新插件（litework/app.py _invalidate_plugin_cache）。
      const restart = window.liteWork?.restartCore;
      if (restart) {
        setPluginMsg({ ok: true, text: `${text}；正在重启 Core…` });
        const r = await restart();
        if (!r.ok) {
          setPluginMsg({ ok: true, text: `${text}；Core 未重启（${r.error}），改动将在下个任务生效` });
          refreshPlugins();
          void refreshAgents();
        }
        return;
      }
      setPluginMsg({ ok: true, text });
      refreshPlugins();
      // 插件工具增删会改变 Agents 页的可分配工具清单，同步刷新
      void refreshAgents();
    } catch (e) {
      setPluginMsg({ ok: false, text: (e as Error).message });
    } finally {
      setPluginBusy(false);
    }
  }, [refreshPlugins, refreshAgents]);

  const handlePluginImport = (source: string, overwrite: boolean, version?: string) => {
    void pluginAction(async () => {
      const job = await runInstallJob("plugin", { source, name: undefined, overwrite, version });
      return jobDoneText(job, "已导入");
    });
  };

  const handlePluginZip = (file: File, overwrite: boolean) => {
    const reader = new FileReader();
    reader.onload = () => {
      const base64 = (reader.result as string).split(",")[1] ?? "";
      void pluginAction(async () => {
        const job = await runInstallJob("plugin", { zip_base64: base64, name: undefined, overwrite });
        return jobDoneText(job, "已导入");
      });
    };
    reader.readAsDataURL(file);
  };

  // Agents 管理
  const saveAgent = useCallback(async (agentId: string) => {
    setAgentBusy(true);
    setAgentMsg(null);
    try {
      const draft = agentDrafts[agentId];
      if (!draft) return;
      await api.saveAgent({
        id: agentId,
        tools: draft.useAll ? null : draft.tools,
        domains: draft.domains ?? undefined,
        extra_tools: draft.extraTools?.length ? draft.extraTools : undefined,
        model: draft.model || null,
        icon: draft.icon || "",
      });
      setAgentMsg({ ok: true, text: `Agent ${agentId} 已保存` });
      setEditingAgent(null);
      void refreshAgents();
    } catch (err) {
      setAgentMsg({ ok: false, text: `保存失败: ${(err as Error).message}` });
    } finally {
      setAgentBusy(false);
    }
  }, [agentDrafts, refreshAgents]);

  // 模型选项：全部供应商 × 各自模型列表（值 "provider/model"，SubAgentRunner 路由用）
  const agentModelOptions: string[] = [];
  for (const p of providers) {
    for (const m of p.models || []) agentModelOptions.push(`${p.id}/${m}`);
  }

  const createNewAgent = useCallback(async () => {
    const { name, description, prompt } = newAgentForm;
    if (!name.trim()) { setAgentMsg({ ok: false, text: "请填写 Agent 名称" }); return; }
    setAgentBusy(true);
    setAgentMsg(null);
    try {
      await api.saveAgent({
        id: name.trim().toLowerCase().replace(/\s+/g, "-"),
        description: description.trim() || "自定义 Agent",
        system_prompt: prompt.trim(),
        tools: null,
        mode: newAgentForm.mode,
        model: newAgentForm.model || null,
        icon: newAgentForm.icon || "",
      });
      setAgentMsg({ ok: true, text: `Agent ${name} 已创建` });
      setNewAgentForm({ name: "", description: "", prompt: "", mode: "subagent", model: "", icon: "" });
      void refreshAgents();
    } catch (err) {
      setAgentMsg({ ok: false, text: `创建失败: ${(err as Error).message}` });
    } finally {
      setAgentBusy(false);
    }
  }, [newAgentForm, refreshAgents]);

  const deleteAgent = useCallback(async (agentId: string) => {
    if (!window.confirm(`确定删除 Agent「${agentId}」？`)) return;
    setAgentBusy(true);
    setAgentMsg(null);
    try {
      await api.deleteAgent(agentId);
      setAgentMsg({ ok: true, text: `Agent ${agentId} 已删除` });
      void refreshAgents();
    } catch (err) {
      setAgentMsg({ ok: false, text: `删除失败: ${(err as Error).message}` });
    } finally {
      setAgentBusy(false);
    }
  }, [refreshAgents]);
  const [mcpServers, setMcpServers] = useState<Record<string, MCPServerConfig>>({});
  const [mcpArgsText, setMcpArgsText] = useState<Record<string, string>>({});
  const [mcpStatus, setMcpStatus] = useState<MCPServerStatus[]>([]);
  const [mcpSaving, setMcpSaving] = useState(false);
  const [mcpResult, setMcpResult] = useState<string | null>(null);
  const [reasoningOpen, setReasoningOpen] = useState(false);

  // 自定义 Header 的编辑文本（每行 "Key: Value" 或 "Key=Value"），blur 时解析提交
  const [headersText, setHeadersText] = useState<Record<string, string>>({});
  // 模型列表的编辑文本（每行一个）：编辑期间保留原始文本（允许空行/回车换行），
  // blur / 保存时才解析为数组——受控数组会吃掉空行导致无法回车
  const [modelsText, setModelsText] = useState<Record<string, string>>({});

  // 拉取 LLM 配置并重置全部编辑态（初始化与保存成功后共用：
  // 保存后服务端返回最新配置，用它刷新本地 providers/editing，避免"重开设置才生效"）
  // 推理回传策略 → 表单态（初始加载与保存成功后共用）
  const hydrateReasoningReplay = useCallback((c: LLMConfig | undefined) => {
    const rr = c?.reasoning_replay;
    const mode = rr?.mode;
    setRrMode(mode === "always" || mode === "never" ? mode : "auto");
    setRrExtraPro((rr?.providers ?? []).join("\n"));
    setRrHints((rr?.model_hints ?? []).join("\n"));
    setRrExcluded((rr?.exclude_providers ?? []).join("\n"));
  }, []);

  const refreshLLM = useCallback(() => {
    setLlmLoadError("");
    Promise.all([api.llmProviders(), api.llmConfig()]).then(([p, c]) => {
      setProviders(p);
      setActiveProvider((cur) => (c.active && p.some((x) => x.id === cur) ? cur : c.active));
      const edit: Record<string, Partial<LLMProviderSettings>> = {};
      const texts: Record<string, string> = {};
      const mtexts: Record<string, string> = {};
      for (const [pid, s] of Object.entries(c.providers)) {
        edit[pid] = { ...s };
        const headers = (s as LLMProviderSettings).custom_headers || {};
        texts[pid] = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n");
        mtexts[pid] = ((s as LLMProviderSettings).models || []).join("\n");
      }
      setEditing(edit);
      setHeadersText(texts);
      setModelsText(mtexts);
      hydrateReasoningReplay(c);
      setLlmLoadError("");
    }).catch((e) => {
      setLlmLoadError(`模型配置加载失败：${(e as Error).message}`);
    });
  }, [hydrateReasoningReplay]);

  useEffect(() => {
    // 模型数据与 MCP 状态分开请求：MCP 挂了不应让"模型"页整页空白（原先同一个
    // Promise.all + 静默 catch，任一失败就让模型页 load 不出来且无任何提示）
    api.mcpStatus()
      .then((m) => {
        setMcpStatus(m.servers || []);
        const cfg: Record<string, MCPServerConfig> = {};
        for (const sv of m.servers || []) {
          cfg[sv.name] = { command: sv.command, args: sv.args, enabled: sv.enabled };
        }
        setMcpServers(cfg);
        setMcpLoadError("");
      })
      .catch((e) => setMcpLoadError(`MCP 状态加载失败：${(e as Error).message}`));

    Promise.all([api.llmProviders(), api.llmConfig()]).then(([p, c]) => {
      setProviders(p);
      setActiveProvider(c.active);
      // 初始化编辑状态
      const edit: Record<string, Partial<LLMProviderSettings>> = {};
      const texts: Record<string, string> = {};
      const mtexts: Record<string, string> = {};
      for (const [pid, s] of Object.entries(c.providers)) {
        edit[pid] = { ...s };
        const headers = (s as LLMProviderSettings).custom_headers || {};
        texts[pid] = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n");
        mtexts[pid] = (s.models || []).join("\n");
      }
      setEditing(edit);
      setHeadersText(texts);
      setModelsText(mtexts);
      hydrateReasoningReplay(c);
      setLlmLoadError("");
    }).catch((e) => {
      setLlmLoadError(`模型配置加载失败：${(e as Error).message}`);
    });
  }, [hydrateReasoningReplay]);

  // ------------------------------------------------------------ MCP 编辑

  const updateMcp = (name: string, patch: Partial<MCPServerConfig>) => {
    setMcpServers((prev) => ({ ...prev, [name]: { ...(prev[name] || { command: "" }), ...patch } }));
  };

  const addMcpServer = () => {
    const name = `server_${Date.now().toString().slice(-6)}`;
    setMcpServers((prev) => ({ ...prev, [name]: { command: "", args: [], enabled: true } }));
  };

  const removeMcpServer = (name: string) => {
    setMcpServers((prev) => {
      const copy = { ...prev };
      delete copy[name];
      return copy;
    });
  };

  const [renamingMcp, setRenamingMcp] = useState<{ from: string; value: string } | null>(null);

  const renameMcpServer = (from: string, to: string) => {
    const newName = to.trim().replace(/\s+/g, "-");
    setRenamingMcp(null);
    if (!newName || newName === from) return;
    if (newName in mcpServers) {
      window.alert(`已存在同名服务器「${newName}」`);
      return;
    }
    // 保持原有键顺序，仅替换键名（保存时全量替换重连，工具前缀 mcp_<name>_ 随之更新）
    setMcpServers((prev) => {
      const next: Record<string, MCPServerConfig> = {};
      for (const [k, v] of Object.entries(prev)) next[k === from ? newName : k] = v;
      return next;
    });
    // 参数草稿的键也要跟着迁移
    setMcpArgsText((prev) => {
      if (!(from in prev)) return prev;
      const copy = { ...prev };
      copy[newName] = copy[from];
      delete copy[from];
      return copy;
    });
  };

  const saveMcp = useCallback(async () => {
    setMcpSaving(true);
    setMcpResult(null);
    try {
      const payload: Record<string, MCPServerConfig> = {};
      for (const [name, s] of Object.entries(mcpServers)) {
        const command = (s.command || "").trim();
        if (!command) continue; // 空 command 的条目不保存
        payload[name] = {
          command,
          args: Array.isArray(s.args) ? s.args : String(s.args || "").split(/\s+/).filter(Boolean),
          enabled: s.enabled !== false,
        };
      }
      const res = await api.updateMcpServers(payload);
      setMcpStatus(res.servers || []);
      setMcpResult("已保存并重连（新任务生效，MCP 工具调用需审批）");
      onSaved();
    } catch (err) {
      setMcpResult(`保存失败: ${(err as Error).message}`);
    } finally {
      setMcpSaving(false);
    }
  }, [mcpServers, onSaved]);

  const update = (pid: string, key: string, value: string | string[] | number | boolean | null | Record<string, string>) => {
    setEditing((e) => ({ ...e, [pid]: { ...(e[pid] || {}), [key]: value } }));
  };

  // 自定义 Header 文本 → dict：每行按第一个冒号/等号切分（值可含冒号，如 URL），
  // 空行、# 注释、无分隔符的行忽略；同键后者覆盖。
  const parseHeaders = (text: string): Record<string, string> => {
    const headers: Record<string, string> = {};
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const sepIdx = Math.min(
        ...[trimmed.indexOf(":"), trimmed.indexOf("=")].filter((i) => i > 0).concat([Infinity]),
      );
      if (!Number.isFinite(sepIdx)) continue;
      const key = trimmed.slice(0, sepIdx).trim();
      const value = trimmed.slice(sepIdx + 1).trim();
      if (key && value) headers[key] = value;
    }
    return headers;
  };

  const commitHeaders = (pid: string, text: string) => {
    update(pid, "custom_headers", parseHeaders(text));
  };

  const providerMeta = providers.find((p) => p.id === activeProvider);
  const currentEdit = editing[activeProvider] || {};
  // 模型下拉候选：以编辑中的列表文本为准（未 blur 的草稿也即时生效）
  const availableModels = modelsText[activeProvider] !== undefined
    ? modelsText[activeProvider].split("\n").map((m) => m.trim()).filter(Boolean)
    : ((currentEdit.models as string[] | undefined) ?? providerMeta?.models ?? []);
  const isCustom = activeProvider.startsWith("custom_");

  // 推理强度中文标签
  const reasoningLabel = (v?: string) => {
    switch (v) {
      case "low": return "低";
      case "medium": return "中";
      case "high": return "高";
      case "max": return "最大";
      default: return "关";
    }
  };
  const reasoningSupported = providerMeta?.reasoning_supported ?? false;
  const reasoningModels = providerMeta?.reasoning_models ?? [];

  const addCustomProvider = () => {
    const id = `custom_${Date.now()}`;
    const next: LLMProviderSettings = {
      api_key: "", has_key: false, base_url: "", model: "", models: [],
      temperature: 0.2, reasoning_effort: "", name: "自定义供应商", custom_headers: {},
    };
    setProviders((prev) => [...prev, {
      id, name: next.name || id, kind: "openai", models: [], default_base_url: "",
      has_key: false, model: "",
    }]);
    setEditing((prev) => ({ ...prev, [id]: next }));
    setHeadersText((prev) => ({ ...prev, [id]: "" }));
    setModelsText((prev) => ({ ...prev, [id]: "" }));
    setActiveProvider(id);
  };

  const removeCustomProvider = () => {
    if (!isCustom) return;
    const next = providers.filter((p) => p.id !== activeProvider);
    setProviders(next);
    setEditing((prev) => { const copy = { ...prev }; delete copy[activeProvider]; return copy; });
    setActiveProvider(next[0]?.id || "deepseek");
  };

  // 组装测试连接 / 拉取模型列表所用的 overrides：未保存的编辑态优先（含未 blur 的草稿）
  const buildOverrides = useCallback((): Record<string, unknown> => {
    const overrides: Record<string, unknown> = {};
    const e = activeProvider ? editing[activeProvider] : undefined;
    if (e?.api_key && !e.api_key.includes("…") && e.api_key !== "****") overrides.api_key = e.api_key;
    if (e?.base_url) overrides.base_url = e.base_url;
    if (e?.model) overrides.model = e.model;
    if (e?.temperature) overrides.temperature = e.temperature;
    if (e?.reasoning_effort) overrides.reasoning_effort = e.reasoning_effort;
    // 带上当前编辑的自定义 Header（含未 blur 的文本框内容）
    const liveText = activeProvider ? headersText[activeProvider] : undefined;
    if (liveText !== undefined) {
      overrides.custom_headers = parseHeaders(liveText);
    } else if (e?.custom_headers !== undefined) {
      overrides.custom_headers = e.custom_headers;
    }
    return overrides;
  }, [activeProvider, editing, headersText]);

  const handleTest = useCallback(async () => {
    if (!activeProvider) return;
    setTesting(true);
    setTestResult(null);
    try {
      const overrides = buildOverrides();
      const res = await api.testLLM(activeProvider, Object.keys(overrides).length ? overrides : undefined);
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, message: (err as Error).message });
    } finally {
      setTesting(false);
    }
  }, [activeProvider, buildOverrides]);

  // 一键从供应商拉取模型列表并回填（POST /api/llm/models）
  const handleFetchModels = useCallback(async () => {
    if (!activeProvider || fetchingModels) return;
    setFetchingModels(true);
    setTestResult(null);
    try {
      const overrides = buildOverrides();
      const res = await api.llmModels(activeProvider, Object.keys(overrides).length ? overrides : undefined);
      if (res.ok && res.models.length > 0) {
        const text = res.models.join("\n");
        const cur = modelsText[activeProvider] ?? "";
        if (cur.trim() && cur.trim() !== text.trim()) {
          if (!window.confirm(`拉取到 ${res.models.length} 个模型，覆盖当前已填写的模型列表？`)) return;
        }
        setModelsText((prev) => ({ ...prev, [activeProvider]: text }));
        update(activeProvider, "models", res.models);
        setTestResult({ ok: true, message: `已拉取 ${res.models.length} 个模型` });
      } else {
        setTestResult({ ok: false, message: `无法读取模型列表：${res.message || "供应商未返回模型"}，请手动填写` });
      }
    } catch (err) {
      setTestResult({ ok: false, message: `无法读取模型列表：${(err as Error).message}，请手动填写` });
    } finally {
      setFetchingModels(false);
    }
  }, [activeProvider, fetchingModels, buildOverrides, modelsText, update]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      const providersPayload: Record<string, Partial<LLMProviderSettings>> = {};
      for (const pid of Object.keys(editing)) {
        providersPayload[pid] = { ...editing[pid] };
        if (headersText[pid] !== undefined) {
          providersPayload[pid].custom_headers = parseHeaders(headersText[pid]);
        }
        // 模型列表以编辑文本为准（未 blur 的草稿不丢），空行/空白过滤
        if (modelsText[pid] !== undefined) {
          providersPayload[pid].models = modelsText[pid]
            .split("\n").map((m) => m.trim()).filter(Boolean);
        }
      }
      await api.updateLLMConfig(activeProvider, providersPayload);
      setTestResult({ ok: true, message: "配置已保存" });
      onSaved();
      // 用服务端返回的最新配置刷新本地编辑态与供应商列表：
      // 修复"保存后供应商名不更新、需重开设置"的问题
      refreshLLM();
    } catch (err) {
      setTestResult({ ok: false, message: (err as Error).message });
    } finally {
      setSaving(false);
    }
  }, [activeProvider, editing, headersText, modelsText, onSaved, refreshLLM]);

  // 一键清理孤儿会话：删除所有关联项目目录已不存在的会话
  const handleCleanup = useCallback(async () => {
    if (!window.confirm("将删除所有关联项目目录已不存在的会话，删除后无法恢复。确认继续？")) return;
    setCleaning(true);
    setCleanResult(null);
    try {
      const res = await api.cleanupSessions();
      setCleanResult({ ok: true, text: `已清理 ${res.deleted} 个无法关联项目的会话` });
      onSaved();
    } catch (err) {
      setCleanResult({ ok: false, text: `清理失败: ${(err as Error).message}` });
    } finally {
      setCleaning(false);
    }
  }, [onSaved]);

  // 手动同步：**逐源**执行（models.dev → 定价插件的各官方源），每步完成即回显
  // 状态——同步过程本身就是要呈现的信息（哪一步成功/失败、索引了多少模型）。
  // 不自动联网：过期时这里显示「建议同步」，由用户点按钮触发。
  const syncModelMeta = useCallback(async () => {
    if (syncBusy) return;
    setSyncResults({});
    const provider = pricing?.provider ?? null;
    const steps: string[] = ["models_dev", ...((pricing?.sources ?? []).map((s) => s.id))];
    let anyOk = false;
    for (const source of steps) {
      setSyncBusy(source);
      try {
        const res = await api.syncPricing(source);
        if (res.ok) {
          anyOk = true;
          const n = res.models ?? 0;
          const ms = res.elapsed_ms != null ? ` · ${res.elapsed_ms}ms` : "";
          setSyncResults((prev) => ({ ...prev, [source]: { ok: true, text: `已更新 ${n} 个模型${ms}` } }));
        } else {
          setSyncResults((prev) => ({ ...prev, [source]: { ok: false, text: res.error || "同步失败" } }));
        }
        // 每步完成都刷新整页状态（成功后该源立即变为「已缓存」）
        api.pricingStatus().then(setPricing).catch(() => {});
      } catch (err) {
        setSyncResults((prev) => ({ ...prev, [source]: { ok: false, text: (err as Error).message } }));
      }
    }
    setSyncBusy(null);
    if (anyOk) onSaved();
  }, [onSaved, pricing, syncBusy]);

  // 保存 zip 大小上限
  const saveZipSize = useCallback(async () => {
    setZipSaved(false);
    try {
      await api.updateConfig({ max_zip_size_mb: maxZipSize });
      setZipSaved(true);
      setTimeout(() => setZipSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [maxZipSize, onSaved]);

  // 保存「价格检查过期」窗口（天；0 = 永不过期）。
  // 判定在主程序侧（插件源与 models.dev 共用），所以保存后重拉一次状态，
  // 让上方的「建议同步」标签按新窗口立刻刷新（不用等下次打开设置页）。
  const savePricingTtl = useCallback(async () => {
    setTtlSaved(false);
    try {
      await api.updateConfig({
        pricing_check_ttl_days: Math.max(0, Math.floor(Number(pricingTtlDays) || 0)),
      });
      setTtlSaved(true);
      setTimeout(() => setTtlSaved(false), 2000);
      api.pricingStatus().then(setPricing).catch(() => {});
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [pricingTtlDays, onSaved]);

  // —— 网络与代理 ——
  /** 前端轻量归一化（与 core/proxy.py 同规则）：常见写法 → 标准代理 URL。
   *  识别失败返回 null（黄框提示，不让用户保存一个坏地址）。
   *  凭据特殊字符（# @ : 等密码常见字符）percent-encode——# 是 URL fragment
   *  分隔符，不编码 httpx 会拆成 host=user/port=pass 直接不可用。 */
  const normalizeProxy = useCallback((raw: string): string | null => {
    const s = raw.trim();
    if (!s) return null;
    // user:pass 段安全编码（幂等）：先 decodeURIComponent 一次再 encode——
    // 用户填 #（原始）或 %23（已编码）输出恒一致；与后端 proxy.py 同规则。
    // 分隔 username/password 的第一个冒号保留（userinfo 语法位）。
    const encCred = (cred: string): string => {
      const one = (seg: string): string => {
        try {
          return encodeURIComponent(decodeURIComponent(seg));
        } catch {
          return encodeURIComponent(seg); // 非法编码序列（孤立的 %）：按原始编码
        }
      };
      const i = cred.indexOf(":");
      if (i < 0) return one(cred);
      return `${one(cred.slice(0, i))}:${one(cred.slice(i + 1))}`;
    };
    if (/^(https?|socks[45]h?):\/\//i.test(s)) {
      // 手工拆凭据（最后 1 个 @ 是 userinfo/host 边界）：URL 解析会按 # 截断
      // 密码（如 http://user:pass#word@host 的 password 只剩 pass），不能依赖
      const schemeEnd = s.indexOf("://") + 3;
      const afterScheme = s.slice(schemeEnd);
      const at = afterScheme.lastIndexOf("@");
      if (at > 0) {
        const rawCred = afterScheme.slice(0, at);
        const hostSeg = afterScheme.slice(at + 1).replace(/[/#?].*$/, "");
        if (!/^[\w.\-]+(:\d+)?$/.test(hostSeg)) return null;
        return `${s.slice(0, schemeEnd)}${encCred(rawCred)}@${hostSeg}`;
      }
      try {
        const u = new URL(s);
        return u.hostname ? s : null;
      } catch {
        return null;
      }
    }
    if (s.includes("@")) {
      const at = s.indexOf("@");
      const cred = s.slice(0, at);
      const rest = s.slice(at + 1).trim();
      if (/^(https?|socks[45]h?):\/\//i.test(rest)) {
        // 凭据在前、协议在后：重排 + 编码
        try {
          const u = new URL(rest);
          if (!u.hostname) return null;
          return `${u.protocol}//${encCred(cred)}@${u.host}`;
        } catch {
          return null;
        }
      }
      if (/^[\w.\-]+:\d+$/.test(rest)) return `http://${encCred(cred)}@${rest}`;
      return null;
    }
    if (/^[\w.\-]+:\d+$/.test(s)) return `http://${s}`;
    return null;
  }, []);

  /** 代理地址识别回显：绿=已识别（显示归一化结果）/ 黄=格式无法识别 */
  const proxyRecognized = useMemo(
    () => (proxyUrl.trim() ? normalizeProxy(proxyUrl) : null),
    [proxyUrl, normalizeProxy],
  );

  const saveProxy = useCallback(async () => {
    const url = normalizeProxy(proxyUrl);
    if (proxyEnabled && !url) {
      window.alert("代理地址格式无法识别，请检查（支持 http(s)://、socks5://、user:pass@host:port 等写法）");
      return;
    }
    try {
      await api.updateConfig({
        proxy: {
          enabled: proxyEnabled,
          url: url ?? proxyUrl.trim(),
          scope: proxyScopes,
          bypass: proxyBypass.split(/[,，\s]+/).map((h) => h.trim()).filter(Boolean),
          ssl_verify: proxySslVerify,
        },
      });
      setProxySaved(true);
      setTimeout(() => setProxySaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [proxyEnabled, proxyUrl, proxyScopes, proxyBypass, proxySslVerify, normalizeProxy, onSaved]);

  // 保存 triggers 匹配模式
  const saveTriggerMode = useCallback(async () => {
    setTriggerModeSaved(false);
    try {
      await api.updateConfig({ skill_trigger_mode: triggerMode });
      setTriggerModeSaved(true);
      setTimeout(() => setTriggerModeSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [triggerMode, onSaved]);

  // 保存聊天区折叠阈值
  const saveFoldConfig = useCallback(async () => {
    setFoldSaved(false);
    try {
      await api.updateConfig({
        chat_fold_turns: Math.max(50, foldTurns),
        chat_fold_messages: Math.max(100, foldMessages),
      });
      setFoldSaved(true);
      setTimeout(() => setFoldSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [foldTurns, foldMessages, onSaved]);

  const saveTimeoutConfig = useCallback(async () => {
    setTimeoutSaved(false);
    try {
      await api.updateConfig({
        tool_timeout: toolTimeout,
        llm_timeout: llmTimeout,
        llm_idle_timeout: llmIdleTimeout,
        llm_retries: llmRetries,
        subagent_timeout: subagentTimeout,
        max_steps: maxSteps,
        token_budget: tokenBudget,
        context_full_turns: contextFullTurns,
      });
      setTimeoutSaved(true);
      setTimeout(() => setTimeoutSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [toolTimeout, llmTimeout, llmIdleTimeout, llmRetries, subagentTimeout, maxSteps,
      tokenBudget, contextFullTurns, onSaved]);

  // 安全与审批保存（auto_approve 高危：默认关，开启 = 所有工具调用不再弹审批卡）
  const saveApprovalConfig = useCallback(async () => {
    setApprovalSaved(false);
    try {
      await api.updateConfig({
        auto_approve: autoApprove,
        approval_timeout: Math.max(60, approvalTimeout),
      });
      setApprovalSaved(true);
      setTimeout(() => setApprovalSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [autoApprove, approvalTimeout, onSaved]);

  // 效率与诊断机制保存（AgentLoop 每任务重建 → 对正在运行的任务不生效，下一个任务生效）
  const saveMechConfig = useCallback(async () => {
    setMechSaved(false);
    try {
      await api.updateConfig({
        observation_pack: observationPack,
        compaction_economics: compactionEconomics,
        tool_metrics: toolMetrics,
        trajectory_enabled: trajectoryEnabled,
        completion_gate: completionGate,
        completion_gate_retries: Math.max(0, gateRetries),
        parallel_tool_calls: parallelToolCalls,
      });
      setMechSaved(true);
      setTimeout(() => setMechSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [observationPack, compactionEconomics, toolMetrics, trajectoryEnabled,
      completionGate, gateRetries, parallelToolCalls, onSaved]);

  // 推理回传策略保存（走 LLM 专用通道，不动 providers；下个请求即生效）
  const saveReasoningReplay = useCallback(async () => {
    setRrSaved(false);
    const toList = (v: string) =>
      v.split("\n").map((x) => x.trim()).filter(Boolean);
    try {
      // 不传 providers：后端把「providers 非 None」当完整列表，传 {} 会清空自定义供应商
      await api.updateLLMConfig(activeProvider, undefined, {
        mode: rrMode,
        providers: toList(rrExtraPro),
        model_hints: toList(rrHints),
        exclude_providers: toList(rrExcluded),
      });
      setRrSaved(true);
      setTimeout(() => setRrSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [activeProvider, rrMode, rrExtraPro, rrHints, rrExcluded, onSaved]);

  // 证据收据 reducer 保存（reducer adapter 每任务在 create_loop 重建 → 下个任务生效）
  const saveReducerConfig = useCallback(async () => {
    setReducerSaved(false);
    try {
      await api.updateConfig({
        reducer_model: reducerModel.trim(),
        reducer_provider: reducerProvider.trim(),
      });
      setReducerSaved(true);
      setTimeout(() => setReducerSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [reducerModel, reducerProvider, onSaved]);

  // 多智能体配置保存（限额与行为，立即生效于下一个任务）
  const saveMaConfig = useCallback(async () => {
    setMaSaved(false);
    try {
      await api.updateConfig({
        max_parallel_agents: maParallel,
        agent_total_limit: maTotal,
        agent_max_steps: maSteps,
        agent_max_steps_cap: maStepsCap,
        agent_spawn_depth: maDepth,
        agent_message_max_chars: maMsgChars,
        agent_meeting_rounds: maMeetingRounds,
        agent_collab_mode: maCollabMode,
        agent_ledger_interval: maLedgerInterval,
        agent_persist_max: maPersistMax,
        collab_policy: collabPolicy,
        collab_recipe: collabRecipe.trim(),
      });
      setMaSaved(true);
      setTimeout(() => setMaSaved(false), 2000);
      onSaved();
    } catch (err) {
      window.alert(`保存失败: ${(err as Error).message}`);
    }
  }, [maParallel, maTotal, maSteps, maStepsCap, maDepth, maMsgChars, maMeetingRounds,
      maCollabMode, maLedgerInterval, maPersistMax, collabPolicy, collabRecipe, onSaved]);

  return (
      <div className="modal-overlay">
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>⚙️ 设置</h2>
          <button className="modal-close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body" ref={bodyRef}>
          <div className="settings-tabs">
            <button
              className={`settings-tab ${activeTab === "llm" ? "active" : ""}`}
              onClick={() => setActiveTab("llm")}
            >
              LLM
            </button>
            <button
              className={`settings-tab ${activeTab === "mcp" ? "active" : ""}`}
              onClick={() => setActiveTab("mcp")}
            >
              MCP Server
            </button>
            <button
              className={`settings-tab ${activeTab === "skills" ? "active" : ""}`}
              onClick={() => setActiveTab("skills")}
            >
              Skills
            </button>
            <button
              className={`settings-tab ${activeTab === "plugins" ? "active" : ""}`}
              onClick={() => setActiveTab("plugins")}
            >
              Plugins
            </button>
            <button
              className={`settings-tab ${activeTab === "agents" ? "active" : ""}`}
              onClick={() => setActiveTab("agents")}
            >
              Agents
            </button>
            <button
              className={`settings-tab ${activeTab === "general" ? "active" : ""}`}
              onClick={() => setActiveTab("general")}
            >
              综合设置
            </button>
          </div>

          <div className="settings-panels">
            <div className={`settings-tabpanel ${activeTab === "llm" ? "active" : ""}`}>
              {llmLoadError && (
                <div className="settings-load-error">
                  <span>⚠ {llmLoadError}</span>
                  <button className="btn-test" onClick={() => refreshLLM()}>重试加载</button>
                </div>
              )}
              <div className="settings-section">
                <h3>LLM 供应商</h3>
                <div className="provider-selector">
                  {providers.map((p) => (
                    <button
                      key={p.id}
                      className={`provider-btn ${p.id === activeProvider ? "active" : ""}`}
                      onClick={() => setActiveProvider(p.id)}
                    >
                      <span className="provider-name">{p.name}</span>
                      <span className={`provider-status ${p.has_key ? "configured" : "unconfigured"}`}>
                        {p.has_key ? "已配置" : "未配置"}
                      </span>
                    </button>
                  ))}
                  <button className="provider-btn" onClick={addCustomProvider}>＋ 自定义供应商</button>
                </div>
              </div>

              {providerMeta && (
                <div className="settings-section" key={activeProvider}>
                  <h3>{(isCustom ? (currentEdit.name as string) : providerMeta.name) || providerMeta.name} 配置</h3>

                  {isCustom && (
                    <div className="form-group">
                      <label>供应商名称</label>
                      <input
                        className="form-input"
                        placeholder="给这个供应商起个名字（如 智谱 / 本地 Ollama）"
                        value={(currentEdit.name as string) ?? providerMeta.name}
                        onChange={(e) => update(activeProvider, "name", e.target.value)}
                      />
                    </div>
                  )}

                  <div className="form-group">
                    <label>API Key</label>
                    <input
                      type="password"
                      className="form-input"
                      placeholder={currentEdit.has_key ? "已配置，输入新值覆盖" : "输入 API Key"}
                      value={(currentEdit.api_key as string) || ""}
                      onChange={(e) => update(activeProvider, "api_key", e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label>接口地址 (Base URL)</label>
                    <input
                      type="text"
                      className="form-input"
                      value={(currentEdit.base_url as string) || ""}
                      onChange={(e) => update(activeProvider, "base_url", e.target.value)}
                    />
                  </div>

                  <div className="form-group">
                    <label>自定义 Header（每行一个，可留空）</label>
                    <textarea
                      className="form-input"
                      rows={3}
                      placeholder={"X-Title: My App\nx-opencode-session: {conversation_id}"}
                      value={headersText[activeProvider] ?? ""}
                      onChange={(e) =>
                        setHeadersText((prev) => ({ ...prev, [activeProvider]: e.target.value }))
                      }
                      onBlur={(e) => commitHeaders(activeProvider, e.target.value)}
                    />
                    <small>
                      格式 <code>Key: Value</code> 或 <code>Key=Value</code>（按第一个分隔符切分，值可含冒号）；
                      支持任意多个，可覆盖默认 Authorization 头；<code>#</code> 开头的行忽略。
                      <br />
                      值支持模板变量，发送请求时自动替换：
                      <code>{"{session_id}"}</code> <code>{"{conversation_id}"}</code>{" "}
                      <code>{"{workspace}"}</code> <code>{"{model}"}</code> <code>{"{provider}"}</code>；
                      其中 <code>{"{conversation_id}"}</code> 会按（会话 × 供应商）自动生成稳定 ID 并持久化。
                    </small>
                  </div>

                  <div className="form-group">
                    <label>模型</label>
                    <div className="model-input-group">
                      <input
                        type="text"
                        className="form-input"
                        list={`models-${activeProvider}`}
                        placeholder="输入模型名或从列表选择"
                        value={(currentEdit.model as string) || ""}
                        onChange={(e) => update(activeProvider, "model", e.target.value)}
                      />
                      <datalist id={`models-${activeProvider}`}>
                        {availableModels.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                      <div className="reasoning-popover">
                        <button
                          className={`reasoning-trigger reasoning-effort-${(currentEdit.reasoning_effort as string) || "off"} ${!reasoningSupported ? "reasoning-unsupported" : ""}`}
                          onClick={() => setReasoningOpen(!reasoningOpen)}
                          title={
                            reasoningSupported
                              ? `推理强度: ${reasoningLabel(currentEdit.reasoning_effort)}`
                              : `当前模型可能不支持推理（列表: ${reasoningModels.join(", ") || "未知"}; 可手动尝试）`
                          }
                          type="button"
                        >
                          {reasoningLabel(currentEdit.reasoning_effort)}
                        </button>
                        {reasoningOpen && (
                          <div className="reasoning-menu">
                            <div className="reasoning-track">
                              {[
                                { value: "", label: "关闭", desc: "常规回答" },
                                { value: "low", label: "低", desc: "轻量推理" },
                                { value: "medium", label: "中", desc: "平衡速度与深度" },
                                { value: "high", label: "高", desc: "深度推理" },
                                { value: "max", label: "最大", desc: "极限推理（Token 消耗大）" },
                              ].map((item) => (
                                <button
                                  key={item.value}
                                  className={`reasoning-option ${currentEdit.reasoning_effort === item.value ? "active" : ""}`}
                                  onClick={() => {
                                    update(activeProvider, "reasoning_effort", item.value);
                                    setReasoningOpen(false);
                                  }}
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
                    </div>
                  </div>

                  <div className="form-group">
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <label style={{ marginBottom: 0 }}>该供应商的模型列表（每行一个，可添加多个）</label>
                      <button
                        type="button"
                        className="btn-test"
                        onClick={handleFetchModels}
                        disabled={fetchingModels}
                      >
                        {fetchingModels ? "拉取中…" : "⟳ 拉取模型列表"}
                      </button>
                    </div>
                    <textarea
                      className="form-input"
                      rows={Math.min(
                        6,
                        Math.max(2, (modelsText[activeProvider] ?? "").split("\n").filter(Boolean).length),
                      )}
                      placeholder={"deepseek-chat\ndeepseek-reasoner"}
                      value={modelsText[activeProvider] ?? ""}
                      onChange={(e) =>
                        setModelsText((prev) => ({ ...prev, [activeProvider]: e.target.value }))
                      }
                      onBlur={(e) => update(
                        activeProvider,
                        "models",
                        e.target.value.split("\n").map((m) => m.trim()).filter(Boolean),
                      )}
                    />
                    <small>当前上方“模型”字段是实际调用的模型，模型列表用于快速切换和保留多个模型。</small>
                  </div>

                  <div className="form-group">
                    <label>温度 (Temperature): {currentEdit.temperature ?? 0.2}</label>
                    <input
                      type="range"
                      min="0"
                      max="2"
                      step="0.1"
                      className="form-range"
                      value={currentEdit.temperature ?? 0.2}
                      onChange={(e) => update(activeProvider, "temperature", parseFloat(e.target.value))}
                    />
                  </div>

                  <div className="form-group">
                    <label>上下文长度 tokens（留空自动：models.dev 同步/内置表）</label>
                    <input
                      type="number"
                      min="1000"
                      step="1000"
                      className="form-input"
                      placeholder="如 1000000（DeepSeek V4）"
                      value={(currentEdit.context_window as number) ?? ""}
                      onChange={(e) => {
                        const v = e.target.value;
                        update(activeProvider, "context_window", v === "" ? null : parseInt(v, 10));
                      }}
                    />
                  </div>

                  <div className="form-actions">
                    <button className="btn-test" onClick={handleTest} disabled={testing}>
                      {testing ? "测试中…" : "🔄 测试连接"}
                    </button>
                    <button className="btn-save-settings" onClick={handleSave} disabled={saving}>
                      {saving ? "保存中…" : "💾 保存配置"}
                    </button>
                    {isCustom && <button className="btn-test" onClick={removeCustomProvider}>删除供应商</button>}
                  </div>

                  {testResult && (
                    <div className={`test-result ${testResult.ok ? "ok" : "error"}`}>
                      {testResult.ok ? "✅ " : "❌ "}{testResult.message}
                    </div>
                  )}
                </div>
              )}

              {/* 思考模式推理回传：DeepSeek 系要求当前轮 assistant(tool_calls) 带回
                  reasoning_content，否则 400；严格网关则相反，故按名单分流 */}
              <div className="settings-section">
                <h3>思考模式推理回传</h3>
                <p className="settings-hint" style={{ color: "var(--text-2)", fontSize: 12, marginTop: -6, marginBottom: 12 }}>
                  DeepSeek / Kimi / GLM 等思考模式下，带工具的请求要求当前轮的助手消息回带
                  <code>reasoning_content</code>，否则报
                  <code>The reasoning_content in the thinking mode must be passed back to the API</code>。
                  严格网关（Mistral / Cerebras 等）则相反——多带该字段会报 422，故按名单分流，不可全局开启。
                </p>

                <div className="form-group">
                  <label>策略</label>
                  <select
                    className="form-input"
                    data-testid="rr-mode"
                    style={{ maxWidth: 320 }}
                    value={rrMode}
                    onChange={(e) => setRrMode(e.target.value as "auto" | "always" | "never")}
                  >
                    <option value="auto">自动（按内置名单 + 模型名匹配，推荐）</option>
                    <option value="always">总是回传（所有供应商）</option>
                    <option value="never">从不回传（全部关闭）</option>
                  </select>
                  <small>
                    内置名单：DeepSeek / Kimi / GLM；模型名含 deepseek / kimi / moonshot / glm / mimo
                    的也自动命中（覆盖自定义供应商与中转网关）。
                  </small>
                </div>

                <div className="form-group">
                  <label>追加供应商 ID（每行一个，可留空）</label>
                  <textarea
                    className="form-input"
                    rows={2}
                    placeholder={"custom_1788492302820"}
                    value={rrExtraPro}
                    onChange={(e) => setRrExtraPro(e.target.value)}
                    spellCheck={false}
                  />
                  <small>给上方的自动判定补充名单外的供应商（如中转网关的 custom_* ID）。</small>
                </div>

                <div className="form-group">
                  <label>追加模型名关键词（每行一个，可留空）</label>
                  <textarea
                    className="form-input"
                    rows={2}
                    placeholder={"mimo"}
                    value={rrHints}
                    onChange={(e) => setRrHints(e.target.value)}
                    spellCheck={false}
                  />
                  <small>大小写不敏感的子串匹配；模型名命中即回传（如新出的思考模型）。</small>
                </div>

                <div className="form-group">
                  <label>排除供应商 ID（每行一个，可留空）</label>
                  <textarea
                    className="form-input"
                    rows={2}
                    placeholder={"glm"}
                    value={rrExcluded}
                    onChange={(e) => setRrExcluded(e.target.value)}
                    spellCheck={false}
                  />
                  <small>自动判定误伤严格网关时，在这里把它排除（优先于内置名单）。</small>
                </div>

                <div className="form-actions">
                  <button className="btn-save-settings" onClick={saveReasoningReplay}>
                    💾 保存
                  </button>
                  {rrSaved && <span style={{ color: "var(--green)", fontSize: 12 }}>✓ 已保存</span>}
                </div>
              </div>
            </div>
            <div className={`settings-section settings-tabpanel ${activeTab === "mcp" ? "active" : ""}`}>
              {mcpLoadError && (
                <div className="settings-load-error">
                  <span>⚠ {mcpLoadError}</span>
                </div>
              )}
              <div className="mcp-section-head">
                <h3>MCP Server（stdio）</h3>
                <button className="btn-test" onClick={addMcpServer}>＋ 添加</button>
              </div>
              <p className="mcp-hint">
                外部工具服务器通过 stdio 连接，保存后自动重连；工具以
                <code>mcp_&lt;server&gt;_&lt;tool&gt;</code> 注册，调用时会请求审批。
              </p>
              {Object.entries(mcpServers).map(([name, s]) => {
                const st = mcpStatus.find((x) => x.name === name);
                return (
                  <div className="mcp-server-card" key={name}>
                    <div className="mcp-server-row">
                      {renamingMcp?.from === name ? (
                        <>
                          <input
                            className="form-input mcp-name"
                            autoFocus
                            value={renamingMcp.value}
                            onChange={(e) => setRenamingMcp({ from: name, value: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") renameMcpServer(name, renamingMcp.value);
                              if (e.key === "Escape") setRenamingMcp(null);
                            }}
                            placeholder="新名称（作为工具前缀 mcp_<name>_）"
                          />
                          <button className="btn-test" title="确认改名" onClick={() => renameMcpServer(name, renamingMcp.value)}>✔</button>
                          <button className="btn-test mcp-remove" title="取消" onClick={() => setRenamingMcp(null)}>✕</button>
                        </>
                      ) : (
                        <>
                          <input
                            className="form-input mcp-name"
                            value={name}
                            readOnly
                            title="服务器名（点击 ✏️ 改名，保存后生效；工具前缀 mcp_<name>_ 随之更新）"
                          />
                          <button
                            className="btn-test"
                            title="重命名此服务器"
                            onClick={() => setRenamingMcp({ from: name, value: name })}
                          >
                            ✏️
                          </button>
                        </>
                      )}
                      <label className="mcp-toggle" title="禁用的服务器不连接">
                        <input
                          type="checkbox"
                          checked={s.enabled !== false}
                          onChange={(e) => updateMcp(name, { enabled: e.target.checked })}
                        />
                        启用
                      </label>
                      {st && st.connected && <span className="mcp-badge ok" title={st.tools.join(", ")}>
                        已连接 · {st.tools.length} 工具
                      </span>}
                      {st && !st.connected && st.error && <span className="mcp-badge err" title={st.error}>连接失败</span>}
                      <button className="btn-test mcp-remove" onClick={() => removeMcpServer(name)}>删除</button>
                    </div>
                    <div className="mcp-server-row">
                      <input
                        className="form-input"
                        placeholder="启动命令，如 npx / uvx / python"
                        value={s.command || ""}
                        onChange={(e) => updateMcp(name, { command: e.target.value })}
                      />
                    </div>
                    <div className="mcp-server-row">
                      <input
                        className="form-input"
                        placeholder="参数（空格分隔），如 -y @modelcontextprotocol/server-sqlite ./data.db"
                        value={mcpArgsText[name] ?? (Array.isArray(s.args) ? s.args.join(" ") : "")}
                        onChange={(e) => setMcpArgsText((prev) => ({ ...prev, [name]: e.target.value }))}
                        onBlur={(e) => updateMcp(name, {
                          args: e.target.value.split(/\s+/).filter(Boolean),
                        })}
                      />
                    </div>
                    {st && !st.connected && st.error && <div className="mcp-error-detail">{st.error}</div>}
                  </div>
                );
              })}
              {Object.keys(mcpServers).length === 0 && (
                <div className="mcp-empty">暂未配置 MCP Server</div>
              )}
              <div className="form-actions">
                <button className="btn-save-settings" onClick={saveMcp} disabled={mcpSaving}>
                  {mcpSaving ? "重连中…" : "💾 保存 MCP 配置"}
                </button>
              </div>
              {mcpResult && <div className="test-result ok">{mcpResult}</div>}
            </div>
            <div className={`settings-section settings-tabpanel ${activeTab === "skills" ? "active" : ""}`}>
              <h3>技能（Skills）</h3>
              <p className="mcp-hint">
                技能是 <code>.agents/skills/&lt;名称&gt;/SKILL.md</code>（frontmatter: name/description/triggers）。
                Agent 通过技能索引自主加载，也可用 <code>/skill &lt;名称&gt;</code> 显式注入当前任务。
                仅 <code>.agents/skills</code> 可写；<code>.claude/.opencode</code> 等第三方目录只读。
                权限规则（glob → allow/deny/ask）：<b>deny</b> 对 Agent 完全隐藏，<b>ask</b> 使用前弹确认。
              </p>

              <div className="mcp-section-head" style={{ marginTop: 6 }}>
                <span>triggers 自动匹配模式</span>
                <button className="btn-test" onClick={saveTriggerMode}>
                  {triggerModeSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <div className="skills-trigger-mode">
                <label className="mcp-toggle" style={{ marginRight: 16 }}>
                  <input
                    type="radio"
                    name="trigger-mode"
                    checked={triggerMode === "substring"}
                    onChange={() => setTriggerMode("substring")}
                  />
                  子串匹配（旧行为）
                </label>
                <label className="mcp-toggle">
                  <input
                    type="radio"
                    name="trigger-mode"
                    checked={triggerMode === "advanced"}
                    onChange={() => setTriggerMode("advanced")}
                  />
                  高级匹配（词边界 + 正则）
                </label>
              </div>
              <p className="mcp-hint">
                子串匹配：<code>review</code> 命中「reviewed」「code review」等任意包含该词的文本。
                高级匹配：普通词按词边界命中（<code>review</code> 只命中独立单词，不命中 <code>reviewed</code>），
                用 <code>/regex/</code> 包裹可写正则，如 <code>/code.?review|审计/</code>。
                开启高级匹配可显著减少无关技能的误注入，避免挤占上下文。
              </p>

              {skillMsg && <div className={`test-result ${skillMsg.ok ? "ok" : "error"}`}>{skillMsg.text}</div>}

              {/* 技能任务进度卡就近展示（导入 zip / URL / 社区更新时能看到实时反馈；
                  插件任务仍只在插件 tab 展示，避免跨 tab 重复 */}
              {installJob && installJob.kind === "skill" && (
                <InstallProgressCard job={installJob} onControl={controlInstallJob} />
              )}

              <div className="mcp-section-head">
                <span>已安装 {skills.length} 个技能</span>
                <label className="btn-test" style={{ cursor: "pointer" }}>
                  📤 导入 zip
                  <input type="file" accept=".zip" style={{ display: "none" }}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) handleZipFile(f); e.target.value = ""; }} />
                </label>
              </div>

              <div className="skills-import-row">
                <input className="form-input" placeholder="本地目录路径或 GitHub URL（https://github.com/owner/repo）"
                  id="skill-import-source" disabled={skillBusy} />
                <button className="btn-test" disabled={skillBusy}
                  onClick={() => {
                    const el = document.getElementById("skill-import-source") as HTMLInputElement | null;
                    const v = el?.value.trim();
                    if (v) handleImport(v);
                  }}>导入</button>
              </div>

              <div className="skills-create-row">
                <input className="form-input" placeholder="新技能名（kebab-case）" value={newSkill.name}
                  onChange={(e) => setNewSkill({ ...newSkill, name: e.target.value })} disabled={skillBusy} />
                <input className="form-input" placeholder="一句话描述" value={newSkill.description}
                  onChange={(e) => setNewSkill({ ...newSkill, description: e.target.value })} disabled={skillBusy} />
                <button className="btn-test" disabled={skillBusy || !newSkill.name.trim()}
                  onClick={() => void skillAction(async () => {
                    const r = await api.createSkill(newSkill.name.trim(), newSkill.description.trim() || "（未填写描述）", "workspace");
                    setNewSkill({ name: "", description: "" });
                    return `已创建 ${r.name}`;
                  })}>新建</button>
              </div>

              <div className="skills-list">
                {skills.length === 0 && <div className="mcp-empty">暂无技能。可导入 zip / 本地目录 / GitHub 仓库，或新建模板。</div>}
                {skills.map((s) => (
                  <div className="skill-item" key={`${s.scope}-${s.name}`}>
                    <div className="skill-item-main">
                      <span className="skill-item-name">{s.name}</span>
                      {s.permission === "deny" && <span className="skill-perm deny" title="权限规则 deny：对 Agent 隐藏">🚫 禁用</span>}
                      {s.permission === "ask" && <span className="skill-perm ask" title="权限规则 ask：使用前需确认">❓ 需确认</span>}
                      <span className={`skill-scope ${s.scope}`}>{s.scope === "user" ? "用户级" : "工作区"}</span>
                      {!s.writable && <span className="skill-readonly" title="第三方目录只读">只读</span>}
                      <span className="skill-item-desc" title={s.description}>{s.description || "（无描述）"}</span>
                    </div>
                    <div className="skill-item-actions">
                      <button className="btn-test" disabled={skillBusy}
                        onClick={() => void skillAction(async () => {
                          const r = await api.readSkill(s.name);
                          setSkillContent({ name: s.name, content: r.content });
                          return `已加载 ${s.name}`;
                        })}>查看</button>
                      {s.writable && (
                        <button className="btn-test" disabled={skillBusy}
                          onClick={() => setEditSkill(
                            editSkill?.name === s.name ? null : { name: s.name, scope: s.scope, description: s.description }
                          )}>
                          {editSkill?.name === s.name ? "取消" : "编辑"}
                        </button>
                      )}
                      {editSkill?.name === s.name && editSkill.scope === s.scope && (
                        <div className="skill-edit-inline" style={{ display: "inline-flex", gap: 4, marginLeft: 4 }}>
                          <input className="form-input" style={{ width: 200 }}
                            value={editSkill.description}
                            onChange={(e) => setEditSkill({ ...editSkill, description: e.target.value })} />
                          <button className="btn-test" disabled={skillBusy || !editSkill.description.trim()}
                            onClick={() => void skillAction(async () => {
                              await api.updateSkill(s.name, editSkill.description.trim(), s.scope);
                              setEditSkill(null);
                              return `已更新 ${s.name} 的描述`;
                            })}>保存</button>
                        </div>
                      )}
                      {s.writable && (
                        <button className="btn-test" disabled={skillBusy}
                          onClick={() => {
                            if (window.confirm(`确定删除技能 ${s.name}？（${s.scope === "user" ? "用户级" : "工作区"}）`)) {
                              void skillAction(async () => {
                                await api.deleteSkill(s.name, s.scope);
                                if (skillContent?.name === s.name) setSkillContent(null);
                                return `已删除 ${s.name}`;
                              });
                            }
                          }}>删除</button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {skillContent && (
                <div className="skill-viewer">
                  <div className="skill-viewer-head">
                    <span>{skillContent.name} / SKILL.md</span>
                    <button className="modal-close" onClick={() => setSkillContent(null)}>✕</button>
                  </div>
                  <pre className="skill-viewer-body">{skillContent.content}</pre>
                </div>
              )}

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>权限规则（skill_permissions，glob 模式 → 动作）</span>
                <button className="btn-test" onClick={() => void savePermRules()} disabled={!permDirty && permRules.length === 0}>
                  {permDirty ? "保存规则" : "已保存"}
                </button>
              </div>
              <p className="mcp-hint">
                按配置顺序匹配，首个命中的模式生效，未命中默认 allow。示例：<code>internal-*: deny</code>、<code>experimental-*: ask</code>。
              </p>
              <div className="skills-perm-editor">
                {permRules.map((r, i) => (
                  <div className="skills-perm-row" key={i}>
                    <input className="form-input" placeholder="模式，如 internal-*"
                      value={r.pattern}
                      onChange={(e) => {
                        const next = [...permRules];
                        next[i] = { ...r, pattern: e.target.value };
                        setPermRules(next);
                        setPermDirty(true);
                      }} />
                    <select className="form-input" value={r.action}
                      onChange={(e) => {
                        const next = [...permRules];
                        next[i] = { ...r, action: e.target.value as "allow" | "deny" | "ask" };
                        setPermRules(next);
                        setPermDirty(true);
                      }}>
                      <option value="allow">allow（允许）</option>
                      <option value="deny">deny（禁用）</option>
                      <option value="ask">ask（需确认）</option>
                    </select>
                    <button className="modal-close" title="删除规则"
                      onClick={() => { setPermRules(permRules.filter((_, j) => j !== i)); setPermDirty(true); }}>✕</button>
                  </div>
                ))}
                <button className="btn-test" style={{ marginTop: 6 }}
                  onClick={() => { setPermRules([...permRules, { pattern: "", action: "deny" }]); setPermDirty(true); }}>
                  + 添加规则
                </button>
              </div>
            </div>
            <div className={`settings-section settings-tabpanel ${activeTab === "plugins" ? "active" : ""}`}>
              <h3>插件（Plugins）</h3>
              <p className="mcp-hint">
                工具以插件形式提供：<b>内置</b>随主程序发布；社区安装 / 手动导入的为<b>本地</b>版本，
                同名时覆盖内置版（删除本地版后自动回退）。
              </p>

              {pluginMsg && (
                <div className={`test-result ${pluginMsg.ok ? "ok" : "error"}`}>
                  {pluginMsg.text}
                  {!pluginMsg.ok && (
                    <button className="btn-test" style={{ marginLeft: 8 }}
                      onClick={() => { setPluginMsg(null); refreshPlugins(); }}>
                      重试加载
                    </button>
                  )}
                </div>
              )}
              {/* 顶部进度卡只承载插件任务；技能任务就近渲染在下方社区技能区，
                  避免 kind=skill 时同屏出现两张进度卡 */}
              {installJob && installJob.kind !== "skill" && (
                <InstallProgressCard job={installJob} onControl={controlInstallJob} />
              )}

              {/* -------- 工具栏：手动导入 + 社区更新检查 -------- */}
              <div className="plugin-toolbar">
                <input className="form-input" placeholder="GitHub URL / 本地目录 / .zip 路径"
                  id="plugin-import-source" disabled={pluginBusy} />
                <button className="btn-test" disabled={pluginBusy}
                  onClick={() => {
                    const el = document.getElementById("plugin-import-source") as HTMLInputElement | null;
                    const v = el?.value.trim();
                    if (v) void handlePluginImport(v, pluginOverwrite, undefined);
                  }}>导入</button>
                <label className="btn-test" style={{ cursor: "pointer" }}>
                  📤 zip
                  <input type="file" accept=".zip" style={{ display: "none" }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handlePluginZip(f, pluginOverwrite);
                      e.target.value = "";
                    }} />
                </label>
                <label className="plugin-toolbar-toggle" title="导入同名插件时覆盖已安装的本地版">
                  <input type="checkbox" checked={pluginOverwrite}
                    onChange={(e) => setPluginOverwrite(e.target.checked)} />
                  覆盖已存在
                </label>
                <button className="btn-test" disabled={communityBusy} style={{ marginLeft: "auto" }}
                  onClick={() => void fetchCommunity()}>
                  {communityBusy ? "检查中…" : "⟳ 检查社区更新"}
                </button>
              </div>

              {/* -------- 已安装：内置 + 本地合并，显示当前生效版本 -------- */}
              <div className="mcp-section-head">
                <span>已安装（{installedView.length} 个）</span>
                {community && !communityBusy && (
                  <span className="plugin-status">
                    {communityUpdates.updates.length > 0
                      ? `${communityUpdates.updates.length} 个可更新`
                      : "✔ 全部最新"}
                  </span>
                )}
              </div>
              <div className="skills-list">
                {installedView.length === 0 && (
                  <div className="mcp-empty">尚未发现插件（异常状态，请重启应用）</div>
                )}
                {installedView.map((item) => (
                  <div className="skill-item plugin-item" key={item.name}>
                    <div className="plugin-item-body">
                      <div className="plugin-title-row">
                        <span className="skill-item-name">{item.name}</span>
                        <span className={`plugin-tag ${item.isLocal ? "local" : "builtin"}`}>
                          {item.isLocal ? "本地" : "内置"}
                        </span>
                        {item.kind === "collab" && (
                          <span className="plugin-tag collab" title="协作模式插件：在对话框协作模式选择器中使用，不注册工具">
                            🤝 协作模式
                          </span>
                        )}
                        <span className="plugin-version">v{item.effectiveVer}</span>
                        {item.error && (
                          <span className="plugin-tag error-tag" title={item.error}>⚠ 加载失败</span>
                        )}
                        {item.status?.state === "not_started" && (
                          <span className="plugin-tag" style={{ color: "var(--yellow)", borderColor: "var(--yellow)" }}
                            title={item.status.reason || ""}>未启动</span>
                        )}
                        {item.status?.state === "running" && (
                          <span className="plugin-tag" style={{ color: "var(--green)" }}>运行中</span>
                        )}
                        {item.staleLocal && (
                          <span className="plugin-upd-hint" style={{ color: "var(--yellow)" }}
                            title={`本地社区版 v${item.localStaleVer || "?"} 已落后于内置版，已自动使用内置版生效；可删除本地旧版`}>
                            ⚠ 本地 v{item.localStaleVer || "?"} 已被内置版取代
                          </span>
                        )}
                        {item.isLocal && item.builtinVer && (
                          <span className="plugin-tag builtin" title="删除本地版后回退到此版本">
                            内置 v{item.builtinVer}
                          </span>
                        )}
                        {item.updateTo && (
                          <span className="plugin-upd-hint" title="社区有新版本">→ v{item.updateTo} 可更新</span>
                        )}
                      </div>
                      <span className="plugin-desc-row" title={item.description}>{item.description}</span>
                      <div className="plugin-tools">
                        {item.tools.length > 0
                          ? <>{item.tools.slice(0, 8).map((t) => <span className="plugin-tool" key={t}>{t}</span>)}
                              {item.tools.length > 8 && <span className="plugin-tool">+{item.tools.length - 8}</span>}</>
                          : <span className="mcp-empty-inline">（未发现工具）</span>}
                        {item.removedTools && item.removedTools.length > 0 && (
                          <span className="mcp-empty-inline">移除: {item.removedTools.join(", ")}</span>
                        )}
                      </div>
                      {/* 通用插件 UI 协议：声明了 contributes.settings 的插件自动出现配置表单 */}
                      {item.contributes?.settings && item.contributes.settings.length > 0 && (
                        <div style={{ marginTop: 8 }}>
                          <button className="btn-test" disabled={pluginBusy}
                            onClick={() => void togglePluginCfg(item.name)}>
                            {pluginCfgOpen[item.name] ? "▾ 收起配置" : "▸ 配置"}
                          </button>
                          {pluginCfgOpen[item.name] && (
                            <div style={{
                              marginTop: 10, padding: "18px 20px", borderRadius: 10,
                              border: "1px solid var(--border)", background: "var(--bg-1)",
                              maxWidth: "100%",
                            }}>
                              {(pluginCfg[item.name]?.schema || []).length === 0 && (
                                <span className="mcp-empty-inline">正在读取设置项…</span>
                              )}
                              {(pluginCfg[item.name]?.schema || []).map((s: any) => {
                                const draft = pluginCfgDraft[item.name] || {};
                                const val = draft[s.key];
                                const setVal = (v: any) => setPluginCfgDraft((prev) => ({
                                  ...prev, [item.name]: { ...(prev[item.name] || {}), [s.key]: v },
                                }));
                                const type = s.secret ? "secret" : (s.type || "str");
                                return (
                                  <div key={s.key} style={{ marginBottom: 16 }}>
                                    <div style={{ fontSize: 13, color: "var(--text-0)", marginBottom: 6 }}>
                                      {s.label || s.key}
                                      <span style={{ marginLeft: 8, fontSize: 11, color: "var(--text-2)" }}>{s.key}</span>
                                    </div>
                                    {type === "boolean" ? (
                                      <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, color: "var(--text-1)" }}>
                                        <input type="checkbox" checked={Boolean(val)}
                                          onChange={(e) => setVal(e.target.checked)} />
                                        启用
                                      </label>
                                    ) : type === "action" ? (
                                      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                                        <button className="btn-test" disabled={pluginActionBusy[item.name]}
                                          onClick={() => void runPluginAction(item.name, s.key)}>
                                          {pluginActionBusy[item.name] ? "执行中…" : (s.label || s.key)}
                                        </button>
                                        {pluginActionMsg[item.name]?.key === s.key && (
                                          <span style={{
                                            fontSize: 11.5,
                                            color: pluginActionMsg[item.name]?.ok ? "var(--green)" : "var(--red)",
                                            whiteSpace: "pre-wrap", flex: 1, minWidth: 200,
                                          }}>
                                            {pluginActionMsg[item.name]?.message}
                                          </span>
                                        )}
                                      </div>
                                    ) : type === "select" ? (
                                      <select className="form-input" style={{ maxWidth: 320 }} value={String(val ?? "")}
                                        onChange={(e) => setVal(e.target.value)}>
                                        {(s.options || []).map((o: string) => <option key={o} value={o}>{o}</option>)}
                                        {/* 插件可用 placeholder 声明「空值」的语义（如「留空＝个人账号」） */}
                                        {s.placeholder && !String(val ?? "") && (
                                          <option value="">{s.placeholder}</option>
                                        )}
                                      </select>
                                    ) : type === "map" ? (
                                      <textarea className="form-input" rows={3}
                                        style={{
                                          width: "100%", fontFamily: "var(--font-mono)",
                                          fontSize: 12, lineHeight: 1.6, resize: "vertical",
                                        }}
                                        spellCheck={false}
                                        placeholder={'X-Title: My App\nx-opencode-session: {conversation_id}'}
                                        value={formatHeadersForDisplay(val)}
                                        onChange={(e) => setVal(e.target.value)} />
                                    ) : type === "number" ? (
                                      <input className="form-input" style={{ maxWidth: 200 }} type="number"
                                        value={String(val ?? "")}
                                        placeholder={s.placeholder || ""}
                                        onChange={(e) => setVal(e.target.value === "" ? "" : Number(e.target.value))} />
                                    ) : (
                                      <input className="form-input" style={{ width: "100%" }}
                                        type={type === "secret" ? "password" : "text"}
                                        value={String(val ?? "")}
                                        placeholder={type === "secret"
                                          ? (s.placeholder || "已配置（留空表示不修改）")
                                          : (s.placeholder || "")}
                                        onChange={(e) => setVal(e.target.value)} />
                                    )}
                                    {s.hint && (
                                      <div style={{ marginTop: 6, fontSize: 11.5, color: "var(--text-2)", lineHeight: 1.6 }}>
                                        {s.hint}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                              <div style={{ marginTop: 4, display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                                <button className="btn-test" disabled={pluginBusy}
                                  onClick={() => void savePluginCfg(item.name)}>保存</button>
                                <span style={{ fontSize: 11.5, color: "var(--text-2)" }}>
                                  只提交有改动的字段；密钥回显为占位符，不改动则不会被覆盖
                                </span>
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                    </div>
                    <div className="skill-item-actions">
                      {item.updateTo && (
                        <button className="btn-update" disabled={pluginBusy || communityBusy}
                          title={`更新到社区版 v${item.updateTo}`}
                          onClick={() => void handlePluginImport(communitySrc(item.name), true, item.updateTo)}>
                          更新
                        </button>
                      )}
                      {item.isLocal && (
                        <button className="btn-test" disabled={pluginBusy}
                          title={item.builtinVer ? "删除本地版，回退内置版" : "彻底删除该插件"}
                          onClick={() => void pluginAction(async () => {
                            const r = await api.deletePlugin(item.name);
                            return item.builtinVer
                              ? `已删除本地版 ${r.name}，回退内置版 v${item.builtinVer}`
                              : `已彻底删除 ${r.name}`;
                          })}>删除</button>
                      )}
                      {item.staleLocal && (
                        <button className="btn-test" disabled={pluginBusy}
                          title="删除已被内置版取代的本地旧版（内置版随主程序更新，删后不再显示该提示）"
                          onClick={() => void pluginAction(async () => {
                            const r = await api.deletePlugin(item.name);
                            return `已清理本地旧版 ${r.name}（v${item.localStaleVer || "?"}），继续使用内置版 v${item.effectiveVer}`;
                          })}>清理旧版</button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* -------- 社区发现：只显示可更新 + 未安装的新插件 -------- */}
              {community && (
                <>
                  <div className="mcp-section-head" style={{ marginTop: 12 }}>
                    <span>
                      社区发现（可更新 {communityUpdates.updates.length} · 新插件 {communityUpdates.fresh.length}）
                    </span>
                  </div>
                  {communityUpdates.updates.length + communityUpdates.fresh.length === 0 ? (
                    <div className="mcp-empty-inline" style={{ padding: "6px 2px" }}>
                      ✔ 已安装插件均为最新版本
                    </div>
                  ) : (
                    <div className="skills-list">
                      {communityUpdates.updates.map(({ cp, currentVer, isLocal }) => (
                        <div className="skill-item plugin-item" key={cp.name}>
                          <div className="plugin-item-body">
                            <div className="plugin-title-row">
                              <span className="skill-item-name">{cp.name}</span>
                              <span className={`plugin-tag ${isLocal ? "local" : "builtin"}`}>
                                {isLocal ? "本地" : "内置"}
                              </span>
                              <span className="plugin-ver-diff">
                                v{currentVer} → <b>v{cp.version}</b>
                              </span>
                            </div>
                            <span className="plugin-desc-row" title={cp.description}>{cp.description}</span>
                            <PermissionBadge permissions={cp.permissions ?? plugins.find((p) => p.name === cp.name)?.permissions} />
                          </div>
                          <div className="skill-item-actions">
                            <button className="btn-update" disabled={pluginBusy || !communitySrc(cp.name)}
                              onClick={() => void handlePluginImport(communitySrc(cp.name), true, cp.version)}>
                              更新
                            </button>
                          </div>
                        </div>
                      ))}
                      {communityUpdates.fresh.map((cp) => (
                        <div className="skill-item plugin-item" key={cp.name}>
                          <div className="plugin-item-body">
                            <div className="plugin-title-row">
                              <span className="skill-item-name">{cp.name}</span>
                              <span className="plugin-tag new">未安装</span>
                              <span className="plugin-version">v{cp.version}</span>
                            </div>
                            <span className="plugin-desc-row" title={cp.description}>{cp.description}</span>
                            <PermissionBadge permissions={cp.permissions ?? plugins.find((p) => p.name === cp.name)?.permissions} />
                          </div>
                          <div className="skill-item-actions">
                            <button className="btn-test" disabled={pluginBusy || !communitySrc(cp.name)}
                              onClick={() => void handlePluginImport(communitySrc(cp.name), true, cp.version)}>
                              安装
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* -------- 社区技能：只显示可更新 + 未安装（安装到用户级 ~/.agents/skills/） -------- */}
              {community && community.skills.length > 0 && (
                <>
                  {/* 技能安装进度卡就近渲染（此前只在插件 tab，社区技能更新时看不到反馈） */}
                  {installJob && installJob.kind === "skill" && (
                    <InstallProgressCard job={installJob} onControl={controlInstallJob} />
                  )}
                  <div className="mcp-section-head" style={{ marginTop: 12 }}>
                    <span>
                      社区技能（可更新 {communitySkillsView.updates.length} · 未安装 {communitySkillsView.fresh.length}，装到 ~/.agents/skills/）
                    </span>
                  </div>
                  {communitySkillsView.updates.length + communitySkillsView.fresh.length === 0 ? (
                    <div className="mcp-empty-inline" style={{ padding: "6px 2px" }}>
                      ✔ 已安装的社区技能均为最新
                    </div>
                  ) : (
                    <div className="skills-list">
                      {communitySkillsView.updates.map(({ cs, currentVer }) => {
                        const srcUrl = cs.path
                          ? `https://github.com/laynepeng/lite-work-plugins/tree/main/${cs.path}`
                          : "";
                        return (
                          <div className="skill-item plugin-item" key={cs.name}>
                            <div className="plugin-item-body">
                              <div className="plugin-title-row">
                                <span className="skill-item-name">{cs.name}</span>
                                <span className="plugin-tag local">本地</span>
                                <span className="plugin-ver-diff">
                                  v{currentVer} → <b>v{cs.version}</b>
                                </span>
                              </div>
                              <span className="plugin-desc-row" title={cs.description}>{cs.description}</span>
                            </div>
                            <div className="skill-item-actions">
                              <button className="btn-update" disabled={skillBusy || !srcUrl}
                                title="覆盖更新（保留本地 .env 配置）"
                                onClick={() => void skillAction(async () => {
                                  const job = await runInstallJob("skill", { source: srcUrl, scope: "user", overwrite: true });
                                  refreshSkills();
                                  return jobDoneText(job, "已更新技能");
                                })}>更新</button>
                            </div>
                          </div>
                        );
                      })}
                      {communitySkillsView.fresh.map((cs) => {
                        const srcUrl = cs.path
                          ? `https://github.com/laynepeng/lite-work-plugins/tree/main/${cs.path}`
                          : "";
                        return (
                          <div className="skill-item plugin-item" key={cs.name}>
                            <div className="plugin-item-body">
                              <div className="plugin-title-row">
                                <span className="skill-item-name">{cs.name}</span>
                                <span className="plugin-tag new">未安装</span>
                                <span className="plugin-version">v{cs.version}</span>
                              </div>
                              <span className="plugin-desc-row" title={cs.description}>{cs.description}</span>
                            </div>
                            <div className="skill-item-actions">
                              <button className="btn-test" disabled={skillBusy || !srcUrl}
                                onClick={() => void skillAction(async () => {
                                  const job = await runInstallJob("skill", { source: srcUrl, scope: "user" });
                                  refreshSkills();
                                  return jobDoneText(job, "已安装技能");
                                })}>安装</button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
            <div className={`settings-section settings-tabpanel ${activeTab === "agents" ? "active" : ""}`}>
              <h3>Agents（工作模式）</h3>
              <p className="mcp-hint">
                每个 Agent 是一套独立的工作人格与职责域权限。内置 build/plan/office/research 可按职责域调整工具面；
                可新建自定义 Agent（描述 + 系统提示词 + 权限）。
              </p>
              {agentMsg && <div className={`test-result ${agentMsg.ok ? "ok" : "error"}`}>{agentMsg.text}</div>}

              <div className="mcp-section-head">
                <span>全部 Agent（{agents.length}）</span>
                <button className="btn-test" onClick={() => void refreshAgents()}>刷新</button>
              </div>

              <div className="skills-list agents-list">
                {agents.map((a) => {
                  const draft = agentDrafts[a.id] || { tools: [], useAll: true, icon: "" };
                  const isBuiltin = ["build", "plan", "office", "research"].includes(a.id);
                  const isEditing = editingAgent === a.id;
                  // 当前域配置命中的权限档位（无匹配 → 自定义）
                  const tierKey = matchAgentTier(draft.domains);
                  return (
                    <div className="skill-item" key={a.id} data-agent-id={a.id} style={{ flexDirection: "column", alignItems: "stretch" }}>
                      <div className="skill-item-main" style={{ width: "100%" }}>
                        <span className="skill-item-name">{a.id}</span>
                        {isBuiltin
                          ? <span className="skill-scope user">内置</span>
                          : <span className="skill-scope workspace">自定义</span>}
                        <span className="skill-item-desc">{a.description || "（无描述）"}</span>
                        <div className="skill-item-actions">
                          <button className="btn-test" disabled={agentBusy}
                            onClick={() => setEditingAgent(isEditing ? null : a.id)}>
                            {isEditing ? "收起" : "编辑权限"}
                          </button>
                          {!isBuiltin && (
                            <button className="btn-test" disabled={agentBusy}
                              onClick={() => void deleteAgent(a.id)}>删除</button>
                          )}
                        </div>
                      </div>
                      {isEditing && (
                        <div className="agent-tool-editor">
                          <div className="form-group" style={{ marginTop: 0, marginBottom: 6 }}>
                            <label>图标（显示在对话气泡与 Agent 选择条）</label>
                            <div className="agent-icon-picker" role="group" aria-label="选择图标">
                              {ICON_CHOICES.map((ic) => (
                                <button key={ic} type="button"
                                  className={`agent-icon-choice ${draft.icon === ic ? "active" : ""}`}
                                  onClick={() => setAgentDrafts((p) => ({
                                    ...p, [a.id]: { ...p[a.id], icon: draft.icon === ic ? "" : ic },
                                  }))}
                                  title={draft.icon === ic ? "点击清除（回退默认图标）" : ic}>
                                  {ic}
                                </button>
                              ))}
                              {draft.icon && (
                                <button type="button" className="agent-icon-choice active"
                                  onClick={() => setAgentDrafts((p) => ({ ...p, [a.id]: { ...p[a.id], icon: "" } }))}
                                  title="清除已选图标（回退默认）">✕</button>
                              )}
                            </div>
                          </div>
                          <div className="agent-tier-row" role="group" aria-label="权限档位">
                            <span className="agent-tier-label">权限档位：</span>
                            {AGENT_TIERS.map((tier) => {
                              const active = tierKey === tier.key;
                              return (
                                <button key={tier.key} type="button"
                                  className={`agent-tier-btn ${active ? "active" : ""}`}
                                  title={tier.desc}
                                  onClick={() => setAgentDrafts((p) => ({
                                    ...p, [a.id]: { ...p[a.id], domains: { ...tier.domains } },
                                  }))}>
                                  {tier.label}
                                </button>
                              );
                            })}
                            {/* 无匹配档位（手动微调过）：显示「自定义」，点击展开高级微调 */}
                            <button type="button"
                              className={`agent-tier-btn ${tierKey ? "" : "active"}`}
                              title="当前为自定义配置，点击展开职责域与工具微调"
                              onClick={() => { if (advRef.current && !advRef.current.open) advRef.current.open = true; }}>
                              自定义
                            </button>
                          </div>
                          <details ref={advRef} className="agent-advanced" style={{ marginTop: 6 }}>
                            <summary>高级：职责域与工具微调（一般无需修改）</summary>
                            <div className="agent-domain-editor" style={{ marginTop: 6 }}>
                              职责域权限（决定该 Agent 可用工具面）：
                              {AGENT_DOMAINS_UI.map((d) => {
                                // 未声明的域回退后端默认动作（permissions.py DEFAULT_DOMAIN_ACTIONS，misc 默认 ask），
                                // 不能一律兜底 deny——build/office 未声明 misc（MCP），实际是 ask 而非 deny
                                const cur = (draft.domains ?? AGENT_DEFAULT_DOMAINS)[d.key]
                                  ?? AGENT_DEFAULT_DOMAINS[d.key] ?? "deny";
                                return (
                                  <div key={d.key} className="agent-domain-row">
                                    <span className="agent-domain-label" title={d.label}>{d.label}</span>
                                    <div className="agent-domain-actions">
                                      {AGENT_DOMAIN_ACTIONS.map((act) => (
                                        <button key={act.value} type="button"
                                          className={`domain-action-btn ${cur === act.value ? "active" : ""}`}
                                          onClick={() => setAgentDrafts((p) => ({
                                            ...p, [a.id]: {
                                              ...p[a.id],
                                              domains: { ...(p[a.id]?.domains ?? AGENT_DEFAULT_DOMAINS), [d.key]: act.value },
                                            },
                                          }))}>
                                          {act.label}
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                            <details className="agent-advanced" style={{ marginTop: 8 }}>
                              <summary>工具级微调（额外放行未映射工具）</summary>
                              <p className="mcp-hint" style={{ marginTop: 4 }}>
                                勾选的工具会追加放行（MCP / 插件动态工具等）；职责域设为「禁止」的工具即使在此勾选也会被拦截。
                              </p>
                              <div className="agent-tool-grid">
                                {agentAllTools.map((t) => {
                                  const extra = draft.extraTools ?? [];
                                  const checked = extra.includes(t.name);
                                  return (
                                    <label key={t.name} className="agent-tool-check" title={t.description}>
                                      <input type="checkbox" checked={checked}
                                        onChange={(e) => {
                                          const next = new Set(extra);
                                          if (e.target.checked) next.add(t.name); else next.delete(t.name);
                                          setAgentDrafts((p) => ({ ...p, [a.id]: { ...p[a.id], extraTools: [...next] } }));
                                        }} />
                                      {t.name}
                                    </label>
                                  );
                                })}
                              </div>
                            </details>
                          </details>
                          {!isBuiltin && (
                            <div className="form-group" style={{ marginTop: 6, marginBottom: 0 }}>
                              <label>该角色的模型（派生时使用）</label>
                              <select
                                className="form-input"
                                value={draft.model ?? ""}
                                onChange={(e) => setAgentDrafts((p) => ({
                                  ...p, [a.id]: { ...p[a.id], model: e.target.value },
                                }))}
                                title="spawn_agent(role=该角色) / @该角色 派生时使用的模型；跟随全局 = 会话默认"
                              >
                                <option value="">跟随全局</option>
                                {agentModelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                              </select>
                            </div>
                          )}
                          <div className="form-actions" style={{ marginTop: 8 }}>
                            <button className="btn-test" disabled={agentBusy}
                              onClick={() => void saveAgent(a.id)}>保存</button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="mcp-section-head" style={{ marginTop: 14 }}>
                <span>新建自定义 Agent</span>
              </div>
              <div className="skills-create-row" style={{ flexWrap: "wrap" }}>
                <input className="form-input" style={{ flex: "1 1 140px" }} placeholder="名称（英文，如 support）"
                  value={newAgentForm.name}
                  onChange={(e) => setNewAgentForm({ ...newAgentForm, name: e.target.value })} />
                <input className="form-input" style={{ flex: "2 1 220px" }} placeholder="一句话描述"
                  value={newAgentForm.description}
                  onChange={(e) => setNewAgentForm({ ...newAgentForm, description: e.target.value })} />
              </div>
              <textarea className="form-input" style={{ marginTop: 6 }} rows={3}
                placeholder="系统提示词（定义该 Agent 的人格与工作准则）"
                value={newAgentForm.prompt}
                onChange={(e) => setNewAgentForm({ ...newAgentForm, prompt: e.target.value })} />
              <div className="skills-create-row" style={{ marginTop: 6, flexWrap: "wrap" }}>
                <select
                  className="form-input" style={{ flex: "0 0 auto", minWidth: 150 }}
                  value={newAgentForm.mode}
                  onChange={(e) => setNewAgentForm({ ...newAgentForm,
                    mode: e.target.value === "primary" ? "primary" : "subagent" })}
                  title="主 Agent：输入框上方切换使用；子 Agent 角色：spawn_agent(role=...) / @角色 派生使用"
                >
                  <option value="subagent">子 Agent 角色（@ 派生用）</option>
                  <option value="primary">主 Agent（输入框切换用）</option>
                </select>
                <select
                  className="form-input" style={{ flex: "1 1 180px" }}
                  value={newAgentForm.model}
                  onChange={(e) => setNewAgentForm({ ...newAgentForm, model: e.target.value })}
                  title="该角色派生时使用的模型；跟随全局 = 用当前会话/全局默认模型"
                >
                  <option value="">模型：跟随全局</option>
                  {agentModelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div className="agent-icon-picker" style={{ marginTop: 8 }} role="group" aria-label="选择图标">
                {ICON_CHOICES.map((ic) => (
                  <button key={ic} type="button"
                    className={`agent-icon-choice ${newAgentForm.icon === ic ? "active" : ""}`}
                    onClick={() => setNewAgentForm((p) => ({ ...p, icon: p.icon === ic ? "" : ic }))}
                    title={ic}>{ic}</button>
                ))}
              </div>
              <div className="form-actions" style={{ marginTop: 8 }}>
                <button className="btn-test" disabled={agentBusy || !newAgentForm.name.trim()}
                  onClick={() => void createNewAgent()}>创建 Agent</button>
              </div>
            </div>
            <div className={`settings-section settings-tabpanel ${activeTab === "general" ? "active" : ""}`}>
              <h3>综合设置</h3>

              {/* —— 外观：UI 主题（立即生效，持久化到后端 config.ui_prefs）—— */}
              <div className="mcp-section-head">
                <span>外观</span>
              </div>
              <div className="theme-picker">
                {([
                  ["classic", "经典深色", "VS Code 暗色基底 + 蓝紫渐变强调"],
                  ["swiss", "瑞士风格", "纸白基底 + 墨黑网格 + 瑞士红强调"],
                  ["neubrutalism", "新粗野主义", "亮黄基底 + 墨黑粗边 + 硬投影"],
                  ["handdrawn", "手绘纸笔", "米黄稿纸 + 铅笔描边 + 手写体"],
                ] as const).map(([value, name, desc]) => (
                  <button
                    key={value}
                    type="button"
                    className={`theme-option ${theme === value ? "active" : ""}`}
                    onClick={() => onThemeChange(value)}
                  >
                    <span className={`theme-swatch theme-swatch-${value}`} aria-hidden />
                    <span className="theme-option-text">
                      <b>{name}</b>
                      <small>{desc}</small>
                    </span>
                  </button>
                ))}
              </div>

              {/* —— 网络与代理（出网分流）—— */}
              <div className="mcp-section-head">
                <span>网络与代理</span>
              </div>
              <p className="mcp-hint">
                六类出网流量可分别选择是否走代理。地址支持多种写法：
                <code>http(s)://user:pass@host:port</code>、<code>socks5://…</code>、
                <code>user:pass@host:port</code>、<code>user:pass@https://host:port</code>（凭据在前也识别）。
              </p>
              {systemProxy && (
                <p className="mcp-hint">
                  🖥 检测到系统代理（{systemProxy.source === "macos" ? "macOS 系统设置"
                    : systemProxy.source === "windows" ? "Windows 系统设置" : "环境变量"}）：
                  <code>{systemProxy.url}</code> 已预填——勾选启用并选择哪些流量走它即可。
                </p>
              )}
              <label className="settings-check" title="关闭后所有流量直连">
                <input
                  type="checkbox" checked={proxyEnabled}
                  onChange={(e) => setProxyEnabled(e.target.checked)}
                />
                <b>启用代理</b>
              </label>
              <div className="proxy-url-row">
                <input
                  className={`proxy-url-input ${proxyUrl.trim() && !proxyRecognized ? "invalid" : ""}`}
                  value={proxyUrl}
                  onChange={(e) => { setProxyUrl(e.target.value); setProxyTestResult(null); }}
                  placeholder="例如 user:pass@https://1.2.3.4:8443 或 http://1.2.3.4:8080"
                  spellCheck={false}
                />
              </div>
              {proxyUrl.trim() && (
                <div className={`proxy-recognize ${proxyRecognized ? "ok" : "bad"}`}>
                  {proxyRecognized
                    ? `✓ 已识别：${proxyRecognized.replace(/\/\/.*@/, "//***@")}`
                    : "⚠ 格式无法识别——支持 http(s)://、socks5://、user:pass@host:port 等写法"}
                </div>
              )}
              <div className="proxy-scopes">
                {[
                  ["llm", "LLM API 调用"],
                  ["webfetch", "Agent 联网工具"],
                  ["meta", "models.dev 元数据"],
                  ["market", "插件/技能市场"],
                  ["mcp", "MCP 子进程"],
                  ["shell", "Agent 执行的命令"],
                  ["media", "PPT 配图（生图/图库）"],
                ].map(([key, label]) => (
                  <label key={key} className="settings-check" title={
                    key === "mcp" || key === "shell" || key === "media"
                      ? "以 HTTP_PROXY/HTTPS_PROXY 环境变量注入子进程；内网地址请加进直连列表"
                      : undefined
                  }>
                    <input
                      type="checkbox" checked={proxyScopes.includes(key)}
                      onChange={(e) => setProxyScopes((prev) =>
                        e.target.checked ? [...prev, key] : prev.filter((k) => k !== key))}
                    />
                    {label}
                  </label>
                ))}
              </div>
              <div className="proxy-bypass-row">
                <input
                  className="proxy-bypass-input"
                  value={proxyBypass}
                  onChange={(e) => setProxyBypass(e.target.value)}
                  placeholder="直连列表（不走代理的地址，逗号分隔）：internal.corp, localhost"
                  spellCheck={false}
                />
              </div>
              <label
                className={`settings-check ${proxySslVerify ? "" : "warn"}`}
                title={proxySslVerify
                  ? "系统证书已自动加载（Windows/macOS 钥匙串与证书管理器）；MITM 代理的根证书也能被识别"
                  : "关闭后连接可被中间人窃听/篡改——仅建议在受信内网/自签证书环境使用"}
              >
                <input
                  type="checkbox" checked={proxySslVerify}
                  onChange={(e) => setProxySslVerify(e.target.checked)}
                />
                TLS 证书校验
                {!proxySslVerify && (
                  <span className="proxy-verify-warn">⚠ 已关闭——存在中间人风险（连接可被窃听/篡改），仅限受信内网或自签证书环境</span>
                )}
              </label>
              <div className="proxy-actions">
                <button
                  className="btn-test-proxy"
                  disabled={!proxyRecognized || proxyTesting}
                  title="经此代理访问 api.github.com 验证连通性（无需先保存）"
                  onClick={async () => {
                    if (!proxyRecognized) return;
                    setProxyTesting(true);
                    setProxyTestResult(null);
                    try {
                      const r = await api.testProxy(proxyRecognized);
                      setProxyTestResult(r);
                    } catch (err) {
                      setProxyTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) });
                    } finally {
                      setProxyTesting(false);
                    }
                  }}
                >
                  {proxyTesting ? "测试中…" : "测试连接"}
                </button>
                {proxyTestResult && (
                  <span className={`proxy-test-result ${proxyTestResult.ok ? "ok" : "bad"}`}>
                    {proxyTestResult.ok ? "✓" : "✗"} {proxyTestResult.text}
                  </span>
                )}
                <button className="btn-save-proxy" onClick={() => void saveProxy()}>
                  保存{proxySaved ? " ✓" : ""}
                </button>
              </div>
              <p className="mcp-hint">
                生效时机：LLM / 元数据<b>即时</b>；联网工具与命令自<b>下个任务</b>起；
                MCP 自<b>下次启动服务器</b>起。
              </p>

              <div className="mcp-section-head">
                <span>模型元数据与定价</span>
              </div>
              <p className="mcp-hint">
                上下文窗口来自 models.dev；计费单价按「定价插件 → models.dev → 配置回退价」
                解析（DeepSeek 分时：高峰全价、空闲半价，计费时按当前时刻自动选档）。
                <b>不自动联网</b>：数据过期时建议手动同步一次；同步过程逐源呈现。
              </p>
              {pricing?.provider ? (
                <p className="mcp-hint">
                  定价插件：<b>{pricing.provider.name}</b> v{pricing.provider.version}
                  <span className="plugin-tag" style={{ marginLeft: 6 }}>
                    {pricing.provider.source === "plugin" ? "本地/社区版" : "内置"}
                  </span>
                  {pricing.provider.description ? ` · ${pricing.provider.description}` : ""}
                </p>
              ) : (
                <p className="mcp-hint">未安装定价插件：DeepSeek/Kimi 等官方价不可用，成本按 models.dev 或配置回退价估算。</p>
              )}
              <div className="pricing-sources">
                {pricing && (
                  <>
                    <div className="pricing-source-row">
                      <span className="pricing-source-name">models.dev（上下文窗口 / 通用定价）</span>
                      <span className="pricing-source-state">
                        {pricing.models_dev.cached
                          ? `${pricing.models_dev.models} 个模型 · ${fmtAge(pricing.models_dev.age_seconds)}`
                          : "暂无缓存"}
                        {pricing.models_dev.stale && <span className="pricing-stale">建议同步</span>}
                        {syncBusy === "models_dev" && <span className="pricing-syncing">同步中…</span>}
                        {syncResults["models_dev"] && (
                          <span className={syncResults["models_dev"].ok ? "pricing-ok" : "pricing-err"}>
                            {syncResults["models_dev"].text}
                          </span>
                        )}
                      </span>
                    </div>
                    {(pricing.sources || []).map((src) => (
                      <div className="pricing-source-row" key={src.id}>
                        <span className="pricing-source-name" title={src.url}>{src.label}</span>
                        <span className="pricing-source-state">
                          {src.cached
                            ? `${src.models} 个模型 · ${fmtAge(src.age_seconds)}`
                            : `未同步（用内置快照${src.snapshot_date ? ` ${src.snapshot_date}` : ""}）`}
                          {src.stale && <span className="pricing-stale">建议同步</span>}
                          {syncBusy === src.id && <span className="pricing-syncing">同步中…</span>}
                          {syncResults[src.id] && (
                            <span className={syncResults[src.id].ok ? "pricing-ok" : "pricing-err"}>
                              {syncResults[src.id].text}
                            </span>
                          )}
                        </span>
                      </div>
                    ))}
                  </>
                )}
              </div>
              <div className="form-actions">
                <button className="btn-test" onClick={() => void syncModelMeta()} disabled={syncBusy !== null}>
                  {syncBusy ? `同步中（${syncBusy}）…` : "🔄 立即同步定价数据"}
                </button>
                {syncBusy === "models_dev" && <span className="mcp-hint" style={{ marginLeft: 12 }}>正在拉取 models.dev…</span>}
              </div>

              <div className="form-group" style={{ marginTop: 14 }}>
                <label>价格检查过期时间（天）</label>
                <div className="form-row">
                  <input
                    type="number"
                    className="form-input"
                    min={0}
                    max={3650}
                    value={pricingTtlDays}
                    onChange={(e) => setPricingTtlDays(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    style={{ width: 120 }}
                    title="超过这个天数就在上方提示「建议同步」；0 = 永不过期"
                  />
                  <button className="btn-test" onClick={() => void savePricingTtl()}>
                    {ttlSaved ? "已保存 ✓" : "保存"}
                  </button>
                </div>
                <p className="mcp-hint" style={{ marginTop: 6 }}>
                  <b>0 = 永不过期</b>（不再提示「建议同步」）。该窗口同时作用于 models.dev 与
                  定价插件各官方源；只影响<u>是否提示同步</u>，
                  <b>不改变联网行为</b>——定价数据始终不自动抓取，想更新仍要手动点上面的同步按钮。
                </p>
              </div>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>会话缓存清理</span>
              </div>
              <p className="mcp-hint">
                历史会话会记录其关联的项目目录；如果项目目录已被删除或移动，
                这些会话将无法打开继续开发。点击下方按钮可一键删除所有
                <b>关联项目目录不存在</b>的孤儿会话（删除后无法恢复）。
              </p>
              <div className="form-actions">
                <button className="btn-test" onClick={handleCleanup} disabled={cleaning}>
                  {cleaning ? "清理中…" : "🗑️ 清除无关联项目的会话"}
                </button>
              </div>
              {cleanResult && (
                <div className={`test-result ${cleanResult.ok ? "ok" : "error"}`}>
                  {cleanResult.text}
                </div>
              )}

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>Skills zip 导入大小上限</span>
              </div>
              <p className="mcp-hint">
                通过 zip 导入技能时，限制上传文件的大小（base64 解码后）。
                超过上限的导入请求将被拒绝。
              </p>
              <div className="form-group">
                <label>大小上限（MB）</label>
                <div className="form-row">
                  <input
                    type="number"
                    className="form-input"
                    min={1}
                    max={200}
                    value={maxZipSize}
                    onChange={(e) => setMaxZipSize(parseInt(e.target.value, 10) || 1)}
                    style={{ width: 120 }}
                  />
                  <button className="btn-test" onClick={saveZipSize}>
                    {zipSaved ? "已保存 ✓" : "保存"}
                  </button>
                </div>
              </div>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>证据收据（大结果压缩，省成本）</span>
                <button className="btn-test" onClick={() => void saveReducerConfig()}>
                  {reducerSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <p className="mcp-hint">
                配置一个<b>便宜的小模型</b>：工具返回的大体积诊断类结果会先由它压缩成
                「证据收据」再进上下文，省下主模型的输入 token（上下文面板可看节省量）。
                留空 = 停用。供应商留空用当前默认；保存后<b>下一个任务生效</b>（无需重启）。
              </p>
              <div className="form-group">
                <div className="form-row">
                  <input
                    className="form-input"
                    placeholder="收据小模型名（如 deepseek-chat，留空停用）"
                    value={reducerModel}
                    onChange={(e) => setReducerModel(e.target.value)}
                    style={{ flex: 2 }}
                  />
                  <input
                    className="form-input"
                    placeholder="供应商（可选，留空用默认）"
                    value={reducerProvider}
                    onChange={(e) => setReducerProvider(e.target.value)}
                    style={{ flex: 1 }}
                  />
                </div>
              </div>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>安全与审批</span>
                <button className="btn-test" onClick={() => void saveApprovalConfig()}>
                  {approvalSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <div className="skills-trigger-mode" style={{ flexWrap: "wrap", rowGap: 8 }}>
                <label className="mcp-toggle" title="高危：开启后所有工具调用不再弹审批卡，直接执行（含写文件/执行命令）。仅在可信环境使用">
                  <input
                    type="checkbox"
                    checked={autoApprove}
                    onChange={(e) => setAutoApprove(e.target.checked)}
                  />
                  自动放行工具审批
                  {autoApprove && <b style={{ color: "var(--red)" }}>（高危：所有工具免审批直接执行）</b>}
                </label>
              </div>
              <div className="timeout-grid" style={{ marginTop: 10 }}>
                <div className="form-group">
                  <label>审批等待上限（秒）</label>
                  <input
                    type="number" className="form-input" min={60} max={3600}
                    value={approvalTimeout}
                    onChange={(e) => setApprovalTimeout(Math.max(60, parseInt(e.target.value, 10) || 600))}
                    title="审批卡弹出后等待用户操作的最长时间，超时自动拒绝（60 秒起）"
                  />
                </div>
              </div>
              <p className="mcp-hint">
                自动放行（auto_approve）<b>默认关闭</b>：开启后所有工具调用免审批直接执行，
                仅建议在沙箱/可信环境使用。审批等待超时后按拒绝处理，任务会收到拒绝反馈。
              </p>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>效率与诊断机制</span>
                <button className="btn-test" onClick={() => void saveMechConfig()}>
                  {mechSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <p className="mcp-hint">
                以下是 v1.6.0 效率机制与 W7 轨迹的开关（此前只能改 config.json）。默认全开
                （轨迹除外）。保存后对<b>下一个任务</b>生效，正在运行的任务不受影响。
              </p>
              <div className="skills-trigger-mode" style={{ flexWrap: "wrap", rowGap: 8 }}>
                <label className="mcp-toggle" title="大工具结果先全文进上下文，之后替换为占位符，可用 obs_recall 分页召回——关闭后全部结果原样占满上下文">
                  <input
                    type="checkbox"
                    checked={observationPack}
                    onChange={(e) => setObservationPack(e.target.checked)}
                  />
                  观察打包（大结果先全文后占位符）
                </label>
                <label className="mcp-toggle" title="压缩前评估写入成本+缓存债 vs 剩余轮数收益，避免为省 token 反而多花 token">
                  <input
                    type="checkbox"
                    checked={compactionEconomics}
                    onChange={(e) => setCompactionEconomics(e.target.checked)}
                  />
                  压缩经济学决策
                </label>
                <label className="mcp-toggle" title="只记结构化计数（工具名/成败/耗时/归属技能），不落参数与正文；用于算命中率与成功率">
                  <input
                    type="checkbox"
                    checked={toolMetrics}
                    onChange={(e) => setToolMetrics(e.target.checked)}
                  />
                  工具/技能指标
                </label>
                <label className="mcp-toggle" title="持久化执行轨迹（JSONL）到 ~/.lite-work/trajectories/，单会话上限 5MB，凭证已脱敏；供复盘/评测/审计（会话详情可查看分析结果）">
                  <input
                    type="checkbox"
                    checked={trajectoryEnabled}
                    onChange={(e) => setTrajectoryEnabled(e.target.checked)}
                  />
                  Agent 轨迹（W7）
                </label>
              </div>
              <div className="timeout-grid" style={{ marginTop: 10 }}>
                <div className="form-group">
                  <label>完成证据门禁</label>
                  <select
                    className="form-input" value={completionGate}
                    onChange={(e) => setCompletionGate(e.target.value as "off" | "advisory" | "enforced")}
                    title="Agent 声称完成时按机械事实核验证据：关闭不评估；咨询只记录不打断收尾；强制未通过则再给一轮补证据"
                  >
                    <option value="off">关闭（不评估）</option>
                    <option value="advisory">咨询（默认，只记录）</option>
                    <option value="enforced">强制（未通过不收尾）</option>
                  </select>
                </div>
                <div className="form-group">
                  <label>补证据轮数上限</label>
                  <input
                    type="number" className="form-input" min={0} max={5}
                    value={gateRetries}
                    onChange={(e) => setGateRetries(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    title="仅「强制」模式生效：未通过门禁时最多再给几轮补证据（防死循环）"
                    disabled={completionGate !== "enforced"}
                  />
                </div>
                <div className="form-group">
                  <label>并行工具执行</label>
                  <select
                    className="form-input" value={parallelToolCalls}
                    onChange={(e) => setParallelToolCalls(e.target.value as "auto" | "always" | "never")}
                    title="自动：只读工具（读文件/搜索等）同轮并行，含写操作整轮串行；始终：全部并行（写冲突风险自负）；从不：全部串行"
                  >
                    <option value="auto">自动（只读并行，默认）</option>
                    <option value="always">始终（全部并行）</option>
                    <option value="never">从不（全部串行）</option>
                  </select>
                </div>
              </div>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>执行超时与步数（秒）</span>
                <button className="btn-test" onClick={() => void saveTimeoutConfig()}>
                  {timeoutSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <p className="mcp-hint">
                工具调用超时：单个工具最长执行时间；LLM 请求超时：单次模型调用最长等待；
                流式空闲超时：连续无输出视为卡死；重试次数：瞬时故障自动重试上限；
                子 Agent 超时：派生子任务整体最长执行时间；最大步数：单个任务最多工具调用轮数；
                Token 预算：单任务上下文 token 硬顶；压缩保留轮数：上下文压缩时保留最近几轮完整对话。
              </p>
              <div className="timeout-grid">
                <div className="form-group">
                  <label>工具调用超时（秒）</label>
                  <input
                    type="number" className="form-input" min={5} max={3600}
                    value={toolTimeout}
                    onChange={(e) => setToolTimeout(Math.max(1, parseInt(e.target.value, 10) || 120))}
                  />
                </div>
                <div className="form-group">
                  <label>LLM 请求超时（秒）</label>
                  <input
                    type="number" className="form-input" min={5} max={3600}
                    value={llmTimeout}
                    onChange={(e) => setLlmTimeout(Math.max(1, parseInt(e.target.value, 10) || 300))}
                  />
                </div>
                <div className="form-group">
                  <label>流式空闲超时（秒）</label>
                  <input
                    type="number" className="form-input" min={10} max={600}
                    value={llmIdleTimeout}
                    onChange={(e) => setLlmIdleTimeout(Math.max(10, parseInt(e.target.value, 10) || 120))}
                    title="流式输出期间连续 N 秒无任何增量块视为连接卡死，触发重试"
                  />
                </div>
                <div className="form-group">
                  <label>LLM 重试次数</label>
                  <input
                    type="number" className="form-input" min={0} max={10}
                    value={llmRetries}
                    onChange={(e) => setLlmRetries(Math.max(0, parseInt(e.target.value, 10) || 0))}
                    title="超时/网络/限流/5xx 等瞬时故障的自动重试上限（0 = 不重试）"
                  />
                </div>
                <div className="form-group">
                  <label>子 Agent 超时（秒）</label>
                  <input
                    type="number" className="form-input" min={5} max={3600}
                    value={subagentTimeout}
                    onChange={(e) => setSubagentTimeout(Math.max(1, parseInt(e.target.value, 10) || 600))}
                  />
                </div>
                <div className="form-group">
                  <label>最大步数</label>
                  <input
                    type="number" className="form-input" min={1} max={500}
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Math.max(1, parseInt(e.target.value, 10) || 100))}
                  />
                </div>
                <div className="form-group">
                  <label>Token 预算</label>
                  <input
                    type="number" className="form-input" min={1000} max={2000000}
                    value={tokenBudget}
                    onChange={(e) => setTokenBudget(Math.max(1000, parseInt(e.target.value, 10) || 48000))}
                    title="单任务上下文 token 硬顶：超过后触发压缩/截断策略"
                  />
                </div>
                <div className="form-group">
                  <label>压缩保留轮数</label>
                  <input
                    type="number" className="form-input" min={1} max={20}
                    value={contextFullTurns}
                    onChange={(e) => setContextFullTurns(Math.max(1, parseInt(e.target.value, 10) || 2))}
                    title="上下文压缩时保留最近几轮完整对话（含工具结果），更早的总结归档"
                  />
                </div>
              </div>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>聊天区折叠阈值</span>
                <button className="btn-test" onClick={() => void saveFoldConfig()}>
                  {foldSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <p className="mcp-hint">
                超长会话的展示折叠（数据不删，仅 UI 折叠为占位条，点击可展开）：
                轮数或消息数任一超限即折叠，只渲染最近的轮次。高工具密度会话里
                1 轮可含几十张工具卡片，若折叠迟迟不生效，可调低消息数阈值。
              </p>
              <div className="timeout-grid">
                <div className="form-group">
                  <label>轮数阈值</label>
                  <input
                    type="number" className="form-input" min={50} max={5000}
                    value={foldTurns}
                    onChange={(e) => setFoldTurns(Math.max(50, parseInt(e.target.value, 10) || 500))}
                  />
                </div>
                <div className="form-group">
                  <label>消息数阈值</label>
                  <input
                    type="number" className="form-input" min={100} max={20000}
                    value={foldMessages}
                    onChange={(e) => setFoldMessages(Math.max(100, parseInt(e.target.value, 10) || 500))}
                  />
                </div>
              </div>

              <div className="mcp-section-head" style={{ marginTop: 18 }}>
                <span>多智能体协作</span>
                <button className="btn-test" onClick={() => void saveMaConfig()}>
                  {maSaved ? "已保存 ✓" : "保存"}
                </button>
              </div>
              <p className="mcp-hint">
                并发上限：同时运行的子 Agent 数量；累计上限：单会话累计派生数量；
                子 Agent 轮数：默认/封顶（spawn 可覆盖但不超过封顶）；嵌套深度：子 Agent 最多再派生几层；
                消息长度：agent 间单条消息字符上限；会议轮次：群聊共议模式的默认轮数。
              </p>
              <div className="timeout-grid">
                <div className="form-group">
                  <label>并发上限</label>
                  <input
                    type="number" className="form-input" min={1} max={16}
                    value={maParallel}
                    onChange={(e) => setMaParallel(Math.max(1, parseInt(e.target.value, 10) || 4))}
                  />
                </div>
                <div className="form-group">
                  <label>累计上限</label>
                  <input
                    type="number" className="form-input" min={1} max={100}
                    value={maTotal}
                    onChange={(e) => setMaTotal(Math.max(1, parseInt(e.target.value, 10) || 16))}
                  />
                </div>
                <div className="form-group">
                  <label>子 Agent 轮数（默认）</label>
                  <input
                    type="number" className="form-input" min={1} max={200}
                    value={maSteps}
                    onChange={(e) => setMaSteps(Math.max(1, parseInt(e.target.value, 10) || 12))}
                  />
                </div>
                <div className="form-group">
                  <label>子 Agent 轮数（封顶）</label>
                  <input
                    type="number" className="form-input" min={1} max={500}
                    value={maStepsCap}
                    onChange={(e) => setMaStepsCap(Math.max(1, parseInt(e.target.value, 10) || 50))}
                  />
                </div>
                <div className="form-group">
                  <label>嵌套深度</label>
                  <input
                    type="number" className="form-input" min={1} max={4}
                    value={maDepth}
                    onChange={(e) => setMaDepth(Math.max(1, parseInt(e.target.value, 10) || 2))}
                    title="1=子 Agent 不可再派生；2=子可派孙，孙不可再派"
                  />
                </div>
                <div className="form-group">
                  <label>消息长度上限（字符）</label>
                  <input
                    type="number" className="form-input" min={100} max={100000}
                    value={maMsgChars}
                    onChange={(e) => setMaMsgChars(Math.max(100, parseInt(e.target.value, 10) || 8000))}
                  />
                </div>
                <div className="form-group">
                  <label>会议轮次</label>
                  <input
                    type="number" className="form-input" min={1} max={10}
                    value={maMeetingRounds}
                    onChange={(e) => setMaMeetingRounds(Math.max(1, parseInt(e.target.value, 10) || 3))}
                  />
                </div>
                <div className="form-group">
                  <label>治理档位</label>
                  <select
                    className="form-input" value={maCollabMode}
                    onChange={(e) => setMaCollabMode(e.target.value === "proactive" ? "proactive" : "explicit")}
                    title="显式：用户明确要求子 Agent/委派/并行时才派生（默认，省 token）；主动：能并行就并行"
                  >
                    <option value="explicit">显式（默认，明确要求才派生）</option>
                    <option value="proactive">主动（能并行就并行）</option>
                  </select>
                </div>
                <div className="form-group" style={{ gridColumn: "1 / -1" }}>
                  <label>协作模式</label>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <select
                      className="form-input" style={{ flex: "1 1 220px" }}
                      value={collabPolicy}
                      onChange={(e) => setCollabPolicy(e.target.value)}
                      title="协作模式决定 spawn_agent 的派生指引与行为钩子：内置为通用路由；安装的模式插件提供专项配方（会议/头脑风暴/流水线等）"
                    >
                      {collabModes.map((m) => (
                        <option key={m.name} value={m.name}>
                          {m.display_name}{m.source === "plugin" ? "（已安装插件）" : ""}
                        </option>
                      ))}
                      {!collabModes.some((m) => m.name === collabPolicy) && (
                        <option value={collabPolicy}>{collabPolicy}（模式未安装，保存后回退默认）</option>
                      )}
                    </select>
                    <button
                      className="btn-test" type="button"
                      onClick={() => {
                        const next = !collabInstallOpen;
                        setCollabInstallOpen(next);
                        if (next && !community) void fetchCommunity();
                      }}
                    >
                      ＋ 安装协作模式
                    </button>
                  </div>
                  {collabInstallOpen && (
                    <div className="skills-list" style={{ marginTop: 8 }}>
                      {/* 协作模式安装走 plugin 安装任务，进度卡就近展示在安装面板内
                          （否则要切到插件 tab 才能看到进度） */}
                      {installJob && installJob.kind !== "skill" && (
                        <InstallProgressCard job={installJob} onControl={controlInstallJob} />
                      )}
                      {communityBusy && <div className="mcp-empty-inline">正在拉取社区清单…</div>}
                      {!communityBusy && communityCollabModes.updates.length + communityCollabModes.fresh.length === 0 && (
                        <div className="mcp-empty-inline">✔ 7 个协作模式已内置且均为最新（社区有新版本时在此显示更新）</div>
                      )}
                      {communityCollabModes.updates.map(({ cp, currentVer, isLocal }) => {
                        const iconSrc = cp.icon
                          ? `https://raw.githubusercontent.com/laynepeng/lite-work-plugins/main/${cp.icon}`
                          : "";
                        return (
                          <div className="skill-item plugin-item" key={cp.name}>
                            <div className="plugin-item-body">
                              <div className="plugin-title-row">
                                {iconSrc && (
                                  <img className="collab-mode-icon" src={iconSrc}
                                    width={18} height={18} alt=""
                                    onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
                                )}
                                <span className="skill-item-name">{cp.name}</span>
                                <span className={`plugin-tag ${isLocal ? "local" : "builtin"}`}>
                                  {isLocal ? "本地" : "内置"}
                                </span>
                                <span className="plugin-ver-diff">v{currentVer} → <b>v{cp.version}</b></span>
                              </div>
                              <span className="plugin-desc-row" title={cp.description}>{cp.description}</span>
                            </div>
                            <div className="skill-item-actions">
                              <button
                                className="btn-update"
                                disabled={collabBusy === cp.name || !cp.path}
                                onClick={() => void installCollabMode(cp.name, cp.version)}
                              >
                                {collabBusy === cp.name ? "更新中…" : "更新"}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      {communityCollabModes.fresh.map((cp) => {
                        const iconSrc = cp.icon
                          ? `https://raw.githubusercontent.com/laynepeng/lite-work-plugins/main/${cp.icon}`
                          : "";
                        return (
                          <div className="skill-item plugin-item" key={cp.name}>
                            <div className="plugin-item-body">
                              <div className="plugin-title-row">
                                {iconSrc && (
                                  <img className="collab-mode-icon" src={iconSrc}
                                    width={18} height={18} alt=""
                                    onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }} />
                                )}
                                <span className="skill-item-name">{cp.name}</span>
                                <span className="plugin-tag new">未安装</span>
                                {cp.version && <span className="plugin-version">v{cp.version}</span>}
                              </div>
                              <span className="plugin-desc-row" title={cp.description}>{cp.description}</span>
                            </div>
                            <div className="skill-item-actions">
                              <button
                                className="btn-test"
                                disabled={collabBusy === cp.name || !cp.path}
                                onClick={() => void installCollabMode(cp.name, cp.version)}
                              >
                                {collabBusy === cp.name ? "安装中…" : "安装"}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      {collabMsg && (
                        <div className={`mcp-empty-inline ${collabMsg.ok ? "" : "mcp-error"}`}
                          style={{ color: collabMsg.ok ? undefined : "var(--red)" }}>
                          {collabMsg.ok ? "✔ " : "✗ "}{collabMsg.text}
                        </div>
                      )}
                    </div>
                  )}
                  <textarea
                    className="form-input"
                    style={{ marginTop: 8, minHeight: 72, fontFamily: "inherit", resize: "vertical" }}
                    placeholder="自定义协作配方（collab_recipe，高级用法）：填写后替换所选协作模式的内置指引，描述 spawn_agent 的派生策略与行为约定。留空 = 用模式默认。"
                    value={collabRecipe}
                    onChange={(e) => setCollabRecipe(e.target.value)}
                    title="优先级：会话覆盖 > collab_recipe > collab_policy > default"
                  />
                </div>
                <div className="form-group">
                  <label>进度账本间隔（轮）</label>
                  <input
                    type="number" className="form-input" min={1} max={20}
                    value={maLedgerInterval}
                    onChange={(e) => setMaLedgerInterval(Math.max(1, parseInt(e.target.value, 10) || 5))}
                    title="长程任务中每 N 轮用 list_agents 检查一次子 Agent 进度（提示词指引）"
                  />
                </div>
                <div className="form-group">
                  <label>落盘归档上限（条）</label>
                  <input
                    type="number" className="form-input" min={1} max={200}
                    value={maPersistMax}
                    onChange={(e) => setMaPersistMax(Math.max(1, parseInt(e.target.value, 10) || 20))}
                    title="会话 metadata 中 subagent_records 保留的最大条数（历史子 Agent 归档）"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
