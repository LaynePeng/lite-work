// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 lite-work contributors
//

// 与后端对齐的类型定义

/** 协作模式（/api/collab/modes）：内置策略 + 已安装模式插件 */
export interface CollabMode {
  name: string;
  display_name: string;
  description: string;
  source: "builtin" | "plugin";
  version: string;
  /** 插件自带图标（icon.svg 等）；null 时前端用内建图标回退 */
  icon_url?: string | null;
}

export interface AgentInfo {
  id: string;
  mode: "primary" | "subagent";
  description: string;
  model: string | null;
  temperature: number | null;
  tools: string[] | null;
  permissions: Record<string, string>;
  hidden: boolean;
  /** 自定义图标（emoji；空 = 前端回退默认映射） */
  icon?: string;
  /** 职责域权限模型：{域: "allow"|"deny"|"ask"}；null/缺省 = 跟随后端默认 */
  domains?: Record<string, "allow" | "deny" | "ask"> | null;
  /** 高级微调：额外放行的未映射工具（MCP / 插件动态工具） */
  extra_tools?: string[];
}

export interface ToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface Msg {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  queued?: boolean; // 任务运行中提交、待注入的补充指令（仅前端标记）
  /** 产生该消息的 Agent id（后端 AgentLoop 打标；历史消息可能缺失） */
  agent?: string;
  /** 消息产生时刻（Unix 毫秒，后端落盘；气泡外下方显示到秒）。
   *  本字段之前落盘的老消息没有该值 → 不显示时间（不伪造当前时间）。 */
  ts?: number;
}

// Agent 维护的任务 TODO 清单（todo_write 工具全量覆盖）
export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
  /** 最近一次状态/内容变化的时间戳（秒）；面板 hover 展示 */
  updated_at?: number;
}

export interface SessionInfo {
  session_id: string;
  created_at: number;
  updated_at: number;
  message_count: number;
  title: string;
  metadata: Record<string, unknown>;
  // —— 任务卡聚合字段（Goals 视图；后端可选返回，旧数据无这些字段）——
  /** TODO 看板进度摘要；无看板时缺省（前端退化为轻量卡） */
  todo_progress?: {
    total: number;
    done: number;
    /** in_progress 项内容 */
    current: string;
    /** 接下来的 pending 项（最多 2 个） */
    next: string[];
  };
  /** 最近活动摘要（最后一个工具调用或助手文本）；无则缺省 */
  last_activity?: { summary: string; ok: boolean | null; tool: string };
  /** 历史子 Agent 归档数（会话 metadata subagent_records） */
  subagent_count?: number;
  /** 任务 Tab 置顶（metadata.pinned；排序：运行中 → pinned → 更新时间倒序） */
  pinned?: boolean;
  /** 交付物指针（P3）：TODO 全部完成时聚合的根目录顶层文件快照（mtime 倒序） */
  deliverables?: { name: string; mtime: number }[];
  /** 项目徽标（Goals 全局视图）：落盘目录名称 + 类型；个人区 kind=personal */
  project?: { name: string; kind: "code" | "project" | "personal" };
  /** 本进程运行期的会话累计成本（跨重启无值）；美元 */
  cost_usd?: number | null;
  /** 是否有任务正在执行（TaskManager active_for_session） */
  running?: boolean;
}

/** 最近打开的项目（侧边栏「项目」页签） */
export interface RecentProject {
  path: string;
  name: string;
  /** code=代码仓库 / project=通用项目 */
  kind: "code" | "project";
  is_git: boolean;
  /** 已置顶（显示在最近列表最前，不受打开时间排序影响） */
  pinned: boolean;
  opened_at: string;
}

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** 职责域（edit/execute/read/…；多级工具分组展示用，旧后端无此字段） */
  domain?: string;
}

// 目录树条目（/api/workspace/tree-json）
export interface TreeEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  status?: string | null; // git 状态字母: A/M/D/U/R/C
  has_changes?: boolean; // 目录下是否包含改动
}

export interface TreeResponse {
  workspace: string;
  path: string;
  git: { branch: string | null; has_repo: boolean };
  entries: TreeEntry[];
}

export interface Stats {
  input_tokens: number;
  output_tokens: number;
  tool_calls: number;
  turns: number;
  blocked: number;
  cost_estimate: number;
  status: string;
}

export interface ServerStatus {
  version: string;
  workspace: string | null;
  model: string;
  base_url: string;
  api_key_configured: boolean;
  active_tasks: number;
  sessions_count: number;
  token_auth: boolean;
  active_provider?: string;
}

/** models.dev 元数据缓存状态（GET /api/model-meta） */
export interface ModelMetaStatus {
  /** 缓存存在且未过期；false 时上下文窗口走内置表、成本走回退定价 */
  cached: boolean;
  /** 已索引的「供应商/模型」条目数 */
  models: number;
  /** 缓存文件年龄（秒）；无缓存为 null */
  age_seconds: number | null;
  /** 无缓存或超过 TTL（前端提示「建议同步」，不强制） */
  stale?: boolean;
}

/** 定价插件里的单个官方数据源状态（同步步骤逐行呈现） */
export interface PricingSourceStatus {
  id: string;
  label: string;
  url: string;
  cached: boolean;
  models: number;
  age_seconds: number | null;
  stale: boolean;
  snapshot_date?: string | null;
  /** 同步中/刚完成的瞬时状态（仅前端维护） */
  pending?: boolean;
  error?: string | null;
  elapsed_ms?: number;
}

export interface PricingStatus {
  models_dev: ModelMetaStatus;
  /** 定价插件信息；未安装为 null */
  provider: { name: string; version: string; description: string; source: string } | null;
  sources: PricingSourceStatus[];
  /** 当前「建议同步」判定窗口（天；0=永不过期）——由主程序配置，插件源与 models.dev 共用 */
  check_ttl_days?: number;
}

export interface SessionModel {
  provider: string;
  model: string;
}

export interface SessionModelResponse {
  override: SessionModel | null;
  effective: SessionModel;
}

export interface AppConfig {
  max_steps: number;
  token_budget: number;
  tool_timeout: number;
  llm_timeout?: number;
  subagent_timeout?: number;
  auto_approve: boolean;
  context_full_turns?: number;
  pricing: { input_per_mtok: number; output_per_mtok: number; cache_hit_per_mtok?: number };
  /**
   * 「价格检查过期」窗口（天）：超过它就提示「建议同步」；0 = 永不过期。
   * 判定在主程序侧，同时作用于 models.dev 与定价插件各官方源（纯展示策略，
   * 不影响联网行为——数据始终手动同步）。
   */
  pricing_check_ttl_days?: number;
  /** 技能权限规则：glob 模式 → allow/deny/ask */
  skill_permissions?: Record<string, "allow" | "deny" | "ask">;
  /** Skills zip 导入大小上限（MB） */
  max_zip_size_mb?: number;
  /** triggers 匹配模式：substring | advanced */
  skill_trigger_mode?: "substring" | "advanced";
  /** 证据收据 reducer：小模型名（空=停用）；provider 留空用当前默认供应商 */
  reducer_model?: string;
  reducer_provider?: string;
  /** 聊天区展示折叠阈值（轮数/消息数任一超限即折叠；数据不删，仅 UI 折叠） */
  chat_fold_turns?: number;
  chat_fold_messages?: number;
  /**
   * 界面偏好（侧栏 / 右栏宽度 px、侧栏页签）：存**后端** config 而非 localStorage——
   * 桌面端 Core 每次启动端口随机（serve --port 0），渲染层 origin 随之变化，
   * localStorage 按 origin 隔离会读不回（表现为「改了、重开又变回去」）。
   * `sidebarTab` 用宽松 string，取值合法性由前端校验（isSidebarTab）。
   * `theme`：UI 主题（classic 深色 / swiss 瑞士纸白），合法性由前端校验。
   */
  ui_prefs?: { sidebar?: number; toolPanel?: number; sidebarTab?: string; theme?: string; outputMode?: string };
  // 多智能体配置（docs/multi-agent-design.md §3）
  max_parallel_agents?: number;
  agent_total_limit?: number;
  agent_max_steps?: number;
  agent_max_steps_cap?: number;
  agent_spawn_depth?: number;
  agent_message_max_chars?: number;
  agent_meeting_rounds?: number;
  agent_ledger_interval?: number;
  agent_persist_max?: number;
  /** 治理档位：explicit（默认，明确要求才派生）| proactive（主动并行委派） */
  agent_collab_mode?: "explicit" | "proactive";
  /** 协作模式（default/review/已安装模式插件的 mode_name）与自定义配方文本 */
  collab_policy?: string;
  collab_recipe?: string;
  /**
   * 效率与诊断机制（v1.6.0 + W7 轨迹）。默认全开（轨迹除外——低频持久化需求，
   * 默认关闭，设置页手动开启）。对正在运行的任务不生效，下一个任务生效。
   */
  /** 观察打包：大工具结果「先全文后占位符」，obs_recall 分页召回 */
  observation_pack?: boolean;
  /** 压缩经济学决策（写入成本+缓存债 vs 剩余轮数收益） */
  compaction_economics?: boolean;
  /** 工具/技能指标：只记结构化计数（工具名/成败/耗时），不落参数与正文 */
  tool_metrics?: boolean;
  /** Agent 轨迹（W7）：持久化执行轨迹 JSONL（~/.lite-work/trajectories/），供复盘/评测/审计 */
  trajectory_enabled?: boolean;
  /** 出网代理（分流）：scope ∈ llm/webfetch/meta/market/mcp/shell */
  proxy?: {
    enabled: boolean;
    url: string;
    scope: string[];
    bypass: string[];
    /** TLS 证书校验（默认 true；false = 关闭，仅自签/MITM 环境用） */
    ssl_verify?: boolean;
  };
  /** 完成证据门禁：off 不评估 | advisory（默认）只记录不打断 | enforced 未通过不收尾 */
  completion_gate?: "off" | "advisory" | "enforced";
  /** enforced 模式下「再给一轮补证据」的最大次数（防死循环） */
  completion_gate_retries?: number;
  /** 并行工具执行：auto（只读轮并行，默认）| always | never */
  parallel_tool_calls?: "auto" | "always" | "never";
  /** LLM 瞬时故障（超时/网络/限流/5xx）自动重试次数 */
  llm_retries?: number;
  /** 流式空闲看门狗（秒）：连续 N 秒无任何 chunk 视为连接卡死，可重试 */
  llm_idle_timeout?: number;
  /** 审批卡等待上限（秒）：超时自动拒绝 */
  approval_timeout?: number;
}

/** 最近一次 LLM 调用的用量（与「本任务累计」区分：每轮都会把整段上下文重发）。 */
export interface ContextCallStats {
  prompt_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cache_miss_tokens: number;
  cost_estimate?: number;
  /** 首字延迟（毫秒）：请求发出 → 第一个增量块 */
  ttft_ms?: number | null;
  /** 生成窗口（毫秒）：首块 → 末块（排除首字等待，速度的主口径） */
  gen_ms?: number | null;
  /** 端到端（毫秒）：请求发出 → 末块（含首字，贴近体感） */
  e2e_ms?: number | null;
  /** 本轮生成速度 tok/s = 输出 tokens ÷ 生成窗口 */
  tps_gen?: number | null;
  /** 本轮端到端速度 tok/s = 输出 tokens ÷ 端到端耗时 */
  tps_e2e?: number | null;
  /** 速度是否来自字符估算（供应商没返回 usage 时为 true） */
  tps_estimated?: boolean;
}

/** llm:progress：流式生成中的实时速度（估算值，节流约 400ms 一次） */
export interface LiveSpeedStats {
  est_tokens: number;
  chars: number;
  chunks: number;
  ttft_ms: number | null;
  gen_ms: number | null;
  tps: number | null;
}

export interface ContextTaskStats {
  /** 以下均为「本任务累计」（跨轮累加，≈ 轮数 × 单轮上下文） */
  prompt_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cache_miss_tokens: number;
  cache_hit_rate: number | null;
  compression_count: number;
  compressed_tokens: number;
  usage_ratio: number | null;
  /** 当前上下文水位（最近一次调用实际发出的 prompt tokens） */
  last_prompt_tokens?: number;
  /** 本任务已执行的 LLM 轮数 */
  turns?: number;
  tool_calls?: number;
  blocked?: number;
  cost_estimate?: number;
  /** 最近一次调用的用量与成本 */
  last?: ContextCallStats;
  /** 本任务平均生成速度（tok/s）与计入平均的轮数 */
  avg_tps?: number | null;
  speed_turns?: number;
}

/** 实际计费单价（每 M token，美元） */
export interface ContextPricing {
  input_per_mtok: number;
  output_per_mtok: number;
  cache_hit_per_mtok: number;
  /** 价格来源：official:deepseek / snapshot:deepseek / models.dev / override / config */
  source?: string;
  /** 价格数据年龄（秒）；内置快照/回退价为 null */
  source_age_seconds?: number | null;
  /** 数据已过期（前端提示去设置页同步） */
  stale?: boolean;
  /** 分时供应商的空闲档（DeepSeek：空闲时段半价） */
  off_peak?: { input_per_mtok: number; output_per_mtok: number; cache_hit_per_mtok: number };
  /** 当前是否处于空闲时段（按计价时刻判断） */
  off_peak_active?: boolean;
}

/** 效率机制节省台账（本任务累计） */
export interface ContextMechanisms {
  /** 观察打包：占位符替换省下的 tokens */
  obs_saved_tokens: number;
  /** 被打包的结果条数 */
  obs_packed: number;
  /** 证据收据：压缩省下的 tokens */
  reducer_saved_tokens: number;
  /** 证据收据是否启用（opt-in：config.reducer_model 为空即停用） */
  reducer_enabled?: boolean;
  /** 最近一次压缩决策理由（economics/window_protection/deferred_economic…） */
  compaction_reason: string | null;
}

/** 上下文水位历史点（前端在每轮 context:stats 时追加，供趋势图用） */
export interface ContextHistoryPoint {
  /** 该轮实际发出的 prompt tokens（≈ 当前上下文水位） */
  p: number;
  /** 该轮生成速度（tok/s）：无计量/无生成窗口时为 undefined（趋势图跳过该点） */
  tps?: number | null;
}

export interface ContextSessionStats {
  prompt_tokens: number;
  output_tokens: number;
  cache_hit_tokens: number;
  cache_miss_tokens: number;
  cache_hit_rate: number | null;
  compression_count: number;
  compressed_tokens: number;
  /** 最近一次压缩后的水位（手动压缩后写入，供面板 GET 刷新时还原环形） */
  last_prompt_tokens?: number;
  tool_calls?: number;
  blocked?: number;
  cost_estimate?: number;
}

export interface ContextStats {
  model: string;
  context_window: number;
  task?: ContextTaskStats;
  session: ContextSessionStats;
  /** 预估成本使用的单价（models.dev per-model 或配置回退价） */
  pricing?: ContextPricing;
  /** 效率机制节省台账（v1.6.0：观察打包 / 证据收据 / 压缩决策） */
  mechanisms?: ContextMechanisms;
}

export interface LLMProviderMeta {
  id: string;
  name: string;
  kind: "openai" | "anthropic";
  models: string[];
  default_base_url: string;
  has_key: boolean;
  model: string;
  /** 支持 reasoning_effort 的模型列表（provider_meta 返回） */
  reasoning_models?: string[];
  /** 当前选中模型是否支持推理控制 */
  reasoning_supported?: boolean;
}

export interface LLMProviderSettings {
  api_key: string;
  has_key: boolean;
  base_url: string;
  model: string;
  models: string[];
  name?: string;
  temperature: number;
  /** 推理强度控制：""（关闭）/ "low" / "medium" / "high" */
  reasoning_effort?: string;
  context_window?: number | null;
  custom_headers?: Record<string, string>;
}

export interface LLMConfig {
  active: string;
  providers: Record<string, LLMProviderSettings>;
  /** 推理内容回传策略（DeepSeek/Kimi/GLM 系的 thinking 模式契约） */
  reasoning_replay?: ReasoningReplayConfig;
}

/**
 * 思考模式推理回传策略。
 *
 * 背景：DeepSeek 系的思考模式要求带 tools 的请求里，当前轮的
 * assistant(tool_calls) 必须回带 `reasoning_content`，否则
 * `400 The reasoning_content in the thinking mode must be passed back to the API`。
 * 反向地，Mistral/Cerebras 等严格网关会因该字段多余而 422——故按名单分流。
 */
export interface ReasoningReplayConfig {
  /** auto=按内置名单（默认）/ always=全局开启 / never=全局关闭 */
  mode?: "auto" | "always" | "never";
  /** 追加需要回传的供应商 id（自定义/中转网关） */
  providers?: string[];
  /** 追加模型名子串（大小写不敏感，命中即回传） */
  model_hints?: string[];
  /** 从名单剔除（内置判定误伤严格网关时自救） */
  exclude_providers?: string[];
}

/** SSE 连接状态：idle=无任务 / connecting=连接中 / connected=已连接（绿） /
 *  reconnecting=断线重连中（黄，原生或指数退避） / lost=重连耗尽（红，任务仍在后端） */
export type SseConnState = "idle" | "connecting" | "connected" | "reconnecting" | "lost";

export type SSEEvent =
  | { type: "message:added"; data: { message: Msg } }
  | { type: "llm:stream"; data: { chunk: string; channel?: string } }
  | { type: "llm:progress"; data: LiveSpeedStats }
  | { type: "llm:turn_start"; data: { turn: number } }
  | { type: "llm:retry"; data: { attempt: number; max_retries: number; reason: string; wait: number } }
  | { type: "tool:before_execute"; data: { toolName: string; args: unknown; callId?: string; timeoutMs?: number } }
  | { type: "tool:after_execute"; data: { toolName: string; durationMs: number; status: string; result?: string; callId?: string } }
  | { type: "approval:request"; data: { id: string; action: string; reason: string; rememberable?: boolean; judge_opinion?: JudgeOpinion | null } }
  | { type: "approval:resolved"; data: { id: string; approved: boolean; by?: string } }
  | { type: "task:start"; data: { session_id: string } }
  | { type: "task:done"; data: { content: string; stats: Stats } }
  | { type: "task:error"; data: { message: string } }
  | { type: "stats:update"; data: Stats }
  | { type: "context:stats"; data: ContextStats }
  | { type: "worktree:merge"; data: {
      name: string; branch: string; phase: string;
      conflicts: string[]; files: number; commits: number; message: string;
    } }
  | { type: "subagent:started"; data: { task: string; role: string; subagentId?: string; callId?: string | null } }
  | { type: "subagent:progress"; data: SubAgentProgressEvent }
  | { type: "subagent:completed"; data: SubAgentCompletedData }
  | { type: "skill:loaded"; data: { names: string[] } }
  | { type: "chat:queued"; data: { text: string; count: number } }
  | { type: "todo:updated"; data: { todos: TodoItem[] } }
  | { type: "question:request"; data: { id: string; question: string; options: string[] } }
  | { type: "question:resolved"; data: { id: string; answer: string } }
  | { type: "agent:closed"; data: { agentId: string; by?: string } };

// 子 Agent 实时进度事件（命名空间转发自隔离 kernel）
export interface SubAgentProgressEvent {
  subagentId: string;
  role: string;
  callId: string | null;
  kind: "llm:turn_start" | "tool:before_execute" | "tool:after_execute" | "llm:stream";
  turn?: number;
  tool?: string;
  brief?: string;
  status?: string;
  durationMs?: number;
  /** llm:stream 时携带的文本块 */
  text?: string;
}

export interface SubAgentCompletedData {
  task: string;
  role: string;
  subagentId?: string;
  callId?: string | null;
  tokens_used?: number;
  turns?: number;
  summary?: string;
  /** 完成态："completed"（正常收敛）/ "errored"（LLM 失败、超时、步数耗尽等） */
  status?: "completed" | "errored";
  /** errored 时的错误摘要（completed 时为空/undefined） */
  error?: string | null;
}

// 子 Agent 活动卡片（嵌在 spawn_sub_agent 工具卡内渲染）
export interface SubAgentStep {
  tool: string;
  brief?: string;
  status: "running" | "done" | "error" | "cancelled";
  durationMs?: number;
}

export interface SubAgentProgress {
  subagentId: string;
  role: string;
  task: string;
  turn: number;
  steps: SubAgentStep[];
  /** interrupted = Core 重启时仍在运行（工作被中断，需要人决定重派或接管） */
  status: "running" | "done" | "error" | "interrupted";
  summary?: string;
  tokens?: number;
  /** 子 Agent 实时流式文本（llm:stream 累积） */
  streaming_text?: string;
  /** 派生时间戳（Agents 看板运行时长显示） */
  startedAt?: number;
  /** 合作模式（编排者声明，看板按模式分组渲染）：orchestrate/pipeline/brainstorm/debate */
  mode?: string;
  /** 改动文件清单（review gate：完成卡片「待审查」徽标数据源） */
  changedFiles?: string[];
}

/** 后端 list_agents 返回的子 Agent 状态（前端通过 API 同步，非 SSE 事件）。 */
export interface SubAgentStatus {
  agent_id: string;
  nickname: string;
  role: string;
  status: string;
  task: string;
  tokens: number;
  turns: number;
  changed_files: string[];
  summary: string;
  /** 合作模式（orchestrate/pipeline/brainstorm/debate）；缺省=orchestrate（旧数据） */
  mode?: string;
  /** 嵌套深度（1=主 Agent 直接派生）；子 Agent 树按此缩进；缺省=1 */
  depth?: number;
}

// Electron 注入的原生能力（浏览器模式下不存在）
export interface LiteWorkBridge {
  platform: string;
  version: string;
  openProject: () => Promise<{ ok: boolean; url?: string; workspace?: string; error?: string }>;
  /** 新开一个窗口（内含独立本地 Core；项目在新窗口里再选） */
  openNewWindow: () => Promise<{ ok: boolean; url?: string; workspace?: string; error?: string }>;
  /** 旧名兼容（旧打包版主进程只认这个名字） */
  openProjectNewWindow?: () => Promise<{ ok: boolean; url?: string; workspace?: string; error?: string }>;
  /** 通用目录选择（不切换工作区）；用户取消返回 error: "cancelled" */
  chooseDirectory: () => Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 重启当前窗口的本地 Core（插件变更后换取全新进程状态）；成功后页面整页刷新 */
  restartCore: () => Promise<{ ok: boolean; url?: string; error?: string }>;
  /** 探测本地 Core 是否仍存活（exit 事件漏接时的兜底复核） */
  probeCore?: () => Promise<{ ok: boolean; status?: number; reason?: string; error?: string }>;
  /**
   * 订阅「Core 意外退出」。收到后应提示用户（并可一键重启）——
   * 此前 Core 崩溃完全静默，界面只是「不动」，日志也没有记录。
   * 返回取消订阅函数。
   */
  onCoreLost?: (listener: (info: CoreLostInfo) => void) => () => void;
  /** 用系统默认应用打开工作区内的文件（非代码文件） */
  openFile: (path: string) => Promise<{ ok: boolean; error?: string }>;
  /** 在系统文件管理器中定位（高亮显示）工作区内的文件 */
  showInFolder: (path: string) => Promise<{ ok: boolean; error?: string }>;
  /** 富块导出：「另存为」对话框 + 写入（base64；路径只来自用户原生选择） */
  saveFile?: (options: {
    defaultName?: string;
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
    base64: string;
  }) => Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 富块导出：把 base64 内容写进工作区文件（导出到项目用） */
  writeWorkspaceFile?: (relPath: string, base64: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
  /** 渲染进程通过 HTTP 切换工作区成功后，同步 Electron 主进程的窗口 workspace（终端 cwd 依赖它） */
  workspaceChanged: (workspace: string) => void;
  terminalStart: (cols?: number, rows?: number) => Promise<{ ok: boolean; error?: string }>;
  terminalInput: (data: string) => void;
  terminalResize: (cols: number, rows: number) => void;
  terminalStop: () => void;
  onTerminalData: (listener: (data: string) => void) => () => void;
  onTerminalExit: (listener: (code: number) => void) => () => void;
  onShowAbout: (listener: () => void) => () => void;
  /** 局域网共享状态（client.json lanShare + 当前 Core 的局域网直连信息） */
  getLanShare: () => Promise<LanShareInfo>;
  /** 开关局域网共享（写 client.json；需重启 Core 生效） */
  setLanShare: (enabled: boolean) => Promise<{ ok: boolean; error?: string }>;
  /** 从某内网地址探测本 Core 是否可达（主进程发起，流经真实网卡） */
  probeLanShare?: (ip: string) => Promise<LanProbeResult>;
  /** Core 连接：当前模式（local/remote + 显示名）与已保存的远程列表 */
  getCoreMode: () => Promise<CoreModeInfo>;
  /** 添加/覆盖一个远程 Core 配置（同 URL 覆盖）。返回 { ok, cores } */
  coreAdd: (entry: CoreEntry) => Promise<{ ok: boolean; error?: string; cores?: CoreEntry[] }>;
  /** 移除远程 Core 配置；删的是当前连接时下次启动回本地。返回 { ok, cores } */
  coreRemove: (url: string) => Promise<{ ok: boolean; cores?: CoreEntry[] }>;
  /** 切换连接（url 空 = 回本地），成功后应用自动重启。返回 { ok, restarting } */
  coreSwitch: (url: string) => Promise<{ ok: boolean; error?: string; restarting?: boolean }>;
  /** 标题栏窗口控件配色跟随 UI 主题（Windows/Linux titleBarOverlay） */
  setTitleBarTheme?: (theme: "classic" | "swiss" | "neubrutalism" | "handdrawn") => void;
}

/** 已保存的远程 Core 配置（client.json cores 数组项） */
export interface CoreEntry {
  name: string;
  url: string;
  token: string;
}

/** 「Core 连接」状态：mode + 当前远程显示名 + 已保存列表 */
export interface CoreModeInfo {
  mode: "local" | "remote";
  /** 远程显示名（本地模式为空） */
  label: string;
  url: string;
  cores: CoreEntry[];
}

/**
 * Core 意外退出事件（主进程 `core-lost` 通道）。
 *
 * 为什么单独存在：Core 就绪后崩溃此前没有任何观测点——窗口照旧显示，
 * 只是所有请求都失败，日志也一行不留。用户侧表现为「闪退 / 卡住不动」，
 * 但无从定位。这个事件把「Core 死了」变成用户可见、可操作的事实。
 */
export interface CoreLostInfo {
  /** 进程退出码；被信号杀死时为 null */
  code: number | null;
  /** 终止信号（如 SIGSEGV / SIGKILL）；正常退出为 null */
  signal: string | null;
  /** Core 从启动到退出的存活时长（毫秒）——判断「启动即崩」还是「跑一阵才崩」 */
  uptimeMs: number;
  /** 当前是否为本地模式（本地才支持一键重启） */
  restartable: boolean;
}

/** 「手机 / 局域网」面板数据：enabled=false 时 url/token 为空。 */
export interface LanShareInfo {
  enabled: boolean;
  /** 当前窗口是否跑着本地 Core（client.json 远程直连时为 false，功能不适用） */
  localCore: boolean;
  /** 当前这个 Core 进程是否**真的**按共享参数起来了（绑 0.0.0.0）。
   *  仅 enabled=true 不够：改了开关但没重启时配置是 true、进程仍绑 127.0.0.1，
   *  此时展示的二维码不可能连通——面板据此区分「已生效 / 未生效」。 */
  applied: boolean;
  /** 局域网直连 URL（http://<内网IP>:<端口>）；未开启为空 */
  url: string;
  /** 连接令牌（Core 自动生成）；未开启为空 */
  token: string;
  /** 本机全部内网 IPv4（多网卡多地址时都展示） */
  ips: string[];
  /** 网段明细（与 ips 同序）：iface 网卡名，kind=hotspot 即 iPhone 个人热点 */
  addresses: LanAddress[];
  /** 当前 Core 实际监听端口（0 = 尚未启动/未知） */
  port: number;
}

/** 一个可供手机连接的本机地址 */
export interface LanAddress {
  ip: string;
  /** 网卡名（en0 / vEthernet…），仅用于排查时对照 */
  iface: string;
  /** hotspot = iPhone 个人热点网段（172.20.10.0/28） */
  kind: "hotspot" | "lan";
  /** 展示文案：热点 / 网络 */
  label: string;
}

/** 局域网连通性探测结果（主进程从内网地址请求 /api/health） */
export interface LanProbeResult {
  ok: boolean;
  /** unreachable=无人应答（防火墙/热点隔离）；bad-status=有应答但非本 Core；
   *  not-local=非本机地址；no-core=无本地 Core */
  reason?: "unreachable" | "bad-status" | "not-local" | "no-core";
  target?: string;
  error?: string;
  version?: string;
}

declare global {
  interface Window {
    liteWork?: LiteWorkBridge;
  }
}

// 显示模型：工具卡片
export interface ToolCardInfo {
  id: string;
  name: string;
  args: unknown;
  status: "running" | "done" | "cancelled" | "error";
  durationMs?: number;
  /** 工具开始执行的本地时间戳（ms）：运行中卡片显示实时已用时 */
  startedAt?: number;
  /** 后端下发的超时毫秒数：running 卡片据此设「疑似卡死」看门狗 */
  timeoutMs?: number;
  result?: string;
  callId?: string;
  subagent?: SubAgentProgress;
}

// 按 SSE / 会话消息原始顺序排列的工作时间线
export type WorkItem =
  | { type: "text"; id: string; content: string; agent?: string; ts?: number }
  | { type: "tool"; id: string; card: ToolCardInfo }
  | { type: "activity"; id: string; tools: ToolCardInfo[] };

// 文件读取响应（/api/fs/read）
export interface FileReadResponse {
  path: string;
  content: string;
  language: string;
  lines: number;
  size: number;
  diff: string;
}

// 素材列表项（/api/uploads；Composer 的 # 引用面板数据源。
// v2 结构：交付物直接放项目根目录走文件树，不再有产出物收件箱）
export interface UploadItem {
  name: string;
  /** 工作区相对路径（素材/ 下） */
  path: string;
  source: "uploads";
  size: number;
  mtime: string;
}

// 办公文件预览响应（/api/files/preview）
export type FilePreviewResponse = {
  name: string;
  kind: "media";
  media_type: string;
  raw_url: string;
} | {
  name: string;
  kind: "table";
  sheet: string;
  sheets: string[];
  rows: string[][];
  truncated: boolean;
} | {
  name: string;
  kind: "text";
  text: string;
  truncated: boolean;
} | {
  name: string;
  kind: "slides";
  slides: { title: string; bullets: string[] }[];
};

// Tab 项：对话 / 文件 / PPT 编辑器 / PPT 模板
export interface TabItem {
  id: string;
  kind: "chat" | "file" | "ppt" | "ppt-tpl";
  title: string;
  // chat tab
  sessionId?: string;
  modelOverride?: SessionModel | null;
  // file tab
  filePath?: string;
  fileLanguage?: string;
  fileContent?: string;
  fileDiff?: string;
  // ppt tab（kind="ppt"）：ppt_edit 工具 op=open 返回的工作区名 + 源文件
  pptProject?: string;
  pptSource?: string;
}

/** 输入框草稿（Composer 托管给 App）：按页签 id 存，切页签/切非对话页签都不丢。 */
export interface ComposerDraft {
  text: string;
  pasteBlocks: { id: number; text: string; lines: number }[];
}

/** /api/approvals/pending 返回的单条挂起审批（SSE 重连/轮询兜底补卡用）。
 *
 * session_id：审批归属会话（子 Agent 的审批后端以 root_session_id=主会话上报，
 * 前端按当前活跃会话 id 过滤即可命中）。 */
/** 审批卡内可编辑草稿（邮件 WYSIWYG 确认卡等）。kind 标识渲染器。 */
export interface ApprovalDraft {
  kind: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
  html?: string;
  attachments?: string[];
  [k: string]: unknown;
}

export interface PendingApprovalInfo {
  id: string;
  action: string;
  reason: string;
  rememberable?: boolean;
  session_id?: string;
  draft?: ApprovalDraft | null;
  judge_opinion?: import("./types").JudgeOpinion | null;
}

// 单个会话的独立状态
export interface ChatSessionState {
  messages: Msg[];
  streaming: { items: WorkItem[]; turn?: number } | null;
  running: boolean;
  turn: number;
  stats: Stats | null;
  contextStats: ContextStats | null;
  /** 每轮 context:stats 的水位轨迹（最近 60 点，供面板趋势图） */
  contextHistory: ContextHistoryPoint[];
  /** 流式生成中的实时速度（llm:progress，估算值）；任务结束/新任务开始时清空 */
  liveSpeed?: LiveSpeedStats | null;
  error: string | null;
  // 审批队列：并行工具可同时挂起多个审批请求
  pendingApprovals: { id: string; action: string; reason: string; rememberable?: boolean; judge_opinion?: JudgeOpinion | null; draft?: ApprovalDraft | null }[];
  // 任务完成后归档的子 Agent 活动卡（会话级内存态，刷新即失）
  subAgentRecords: SubAgentProgress[];
  /** Agents 看板（右面板 Agents tab）：竖排 kanban，运行中→已完成 卡片流动；会话级累积不随 TTL 清除 */
  agentBoard: SubAgentProgress[];
  stalled: boolean;
  /** SSE 连接状态：绿=已连接 / 黄=重连中 / 红=失联 */
  sseState?: SseConnState;
  modelOverride?: SessionModel | null;
  effectiveModel?: SessionModel;
  skillLoaded?: string[];
  // 任务 TODO 清单（todo_write 工具推送，任务结束后保留展示）
  todos: TodoItem[];
  /** 待回答的提问（ask_user 工具） */
  pendingQuestions?: { id: string; question: string; options: string[]; multiSelect?: boolean }[];
  /** 当前会话的推理强度（""=关闭 / "low" / "medium" / "high" / "max"） */
  reasoningEffort?: string;
  /** 待发送队列：任务运行中追加的消息，任务完成后逐一发送（类似 Codex） */
  /** 会话目标（/goal 设置）：持久化于会话 metadata，注入每个任务 system prompt */
  goal?: string | null;
  /** 会话协作模式（对话框选择器）：持久化于会话 metadata，覆盖全局 collab_policy */
  collabMode?: string | null;
  /** 目标循环（/loop）：任务结束后自动续发推进指令，直至 [GOAL_COMPLETE] 或达上限 */
  loopEnabled?: boolean;
  loopMax?: number;
  loopCount?: number;
  /** 自动继续（/continue）：任务结束后 TODO 有未完成项 → 自动续推（上限 N 轮） */
  autoContinue?: boolean;
  autoContinueCount?: number;
  /** 任务结束时 TODO 仍有未完成项（未开 autoContinue 时展示「继续」按钮） */
  unfinished?: boolean;
  /** 隔离工作树（/worktree）：任务在独立 worktree 执行，主工作区不受影响 */
  worktreeEnabled?: boolean;
  /** worktree 变更状态（评审卡数据源；任务结束时轮询刷新） */
  worktreeStatus?: WorktreeStatus | null;
  /** 合并冲突文件列表（AI/手动合并后主工作区仍有冲突时展示） */
  worktreeConflicts?: string[];
  /** AI 合并进度（worktree:merge 事件；merged/failed 后短暂保留再清理） */
  worktreeMerge?: { phase: string; conflicts: string[]; files: number; commits: number; message: string } | null;
  pendingQueue: string[];
}

/** 隔离工作树状态（GET /api/sessions/{id}/worktree）。 */
export interface WorktreeStatus {
  exists: boolean;
  enabled?: boolean;
  branch?: string;
  path?: string;
  files?: { status: string; path: string }[];
  /** 尚未提交的改动（harvest 会自动提交到分支） */
  pending?: { status: string; path: string }[];
  adds?: number;
  dels?: number;
  /** 分支上已有的提交数（相对基点） */
  commits?: number;
  /** 合并目标：主工作区当前分支（worktree 的改动会 merge 到这里） */
  main_branch?: string;
  /** 主工作区当前 HEAD */
  main_head?: string;
  /** 本 worktree 分支的基点 */
  base?: string;
  /** 本 worktree 分支的 tip（画分支树用） */
  head?: string;
  /** 主分支是否已前进（其他会话合并过 → 本分支基于旧提交，合并可能冲突） */
  behind?: boolean;
}

// ---------------------------------------------------------------- 后台命令

export interface BackgroundTaskInfo {
  task_id: string;
  command: string;
  running: boolean;
  elapsed: number;
  exit_code: number | null;
}

/** 同项目排队中的任务（还没启动）：后台面板展示「谁在等谁」 */
export interface QueuedTaskInfo {
  task_id: string;
  session_id: string;
  prompt: string;
  /** 在本项目队列里的序号（1 = 下一个跑） */
  position: number;
  /** 前面还有几个（含正在跑的那个） */
  waiting_behind: number;
  /** 已等待秒数 */
  waiting: number;
  /** 归一化的项目路径（同组展示用） */
  project: string;
}

// ---------------------------------------------------------------- Skills 管理与命令

export interface SkillInfo {
  name: string;
  description: string;
  dirName: string;
  path: string;
  scope: "workspace" | "user";
  writable: boolean;
  triggers: string;
  /** SKILL.md frontmatter 可选版本号（社区技能更新对比用，缺失为空） */
  version?: string;
  /** 权限动作：allow（默认）/ deny（对 Agent 隐藏）/ ask（使用前需确认） */
  permission?: "allow" | "deny" | "ask";
}

export interface SkillDepsReport {
  pip?: { ok?: boolean; stdout?: string; stderr?: string; error?: string } | null;
  npm?: { ok?: boolean; stdout?: string; stderr?: string; error?: string } | null;
  env?: { ok?: boolean; action?: string; error?: string } | null;
}

export interface CommandInfo {
  name: string;
  description: string;
  argsHint: string;
  kind: "builtin" | "skill";
}

// ---------------------------------------------------------------- MCP 配置

export interface MCPServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  enabled?: boolean;
}

export interface MCPServerStatus {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  connected: boolean;
  error?: string | null;
  tools: string[];
}

export interface MCPStatus {
  servers: MCPServerStatus[];
}

// ---------------------------------------------------------------- Plugins 管理

/** 判定类插件在工具执行前给出的结构化风险意见（渲染在审批卡上）。
 *  **中立概念**：核心只按字段渲染，插件名由插件放在 `source` 里。 */
export interface JudgeOpinion {
  /** 意见来源的展示名（由插件自报，如 "Jev"）；缺省显示"判定" */
  source?: string;
  /** 风险等级文案：低风险 / 中风险 / 高风险 */
  level: string;
  /** 原语结论：allow / confirm / block */
  choice: string;
  /** 置信度 0–1 */
  confidence: number;
  /** 采信阈值 */
  threshold?: number;
  /** 一句话理由 */
  why?: string;
  /** 各选项概率分布（choice 原语才有） */
  probabilities?: Record<string, number>;
  /** 产出该意见的模型版本 */
  model?: string;
}

export interface PluginInfo {
  name: string;
  path: string;
  is_dir: boolean;
  tools: string[];
  /** 插件声明移除的工具（内置或其他插件的） */
  removed_tools?: string[];
  description: string;
  version?: string;
  source?: string;
  /** 插件类别：collab=协作模式（进模式选择器，不注册工具）/ tool=工具插件 */
  kind?: "tool" | "collab";
  /** 通用插件 UI 协议：声明式设置项与右栏面板（插件无需改前端即可带配置/面板） */
  contributes?: {
    settings?: PluginSettingSpec[];
    panels?: { id: string; title: string; icon?: string }[];
  };
  /** 插件自述的运行状态（如「未启动：缺少 API Key」）；缺省/null = 不声明 */
  status?: { state: string; reason?: string } | null;
  /** 加载失败原因（空/缺省=正常）；列表仍返回，前端显示"⚠ 加载失败"而非整页挂掉 */
  error?: string;
  /** W4：权限声明（{类别: [范围]}）；安装/升级弹窗展示"这个插件能做什么" */
  permissions?: Record<string, string[]>;
}

/** 通用插件设置项声明（`Plugin.contributes.settings` 的一项） */
export interface PluginSettingSpec {
  key: string;
  /** 控件类型：str（默认）| secret | number | boolean | select | map（键值表，如自定义 headers） */
  type?: "str" | "secret" | "number" | "boolean" | "select" | "map";
  label?: string;
  default?: unknown;
  hint?: string;
  /** type=select 时的候选值 */
  options?: string[];
  /** 等价于 type="secret"：只回「是否已配置」占位，不回真值 */
  secret?: boolean;
}


export interface BuiltinPluginInfo {
  name: string;
  description: string;
  tools: string[];
  version: string;
  builtin: true;
  /** 已被用户版（~/.lite-work/plugins/ 同名插件）覆盖 */
  overridden?: boolean;
  /** 本地版存在但版本落后，已被内置版旁路（可删除本地旧版） */
  stale_local?: boolean;
  /** stale_local 时本地旧版的版本号（清理提示展示用） */
  local_version?: string;
  /** 插件类别：collab=协作模式 / tool=工具插件 */
  kind?: "tool" | "collab";
}

export interface CommunityManifest {
  version: string;
  min_app_version: string;
  /** path 为插件目录（相对仓库根），如 "plugins/office-plugin"；kind=collab 为协作模式包，icon 为仓库内图标路径 */
  plugins: { name: string; version: string; description: string; path: string; tools?: string[]; kind?: string; icon?: string; permissions?: Record<string, string[]> }[];
  skills: { name: string; version: string; description: string; path: string }[];
}
