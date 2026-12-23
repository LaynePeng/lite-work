// lite-work Electron 主进程
// 职责：
//   1. 读取客户端配置（~/.lite-work/client.json），支持远程 Core 直连
//   2. 无配置时自动拉起本地 Python Core（打包后使用内置二进制）
//   3. 等待 LITEWORK_CORE_READY 就绪标记后打开窗口
//   4. 「打开项目」：通过当前 Core 热切换 workspace，不新建或重启后端
//   5. 退出时回收后端进程
//
// 注意：这里没有调用 app.requestSingleInstanceLock()。每次从系统启动应用都会
// 创建独立的 Electron 进程与本地 Core，可分别绑定不同项目。
const { app, BrowserWindow, Menu, net, session, shell, dialog, ipcMain, Tray, nativeImage } = require("electron");

// 从终端（或任何捕获了 stdout 的父进程）启动时，父进程退出/关闭管道后
// 每次写控制台都会抛 EPIPE。Electron 把主进程未捕获异常弹成
// 「Uncaught Exception」并结束进程——用户看到的就是「整个应用打不开」。
// 日志失败绝不能影响应用本身：文件日志照写，控制台通道坏掉就静静放弃。
for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === "function") {
    // 没有可用的输出通道可以报告，忽略；writeLog 仍会落盘。
    stream.on("error", () => {});
  }
}

// `lite-work --version` 只应打印版本后退出。不拦截的话它会拉起整个应用
// （Core + 窗口），既不符合命令行预期，父进程一关 stdout 就触发上面的 EPIPE。
// 放在 node-pty 等重依赖之前：即使原生模块有问题，查版本也不该失败。
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  try {
    process.stdout.write(`lite-work ${app.getVersion()}\n`);
  } catch {
    /* stdout 不可用也不影响退出 */
  }
  app.exit(0);
}

const { spawn } = require("child_process");
const pty = require("node-pty");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createTokenInjector, originOf } = require("./token-injector");
const { lanAddresses, coreSpawnArgs, selectLanSharePort } = require("./lan");
const { classifyExit, describeExit, buildCoreLostPayload } = require("./core-health");

const CLIENT_CONFIG = path.join(os.homedir(), ".lite-work", "client.json");
const LOG_DIR = path.join(os.homedir(), ".lite-work", "logs");
const ELECTRON_LOG_FILE = path.join(LOG_DIR, "electron.log");
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_BACKUP_COUNT = 3;

/** 归档当前日志（不做大小判断——异步追加下磁盘 size 滞后于写入量，
 *  是否该轮转由调用方的字节计数决定）。返回是否真正归档。 */
function rotateLogFile() {
  try {
    for (let index = LOG_BACKUP_COUNT - 1; index >= 1; index -= 1) {
      const source = `${ELECTRON_LOG_FILE}.${index}`;
      const target = `${ELECTRON_LOG_FILE}.${index + 1}`;
      if (fs.existsSync(source)) fs.renameSync(source, target);
    }
    if (fs.existsSync(ELECTRON_LOG_FILE)) fs.renameSync(ELECTRON_LOG_FILE, `${ELECTRON_LOG_FILE}.1`);
    return true;
  } catch {
    // 日志写入失败不应影响桌面应用启动。
    return false;
  }
}

let logDirReady = false;
let logBytes = 0; // 已写字节的近似值，用于惰性轮转（避免每行都 statSync）

function writeLog(level, ...messages) {
  const text = messages.map((message) => (
    message instanceof Error ? message.stack || message.message : String(message)
  )).join(" ");
  try {
    console[level](`[lite-work] ${text}`);
  } catch {
    // stdout 已断开（EPIPE）：只写文件日志，不能让主进程崩掉。
  }
  try {
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${text}\n`;
    // mkdir 只在首次执行：此前每行日志都 mkdirSync + rotateLogFile（4 次
    // existsSync/renameSync 探测），Core 输出逐行落盘时是纯同步 I/O 浪费。
    if (!logDirReady) {
      fs.mkdirSync(LOG_DIR, { recursive: true });
      logDirReady = true;
      logBytes = fs.existsSync(ELECTRON_LOG_FILE) ? fs.statSync(ELECTRON_LOG_FILE).size : 0;
    }
    // 轮转改为按累计字节惰性触发：写入前预判，超限才归档一次。
    // 只有归档真正发生才把计数归零——异步追加下磁盘 size 滞后于计数，
    // 无条件归零会让计数与实际脱节、长期不再轮转。
    if (logBytes + line.length >= LOG_MAX_BYTES && rotateLogFile()) {
      logBytes = 0;
    }
    logBytes += line.length;
    // appendFileSync 会阻塞主进程（Core 的 stdout/stderr 是逐行转发的，量大时
    // 直接把 UI 拖卡）；改异步追加，失败仅丢弃该行日志。
    fs.appendFile(ELECTRON_LOG_FILE, line, "utf-8", () => {});
  } catch {
    // 磁盘或权限异常时仅保留控制台输出。
  }
}
let coreMode = "local"; // "local" | "remote" | "dev"
// dev/remote 模式的入口 URL（activate 重建窗口用；local 模式由 createLocalWindow 重建）
let remoteUrl = "";
const localInstances = new Map(); // webContents.id -> { window, child, url, workspace }
const terminals = new Map(); // webContents.id -> pty process
// 全部后端子进程（含启动竞态：窗口在 spawn 完成前关闭也能回收，
// 否则 uvicorn server 永久孤儿，锁住安装目录导致升级/卸载失败）
const coreChildren = new Set();

// 应用正在退出（before-quit 已触发）：此后窗口的 close 不得再按托盘常驻收起，
// 否则 app.quit() 会被窗口取消，应用退不出去
let appQuitting = false;

// node-pty 的 spawn-helper 二进制可能丢失执行权限（npm ci / macOS
// quarantine 导致），启动时自动修复——否则 pty.spawn 报
// posix_spawnp failed，终端黑屏无输出
function fixPtySpawnHelperPermissions() {
  try {
    const ptyDir = path.dirname(require.resolve("node-pty/package.json"));
    const nativeDir = path.join(ptyDir, "prebuilds");
    if (!fs.existsSync(nativeDir)) return;
    for (const arch of fs.readdirSync(nativeDir)) {
      const helper = path.join(nativeDir, arch, "spawn-helper");
      if (fs.existsSync(helper)) {
        try { fs.chmodSync(helper, 0o755); } catch (_) { /* ignore */ }
      }
    }
  } catch (_) { /* ignore */ }
}

function loadClientConfig() {
  try {
    if (fs.existsSync(CLIENT_CONFIG)) {
      return JSON.parse(fs.readFileSync(CLIENT_CONFIG, "utf-8"));
    }
  } catch (err) {
    writeLog("warn", "客户端配置读取失败:", err.message);
  }
  return { coreUrl: "", token: "" };
}

// ---- 局域网共享（手机直连本机 Core）----
// 开关持久化在 ~/.lite-work/client.json 的 lanShare 字段（与 remote 直连配置
// 同文件；Core 启动参数据此决定 --host）。渲染进程经 IPC 读写。
function lanShareEnabled() {
  return loadClientConfig().lanShare === true;
}

// ---- Core 连接管理（多远程）----
// client.json 形态：
//   { coreUrl, token, cores: [{ name, url, token }], lanShare, keepRunningInTray }
// coreUrl 非空 = 远程直连（既有行为）；cores 是「Core 连接」弹窗的保存列表。
// 切换 = 改写 coreUrl/token 后 app.relaunch()（coreMode 在启动时按 coreUrl 判定）。
function readCores() {
  const cfg = loadClientConfig();
  return Array.isArray(cfg.cores) ? cfg.cores : [];
}

function writeClientConfig(mutate) {
  const cfg = loadClientConfig();
  mutate(cfg);
  fs.mkdirSync(path.dirname(CLIENT_CONFIG), { recursive: true });
  fs.writeFileSync(CLIENT_CONFIG, JSON.stringify(cfg, null, 2), "utf-8");
  return cfg;
}

// 标题栏窗口控件（Windows/Linux titleBarOverlay）与窗口底色随 UI 主题切换
// （THEME_COLORS 查表）。macOS 走红绿灯、无 overlay，仅更新窗口底色。
function applyTitleBarTheme(win, theme) {
  if (!win || win.isDestroyed()) return;
  const colors = THEME_COLORS[theme] || THEME_COLORS.classic;
  win.setBackgroundColor(colors.bg);
  if (process.platform === "darwin") return;
  win.setTitleBarOverlay({
    color: colors.bg,
    symbolColor: colors.symbol,
    height: 38,
  });
}

ipcMain.handle("set-title-bar-theme", (event, theme) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  applyTitleBarTheme(win, theme);
});

ipcMain.handle("get-core-mode", () => {
  const cfg = loadClientConfig();
  const remote = !!cfg.coreUrl;
  const hit = remote ? (cfg.cores || []).find((c) => c.url === cfg.coreUrl) : null;
  return {
    mode: remote ? "remote" : "local",
    // 当前远程的显示名（列表里找不到则退化为 host）
    label: remote ? (hit?.name || safeHost(cfg.coreUrl)) : "",
    url: remote ? cfg.coreUrl : "",
    cores: readCores(),
  };
});

function safeHost(url) {
  try { return new URL(url).host; } catch { return url; }
}

ipcMain.handle("core-list", () => readCores());

ipcMain.handle("core-add", (_event, entry) => {
  const name = String(entry?.name ?? "").trim();
  const url = String(entry?.url ?? "").trim().replace(/\/+$/, "");
  const token = String(entry?.token ?? "").trim();
  if (!name) return { ok: false, error: "缺少名称" };
  if (!/^https?:\/\//.test(url)) return { ok: false, error: "地址必须以 http:// 或 https:// 开头" };
  if (!token) return { ok: false, error: "缺少访问令牌" };
  const cfg = writeClientConfig((c) => {
    // 同 URL 视为编辑（覆盖名称/令牌），否则追加
    c.cores = (c.cores || []).filter((c2) => c2.url !== url);
    c.cores.push({ name, url, token });
  });
  return { ok: true, cores: cfg.cores };
});

ipcMain.handle("core-remove", (_event, url) => {
  const cfg = writeClientConfig((c) => {
    c.cores = (c.cores || []).filter((c2) => c2.url !== url);
    // 删的是当前连接的远程 → 一并清空直连配置，下次启动回本地
    if (c.coreUrl === url) { c.coreUrl = ""; c.token = ""; }
  });
  return { ok: true, cores: cfg.cores };
});

// 切换连接：url 为空 = 回本地；否则必须已在 cores 列表里（令牌以列表为准）
ipcMain.handle("core-switch", (event, url) => {
  const target = String(url ?? "").trim().replace(/\/+$/, "");
  const cfg = loadClientConfig();
  if (!target) {
    writeClientConfig((c) => { c.coreUrl = ""; c.token = ""; });
  } else {
    const hit = (cfg.cores || []).find((c) => c.url === target);
    if (!hit) return { ok: false, error: "未找到该远程配置" };
    writeClientConfig((c) => { c.coreUrl = hit.url; c.token = hit.token; });
  }
  // 写完即重启应用（coreMode 只在启动时判定）。必须走 app.quit()：
  // app.exit() 不触发 before-quit，会跳过回收 Core 与终端的清理
  setTimeout(() => { app.relaunch(); app.quit(); }, 50);
  return { ok: true, restarting: true };
});

function setLanShareFlag(enabled) {
  try {
    fs.mkdirSync(path.dirname(CLIENT_CONFIG), { recursive: true });
    const cfg = loadClientConfig();
    cfg.lanShare = enabled;
    fs.writeFileSync(CLIENT_CONFIG, JSON.stringify(cfg, null, 2), "utf-8");
    return { ok: true };
  } catch (err) {
    writeLog("error", "写入局域网共享配置失败:", err.message);
    return { ok: false, error: err.message };
  }
}

/** 本机内网 IPv4（供手机直连）。实现见 electron/lan.js（可单测）；
 *  iPhone 热点网段 172.20.10.x 排最前——它是 iPhone 唯一能到达本机的路径。 */
function lanAddressesNow() {
  return lanAddresses(os.networkInterfaces());
}

// 各主题的窗口底色 / 标题栏控件配色（与 web styles.css 令牌同源）。
// 注意位置在 applyTitleBarTheme 之后是刻意的：函数体只在启动完成后执行，
// const THEME_COLORS 的 TDZ 不影响调用时引用。
const THEME_COLORS = {
  classic: { bg: "#0d1117", symbol: "#e6edf3" },
  swiss: { bg: "#f5f4f0", symbol: "#111111" },
  neubrutalism: { bg: "#fdf6e3", symbol: "#111111" },
  handdrawn: { bg: "#f7f3e8", symbol: "#26262b" },
};

/** 启动主题（~/.lite-work/config.json 的 ui_prefs.theme）：决定窗口底色 /
 *  标题栏控件 / 加载页皮肤。读取失败一律按 classic。 */
function readStartTheme() {
  try {
    const cfgPath = path.join(os.homedir(), ".lite-work", "config.json");
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
      const t = cfg?.ui_prefs?.theme;
      if (t && THEME_COLORS[t]) return t;
    }
  } catch { /* 忽略 */ }
  return "classic";
}

function createWindow(url) {
  const startTheme = readStartTheme();
  const startColors = THEME_COLORS[startTheme];

  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: startColors.bg,
    // 无边框窗口：三平台统一隐藏系统标题栏。
    // - macOS：hidden 保留内嵌红绿灯，用 trafficLightPosition 微调位置（原 hiddenInset 效果）；
    // - Windows/Linux：原生不认 hiddenInset，会保留整套标题栏 + 窗口内菜单栏（"窗口套窗口"），
    //   故改用 hidden + titleBarOverlay，由 Electron 在右上角绘制原生最小化/最大化/关闭按钮，
    //   高度对齐前端预留的 38px 拖拽带（.drag-region / .app padding-top）。
    titleBarStyle: "hidden",
    ...(process.platform === "darwin"
      ? { trafficLightPosition: { x: 18, y: 18 } }
      : {
          titleBarOverlay: {
            color: startColors.bg,
            symbolColor: startColors.symbol,
            height: 38,
          },
          // 隐藏窗口内那条原生菜单栏（文件/编辑/视图/窗口/帮助）；菜单本身仍保留，
          // 快捷键（Ctrl+C/V、Ctrl+Shift+I、F11 等）照常可用，Alt 可临时唤出。
          autoHideMenuBar: true,
        }),
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, "preload.js"),
      // 把应用版本传给 preload（app.getVersion 自动读 package.json，dev/打包都正确）
      additionalArguments: [`--litework-version=${app.getVersion()}`],
    },
  });

  // 立即显示窗口 + 内置加载页，避免等待后端就绪时空白；默认最大化打开
  window.maximize();
  window.once("ready-to-show", () => window.show());
  window.loadURL(url);

  window.webContents.setWindowOpenHandler(({ url: target }) => {
    shell.openExternal(target);
    return { action: "deny" };
  });
  // 整个应用是"一个大 Chrome"：渲染层里的 <a href> 点击属于当前窗口导航
  // （不走 setWindowOpenHandler），不拦截就会把整个应用页面替换成外部网页
  // 且无法返回。应用自身来源之外的一切导航一律转交系统默认浏览器。
  window.webContents.on("will-navigate", (event, target) => {
    // 同源判定以「当前页面实际 URL」为准：createWindow 入参可能是加载页
    // file://（origin 为 "null"），拿它比对会把应用自身的 reload（如打开项目
    // 后的 location.reload()）误判成外部链接、把应用页面转交系统浏览器。
    let sameOrigin = false;
    try {
      const currentOrigin = new URL(window.webContents.getURL()).origin;
      sameOrigin = currentOrigin !== "null" && new URL(target).origin === currentOrigin;
    } catch { /* 页面未加载或非法 URL：一律拦截 */ }
    if (sameOrigin) return;
    event.preventDefault();
    shell.openExternal(target);
    writeLog("info", "外部链接已转交系统浏览器:", target);
  });
  // preload 注入失败时输出错误，便于排查
  window.webContents.on("preload-error", (event, preloadPath, error) => {
    writeLog("error", `preload 加载失败: ${preloadPath}`, error.message);
  });
  // 渲染进程崩溃 / 白屏自动恢复
  window.webContents.on("render-process-gone", (event, details) => {
    writeLog("error", "渲染进程异常:", details.reason);
    setTimeout(() => {
      if (!window.isDestroyed()) {
        window.reload();
      }
    }, 1000);
  });
  // 页面加载失败（后端未就绪等）自动重试
  let failCount = 0;
  window.webContents.on("did-fail-load", (event, code, desc) => {
    failCount += 1;
    writeLog("warn", `页面加载失败(${code}): ${desc}`);
    if (failCount <= 3) {
      setTimeout(() => {
        if (!window.isDestroyed()) window.reload();
      }, 2000);
    }
  });
  window.webContents.on("did-finish-load", () => {
    failCount = 0;
  });
  // 托盘常驻：关窗只是收起（见 collapseIntoTray）；其余情况照常关闭
  window.on("close", (event) => {
    if (collapseIntoTray(window)) event.preventDefault();
  });
  return window;
}

function resolvePython() {
  // 打包模式：使用内置后端二进制（PyInstaller --onedir 结构：litework-bin/lite-work-backend/lite-work-backend）
  if (app.isPackaged) {
    const isWin = process.platform === "win32";
    const exe = isWin ? "lite-work-backend.exe" : "lite-work-backend";
    const dir = path.join(process.resourcesPath, "litework-bin", "lite-work-backend");
    // 必须是「文件」：自动更新落盘过程中 litework-bin/lite-work-backend 会先以
    // 目录形式存在、内部二进制尚未就绪，直接 spawn 目录会抛 EACCES（v1.10.5
    // 更新窗口内启动失败即此因）。旧版单文件同理。
    const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
    const bundled = path.join(dir, exe);
    if (isFile(bundled)) return bundled;
    // 兼容旧版单文件
    const legacy = path.join(process.resourcesPath, "litework-bin", exe);
    if (isFile(legacy)) return legacy;
  }
  // 开发模式：优先项目 venv，其次系统 python3
  const projectRoot = app.getAppPath();
  const venv = process.platform === "win32"
    ? path.join(projectRoot, ".venv", "Scripts", "python.exe")
    : path.join(projectRoot, ".venv", "bin", "python");
  if (fs.existsSync(venv)) return venv;
  return process.platform === "win32" ? "python" : "python3";
}

// cwd 必须是真实目录：打包模式下 app.getAppPath() 指向 app.asar（文件），会导致 spawn ENOTDIR
function coreCwd() {
  if (app.isPackaged) return process.resourcesPath;
  return app.getAppPath();
}

function killBackendTree(child) {
  // 树杀后端：Windows 的 TerminateProcess / POSIX kill 都只杀直接子进程，
  // 后端的后代（引擎预装 npm/node、诊断子进程）会孤儿并锁住安装目录。
  // fire-and-forget：taskkill 是独立进程，主进程退出后仍会执行完成。
  if (!child || child.killed || child.exitCode !== null) return;
  coreChildren.delete(child);
  try {
    if (process.platform === "win32") {
      if (child.pid) {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"],
          { stdio: "ignore", windowsHide: true });
      }
      try { child.kill(); } catch { /* ignore */ }
    } else {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      // SIGTERM 优雅退出窗口（uvicorn 排水），2s 后强杀兜底
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 2000).unref?.();
    }
  } catch {
    /* ignore */
  }
}

// 兼容旧名：窗口 closed 回调沿用
function stopCore(child) {
  killBackendTree(child);
}

async function spawnLocalCore(workspace) {
  const python = resolvePython();
  const projectRoot = coreCwd();
  const lanShare = lanShareEnabled();
  const env = {
    ...process.env,
    // Finder 启动 Electron 时不会继承 shell PATH；覆盖 Homebrew/MacPorts
    // 等常见 ripgrep 安装位置，Python 后端也会继续使用绝对路径探测。
    PATH: [
      process.env.PATH || "",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/opt/local/bin",
      path.join(process.env.HOME || "", ".cargo/bin"),
      path.join(process.env.HOME || "", ".local/bin"),
    ].filter(Boolean).join(path.delimiter),
    LITEWORK_SPAWNED: "1",
  };

  // 开启共享时优先绑固定端口：令牌跨重启稳定（cli.py 落盘 server-token），
  // 端口却是随机的（--port 0）——端口一变，手机存的 origin（含端口）就失效，
  // 书签/主屏图标每次重启桌面版都得重扫。
  const wantPort = lanShare ? await selectLanSharePort() : 0;
  const start = (port) => spawnCoreOnce({
    python, projectRoot, env, workspace, lanShare, port,
  });
  try {
    return await start(wantPort);
  } catch (err) {
    // 探测空闲与真正绑定之间有窗口期：两个窗口同时启动时，后绑的那个会因
    // EADDRINUSE 直接退出——比端口随机更糟（用户付了"固定"的代价却起不来）。
    // 故退回随机端口重试一次，宁可书签失效也不能打不开。
    // 只在「提前退出」时重试：启动超时（如 python 缺失、依赖未装）重试也是白等。
    if (wantPort === 0 || !/提前退出/.test(err.message)) throw err;
    writeLog("warn", `固定端口 ${wantPort} 启动失败（${err.message}），退回随机端口重试`);
    return await start(0);
  }
}

/** 拉起一次 Core，等就绪标记。port=0 时由系统分配临时端口。 */
function spawnCoreOnce({ python, projectRoot, env, workspace, lanShare, port }) {
  const args = coreSpawnArgs({ packaged: app.isPackaged, lanShare, port });
  args.push("--config-dir", path.join(os.homedir(), ".lite-work"));
  if (workspace) args.push("--workspace", workspace);

  return new Promise((resolve, reject) => {
    writeLog("log", `启动本地 Core: ${python} ${args.join(" ")}`);
    const child = spawn(python, args, {
      cwd: projectRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // 全局登记：窗口在就绪前关闭的竞态下，closed 回调拿不到 instance，
    // 但 before-quit 兜底仍能回收（否则 uvicorn server 永久孤儿锁住安装目录）
    coreChildren.add(child);
    child.on("exit", () => coreChildren.delete(child));

    let resolved = false;
    // 退出观测：resolved 之后 Core 意外退出此前是完全静默的（不写日志、
    // 不通知窗口、不重连）——用户只看到「窗口还在但什么都不动」，日志里
    // 一行都不留，闪退因此长期查无实据。这里补齐：记录退出码/信号/存活时长，
    // 并把事件交给 spawnLocalCore 的调用方决定怎么提示。
    const startedAt = Date.now();
    let unexpectedExitHandler = null;
    const timer = setTimeout(() => {
      if (!resolved) {
        child.kill("SIGKILL");
        reject(new Error("后端启动超时（60s 内未就绪）"));
      }
    }, 60000);

    const onData = (buf) => {
      const text = buf.toString();
      try {
        process.stdout.write(text);
      } catch {
        // 父进程的管道已关闭（EPIPE）：文件日志仍会逐行写入。
      }
      for (const line of text.split(/\r?\n/)) {
        if (line) writeLog("log", `Core: ${line}`);
      }
      // 就绪标记携带端口与鉴权令牌（P0-2：Core 默认自动生成 token）
      const m = text.match(/LITEWORK_CORE_READY port=(\d+)(?:\s+workspace=(\S*))?(?:\s+token=(\S+))?/);
      if (m && !resolved) {
        resolved = true;
        clearTimeout(timer);
        const boundPort = parseInt(m[1], 10);
        const token = m[3] || "";
        // lanShare 记的是"这个进程是不是按共享参数起来的"（而非配置开关）：
        // 面板据此区分「已生效」与「改了开关但还没重启」。
        resolve({
          child, url: `http://127.0.0.1:${boundPort}`, token, lanShare, port: boundPort,
          // 就绪后意外退出的事故记录器：调用方注册后，Core 死掉会收到
          // { code, signal, uptimeMs }，用于日志 + 窗口提示 + 决定是否重拉。
          onUnexpectedExit: (handler) => { unexpectedExitHandler = handler; },
        });
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      const kind = classifyExit(resolved, coreChildren.has(child));
      if (kind === "starting-failed") {
        reject(new Error(`后端进程提前退出（code=${code}）`));
        return;
      }
      // 主动回收（关窗 / 重启 / 退出）不是事故，静默忽略
      if (kind === "intentional") return;
      const uptimeMs = Date.now() - startedAt;
      writeLog("error", `Core 意外退出（${describeExit(code, signal, uptimeMs)}）`);
      if (unexpectedExitHandler) {
        try {
          unexpectedExitHandler({ code, signal: signal || null, uptimeMs });
        } catch (err) {
          writeLog("error", "Core 退出处理器自身异常:", err && err.message);
        }
      }
    });
  });
}

// Core 鉴权令牌注入：只安装一次监听器，令牌按请求 origin 查表注入。
// 不能「每开一个窗口重新注册一次」——Electron 的 webRequest 同一事件只认最后
// 注册的监听器，多窗口（各自 Core/令牌）会互相顶掉，先开窗口全部 401。
// 详细原因见 token-injector.js 头部注释。
const tokenInjector = createTokenInjector(() => session.defaultSession);

// 释放某 Core 的令牌登记；同一 origin 仍被其它窗口使用时保留（多窗口共享 Core 的场景）
function releaseCoreToken(url) {
  const origin = originOf(url);
  if (!origin) return;
  for (const record of localInstances.values()) {
    if (record.url && originOf(record.url) === origin) return;
  }
  tokenInjector.release(url);
}

// 主进程直连 Core（fetch/net.fetch 不经过 session 请求头注入）所需的鉴权头
function coreHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// ------------------------------------------------------------ 打开项目

// 热切换工作区：调用当前后端的 /api/workspace，进程不重启（快）
async function hotSwitchWorkspace(instance, workspace) {
  if (!instance?.url) return { ok: false, error: "当前窗口没有可用 Core" };
  try {
    const resp = await fetch(`${instance.url}/api/workspace`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...coreHeaders(instance.token) },
      body: JSON.stringify({ path: workspace }),
    });
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      return { ok: false, error: body.detail || `切换工作区失败（HTTP ${resp.status}）` };
    }
    const data = await resp.json();
    if (!data.ok) return { ok: false, error: "切换工作区失败" };
    instance.workspace = workspace;
    if (instance.window && !instance.window.isDestroyed()) {
      stopTerminal(instance.window.webContents.id);
    }
    writeLog("log", `热切换工作区 → ${workspace}`);
    return { ok: true };
  } catch (err) {
    writeLog("warn", "热切换工作区失败:", err.message);
    return { ok: false, error: err.message };
  }
}

// Goals 全局视图：通用目录选择（不切换工作区；新建任务向导「任意目录」用）。
ipcMain.handle("choose-directory", async (event) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(owner, {
    title: "选择任务落盘目录",
    buttonLabel: "选择",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || result.filePaths.length === 0) return { ok: false, error: "cancelled" };
  return { ok: true, path: result.filePaths[0] };
});

async function chooseWorkspace(owner) {
  const result = await dialog.showOpenDialog(owner, {
    title: "选择要打开的项目目录",
    buttonLabel: "打开项目",
    properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
}

async function handleOpenProject(event) {
  // 仅本地 Core 形态支持切换工作区
  if (coreMode !== "local") {
    return { ok: false, error: "当前为远程/开发模式，不支持切换工作区" };
  }

  const owner = BrowserWindow.fromWebContents(event.sender);
  const workspace = await chooseWorkspace(owner);
  if (!workspace) return { ok: false, error: "cancelled" };
  const instance = localInstances.get(event.sender.id);

  // 只允许当前 Core 热切换，避免新进程丢失现有模型配置和运行状态。
  const result = await hotSwitchWorkspace(instance, workspace);
  return result.ok ? { ok: true, url: instance.url, workspace } : result;
}

ipcMain.handle("open-project", handleOpenProject);

// 用系统默认应用打开工作区内的文件/目录（文件→默认应用；目录→系统文件管理器）
ipcMain.handle("open-file", async (event, relPath) => {
  try {
    // relPath 为空字符串 = 工作区根（path.resolve(ws, "") 即 ws）
    if (typeof relPath !== "string") return { ok: false, error: "缺少路径" };
    const instance = localInstances.get(event.sender.id);
    if (!instance?.workspace) return { ok: false, error: "未打开项目" };
    const abs = path.resolve(instance.workspace, relPath);
    // 路径越界防护：仅允许打开工作区内路径（含工作区目录本身）。
    // Windows 文件系统大小写不敏感：统一小写后比较
    const wsAbs = path.resolve(instance.workspace);
    const lowerAbs = abs.toLowerCase();
    const lowerWs = wsAbs.toLowerCase() + path.sep;
    if (lowerAbs !== wsAbs.toLowerCase() && !lowerAbs.startsWith(lowerWs)) {
      return { ok: false, error: "路径越界：仅支持打开工作区内的路径" };
    }
    if (!fs.existsSync(abs)) {
      return { ok: false, error: `路径不存在: ${relPath}` };
    }
    const errMsg = await shell.openPath(abs);
    return errMsg ? { ok: false, error: errMsg } : { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// 在系统文件管理器中定位（高亮显示）工作区内的文件
ipcMain.handle("show-in-folder", async (event, relPath) => {
  try {
    if (typeof relPath !== "string" || !relPath) return { ok: false, error: "缺少路径" };
    const instance = localInstances.get(event.sender.id);
    if (!instance?.workspace) return { ok: false, error: "未打开项目" };
    const abs = path.resolve(instance.workspace, relPath);
    const wsAbs = path.resolve(instance.workspace);
    // Windows 大小写不敏感：统一小写比较
    if (!abs.toLowerCase().startsWith(wsAbs.toLowerCase() + path.sep)) {
      return { ok: false, error: "路径越界：仅支持定位工作区内的文件" };
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { ok: false, error: `文件不存在: ${relPath}` };
    }
    shell.showItemInFolder(abs);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// 富块导出：「另存为」对话框 + 写入用户选定的路径（一次 IPC 完成）。
// 刻意不拆成「返回路径 → 渲染进程再写」——那等于把任意文件写权限交给渲染进程。
// 路径只能来自用户在原生对话框里的选择。
ipcMain.handle("save-file", async (event, options) => {
  try {
    const opts = options && typeof options === "object" ? options : {};
    if (typeof opts.base64 !== "string") return { ok: false, error: "缺少内容" };
    const defaultName = typeof opts.defaultName === "string" && opts.defaultName
      ? path.basename(opts.defaultName)
      : "export";
    const filters = Array.isArray(opts.filters) ? opts.filters : [];
    const owner = BrowserWindow.fromWebContents(event.sender);
    const result = await dialog.showSaveDialog(owner, {
      title: typeof opts.title === "string" && opts.title ? opts.title : "导出文件",
      defaultPath: defaultName,
      filters: filters.length ? filters : undefined,
    });
    if (result.canceled || !result.filePath) return { ok: false, error: "cancelled" };
    await fs.promises.writeFile(result.filePath, Buffer.from(opts.base64, "base64"));
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// 富块导出：把文件写进工作区（用于「导出到项目」——图可直接被 docx_create 引用）
// data 传 base64（二进制安全，PNG 必需）。越界防护同 open-file。
ipcMain.handle("write-workspace-file", async (event, relPath, base64) => {
  try {
    if (typeof relPath !== "string" || !relPath) return { ok: false, error: "缺少路径" };
    if (typeof base64 !== "string") return { ok: false, error: "缺少内容" };
    const instance = localInstances.get(event.sender.id);
    if (!instance?.workspace) return { ok: false, error: "未打开项目" };
    const abs = path.resolve(instance.workspace, relPath);
    const wsAbs = path.resolve(instance.workspace);
    const lowerAbs = abs.toLowerCase();
    const lowerWs = wsAbs.toLowerCase() + path.sep;
    if (lowerAbs !== wsAbs.toLowerCase() && !lowerAbs.startsWith(lowerWs)) {
      return { ok: false, error: "路径越界：仅支持写入工作区内的路径" };
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, Buffer.from(base64, "base64"));
    return { ok: true, path: relPath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ------------------------------------------------------------ Core 存活观测

/**
 * Core 意外退出后的统一处置：写日志（已在 spawnCoreOnce 写过一次）+ 通知窗口。
 *
 * 为什么需要它：Core 就绪后的 `exit` 此前无人监听，进程死掉时窗口完全无感
 * ——页面照旧显示，只是所有请求都失败。用户描述为「闪退 / 卡死」，但我们
 * 既没有日志也没有提示，只能靠猜。这条链路补上后，下次再发生就有据可查。
 */
function notifyCoreLost(winId, record, info) {
  if (!record || !record.window || record.window.isDestroyed()) return;
  try {
    record.window.webContents.send(
      "core-lost",
      buildCoreLostPayload({
        code: info.code,
        signal: info.signal,
        uptimeMs: info.uptimeMs,
        restartable: coreMode === "local",
      }),
    );
  } catch (err) {
    writeLog("warn", "发送 core-lost 失败:", err && err.message);
  }
  writeLog(
    "error",
    `窗口 ${winId} 的 Core 已退出，已通知渲染进程（code=${info.code} signal=${info.signal || "none"}）`,
  );
}

/** 主动探测某窗口的 Core 是否还活着（给渲染进程兜底用，防 exit 事件漏接）。 */
async function probeLocalCore(winId) {
  const record = localInstances.get(winId);
  if (!record?.url) return { ok: false, reason: "no-core" };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(new URL("/api/health", record.url).href, {
      headers: coreHeaders(record.token),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return { ok: resp.ok, status: resp.status, url: record.url };
  } catch (err) {
    return { ok: false, reason: "unreachable", error: err && err.message, url: record.url };
  }
}

async function createLocalWindow(workspace = null) {
  // 加载页带上启动主题（与 createWindow 同源读取 config.ui_prefs.theme）
  const theme = readStartTheme();
  const loadingUrl = `file://${path.join(__dirname, "loading.html")}?theme=${theme}`;
  const window = createWindow(loadingUrl);
  try {
    const instance = await spawnLocalCore(workspace);
    // 本地 Core 默认开启鉴权（P0-2）：把就绪标记中的 token 登记给该 Core 的
    // origin（fetch 与 EventSource 都经 session 请求头注入）
    tokenInjector.register(instance.url, instance.token);
    // 竞态防护：窗口在等待后端就绪期间被关闭（closed 已触发、instance
    // 尚未注册）→ 立即回收刚拉起的 backend，防止 uvicorn 孤儿
    if (window.isDestroyed()) {
      killBackendTree(instance.child);
      return { ok: false, error: "窗口已关闭" };
    }
    // 后端可能恢复了上次的 workspace（如 CLI --workspace 参数）；启动时
    // 从 /api/status 拉取一次，保证终端 cwd 等主进程状态与后端一致
    let effectiveWorkspace = workspace;
    if (!effectiveWorkspace && instance.url) {
      try {
        const statusUrl = new URL("/api/status", instance.url).href;
        const resp = await net.fetch(statusUrl, { headers: coreHeaders(instance.token) });
        if (resp.ok) {
          const status = await resp.json();
          if (status && typeof status.workspace === "string" && status.workspace) {
            effectiveWorkspace = status.workspace;
          }
        }
      } catch (e) {
        writeLog("log", `启动时拉取 workspace 失败（终端可能提示先打开项目）: ${e.message}`);
      }
    }
    const record = { window, ...instance, workspace: effectiveWorkspace };
    const winId = window.webContents.id;
    localInstances.set(winId, record);
    // Core 意外退出 → 通知该窗口（横幅提示 + 可选一键重启）。
    // 没有这条通道时，Core 死掉用户只会看到界面「什么都不动」，
    // 而日志同样空白，闪退长期无法定位。
    if (typeof instance.onUnexpectedExit === "function") {
      instance.onUnexpectedExit((info) => {
        notifyCoreLost(winId, record, info);
      });
    }
    window.once("closed", () => {
      stopTerminal(winId);
      // 引用 record（可变）而非 instance：restart-core 原地更新 record.child，
      // 否则重启后关窗只会回收已死的旧进程、泄漏新 Core
      stopCore(record.child);
      localInstances.delete(winId);
      // 释放该窗口 Core 的令牌登记（此时已从 localInstances 移除，
      // 仅供仍在使用同一 origin 的窗口保留）
      releaseCoreToken(record.url);
    });
    if (!window.isDestroyed()) window.loadURL(instance.url);
    return { ok: true, workspace, url: instance.url };
  } catch (err) {
    if (!window.isDestroyed()) window.destroy();
    return { ok: false, error: err.message };
  }
}

// 新窗口 = 新 Core：直接拉起窗口（各自独立的 Core 进程/端口/令牌），
// 项目留到该窗口里再选（左栏项目列表）。原先这里先弹目录框再开窗，
// 「打开新窗口」变成一个必须先想好项目才能点的按钮——多开一个空窗口
// 本来是常见需求（并行两条任务线），选项目是下一步的事。
ipcMain.handle("open-new-window", async () => {
  if (coreMode !== "local") return { ok: false, error: "当前模式不支持新开本地窗口" };
  return createLocalWindow();
});

// ------------------------------------------------------------ Core 重启

// 重启指定窗口的本地 Core（插件安装/删除后由渲染进程触发，换取全新进程状态）。
// 会话/配置在 ~/.lite-work 磁盘持久化，重启不丢历史；运行中的任务会被
// 中断，因此 active_tasks > 0 时拒绝重启，由渲染进程提示用户稍后再试。
async function restartLocalCore(winId) {
  if (coreMode !== "local") {
    return { ok: false, error: "仅本地 Core 模式支持重启（开发/远程模式请手动重启）" };
  }
  const record = localInstances.get(winId);
  if (!record?.url) return { ok: false, error: "当前窗口没有运行中的本地 Core" };

  // 权威状态以 Core 为准（渲染进程可能已通过 HTTP 热切换 workspace）
  let workspace = record.workspace;
  let activeTasks = 0;
  try {
    const resp = await fetch(new URL("/api/status", record.url).href, {
      headers: coreHeaders(record.token),
    });
    if (resp.ok) {
      const s = await resp.json();
      activeTasks = Number(s.active_tasks) || 0;
      if (typeof s.workspace === "string" && s.workspace) workspace = s.workspace;
    }
  } catch (err) {
    writeLog("warn", "重启前拉取 Core 状态失败（继续用已知 workspace）:", err.message);
  }
  if (activeTasks > 0) {
    return { ok: false, error: `有 ${activeTasks} 个任务运行中，请等待结束或停止后再重启` };
  }

  stopTerminal(winId);
  killBackendTree(record.child);
  const previousUrl = record.url;
  try {
    const instance = await spawnLocalCore(workspace);
    // 重启后 Core 换端口 + 换令牌：登记新 origin（按 origin 注入，不会影响
    // 其它窗口的令牌），再释放旧 origin 的登记
    tokenInjector.register(instance.url, instance.token);
    // 原地更新 record：closed 回调与 before-quit 兜底读取的都是 record.child
    record.child = instance.child;
    record.url = instance.url;
    record.token = instance.token;
    record.workspace = workspace;
    // 共享参数随重启可能变（开了/关了共享、固定端口被占退随机），面板的
    // applied/port 都读这两个字段，必须一并更新
    record.lanShare = instance.lanShare === true;
    record.port = instance.port || 0;
    // 新 Core 必须重新挂退出监听：旧 child 的监听随进程消失而失效，
    // 不重挂的话「重启后再崩」又会回到完全静默的老问题。
    if (typeof instance.onUnexpectedExit === "function") {
      instance.onUnexpectedExit((info) => notifyCoreLost(winId, record, info));
    }
    releaseCoreToken(previousUrl);
    if (record.window && !record.window.isDestroyed()) {
      record.window.loadURL(instance.url);
    }
    writeLog("log", `Core 已重启 → ${instance.url}`);
    return { ok: true, url: instance.url };
  } catch (err) {
    writeLog("error", "Core 重启失败:", err.message);
    return { ok: false, error: `Core 重启失败: ${err.message}` };
  }
}

ipcMain.handle("restart-core", (event) => restartLocalCore(event.sender.id));

/** 渲染进程兜底探活：exit 事件理论上总会到达，但窗口重载/事件漏接时用它复核。 */
ipcMain.handle("probe-core", (event) => probeLocalCore(event.sender.id));

// ---- 局域网共享（手机直连本机 Core）：状态查询、开关与连通性检测 ----

/** 网络类型标识 → 面板展示文案（热点优先标出：它是 iPhone 唯一可达的路径）。 */
const IFACE_KINDS = { hotspot: "热点", lan: "网络" };

ipcMain.handle("get-lan-share", (event) => {
  const enabled = lanShareEnabled();
  const record = localInstances.get(event.sender.id);
  const addresses = lanAddressesNow();
  const ips = addresses.map((a) => a.ip);
  let url = "";
  if (enabled && record?.url && ips.length > 0) {
    try {
      const u = new URL(record.url);
      u.hostname = ips[0];
      url = u.href.replace(/\/$/, "");
    } catch { /* url 解析失败按未配置处理 */ }
  }
  // 生效 = 这个 Core 进程就是按"共享"参数拉起来的（绑 0.0.0.0）。
  // 刻意不叠加配置开关：关掉共享但还没重启时，进程仍在监听——applied 必须仍为
  // true，面板才能提示"重启前仍接受局域网连接"（反之则是改了开关没重启，
  // 二维码注定连不通，必须挡住）。
  const applied = record?.lanShare === true;
  return {
    enabled,
    // 远程 Core 直连（client.json coreUrl）时无本地实例，面板据此提示不适用
    localCore: !!record,
    applied,
    url,
    // 令牌只在开启时下发（面板只在用户自己的桌面里展示）
    token: enabled ? record?.token || "" : "",
    ips,
    // [{ ip, iface, kind, label }]：多网卡时供面板标注「热点 / 网络」
    addresses: addresses.map((a) => ({ ...a, label: IFACE_KINDS[a.kind] || "网络" })),
    // 实际监听端口（固定端口生效后书签/主屏图标才跨重启有效）
    port: record?.port || 0,
  };
});

ipcMain.handle("set-lan-share", (event, enabled) => setLanShareFlag(!!enabled));

/** 从某内网地址探本 Core 的存活探针（未鉴权）。
 *
 *  这条请求会真正流经那一张网卡（而非 loopback），因此能分辨「地址/端口根本没人
 *  应答」与「连不上但 Core 活着」。共享开好后该探测必须成功——失败即防火墙未放行
 *  或热点不允许设备互访；这正是用户最难自行定位的一步，把它从「只能看手机 Safari
 *  的通用报错」变成一句结论。 */
ipcMain.handle("probe-lan-share", async (event, targetIp) => {
  const record = localInstances.get(event.sender.id);
  if (!record?.url || !record.port) {
    return { ok: false, reason: "no-core", error: "当前窗口没有运行中的本地 Core" };
  }
  const ip = String(targetIp || "");
  if (!lanAddressesNow().some((a) => a.ip === ip)) {
    return { ok: false, reason: "not-local", error: "该地址不是本机的网络地址" };
  }
  const target = `http://${ip}:${record.port}/api/health`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const resp = await net.fetch(target, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!resp.ok) {
      return { ok: false, reason: "bad-status", target, error: `端口有应答但状态异常（HTTP ${resp.status}）` };
    }
    const body = await resp.json().catch(() => ({}));
    if (body?.status !== "ok") {
      return { ok: false, reason: "bad-status", target, error: "端口有应答但不是 lite-work Core" };
    }
    return { ok: true, target, version: body.version || "" };
  } catch (err) {
    return {
      ok: false,
      reason: "unreachable",
      target,
      error: `无法从 ${ip} 连到 Core（${err.name === "AbortError" ? "超时" : err.message}）`
      + "——多半是系统防火墙未放行，或热点不允许设备互访",
    };
  }
});

function stopTerminal(id) {
  const term = terminals.get(id);
  if (term) {
    // kill 是异步的：pty 缓冲输出可能在此之后仍触发 onData/onExit 回调。
    // 先从表中移除并丢弃监听依赖，回调侧依赖 sender 存活检查兜底。
    terminals.delete(id);
    try { term.kill(); } catch { /* ignore */ }
  }
}

// 渲染进程可能不经「打开项目」对话框、直接通过 HTTP /api/workspace 切换工作区
// （如双击历史会话切到其关联项目）。此时 Electron 主进程的 instance.workspace
// 不会自动更新，而终端启动依赖它作为 cwd / 空值判定，会造成
// 「文件树已是新项目、终端却提示请先打开项目（或 cd 进旧项目）」的不一致。
// 渲染进程在 setWorkspace 成功后主动通知主进程同步，并顺带停掉旧目录里的终端。
ipcMain.on("workspace-changed", (event, workspace) => {
  const instance = localInstances.get(event.sender.id);
  if (!instance || typeof workspace !== "string" || !workspace) return;
  const previous = instance.workspace;
  instance.workspace = workspace;
  stopTerminal(event.sender.id);
  writeLog("log", `渲染进程同步工作区 → ${workspace}${previous && previous !== workspace ? `（原 ${previous}）` : ""}`);
});

ipcMain.handle("terminal-start", (event, cols = 100, rows = 24) => {
  const instance = localInstances.get(event.sender.id);
  if (!instance?.workspace) return { ok: false, error: "请先打开项目" };
  stopTerminal(event.sender.id);
  const shellName = process.platform === "win32" ? "powershell.exe" : (process.env.SHELL || "/bin/zsh");
  // 终端 locale：从 Finder/Dock 启动的 app 不继承 shell 环境，LANG 为空；而 node-pty 起的是
  // 「非登录」shell，/etc/zprofile 里那句 `LANG=C.UTF-8`（只对登录 shell 生效）不会执行，
  // 于是 LC_CTYPE 落到 US-ASCII —— zsh 会把 prompt / 路径 / 输出里的多字节字符逐字节转义成
  // `\M-^X` 字面量（中文直接变乱码且不可逆），各类工具的列宽计算也会错。
  // 这里补一个 UTF-8 locale（仅当用户与系统都没设时），与 Terminal.app 的登录 shell 行为对齐。
  const env = { ...process.env };
  if (process.platform !== "win32" && !env.LANG && !env.LC_ALL) {
    env.LANG = "C.UTF-8";
  }
  const term = pty.spawn(shellName, [], {
    name: "xterm-256color", cols, rows, cwd: instance.workspace, env,
  });
  const winId = event.sender.id;
  const sender = event.sender;
  // 窗口关闭后 webContents 被销毁，但 pty 回调可能仍在触发（kill 异步 + 输出缓冲）。
  // 对已销毁的 webContents 调用 send 会抛 "Object has been destroyed"，
  // 必须在每次发送前检查存活状态（与 render-process-gone 的 reload 同一原则）。
  const safeSend = (channel, payload) => {
    if (!sender.isDestroyed()) sender.send(channel, payload);
  };
  terminals.set(winId, term);
  term.onData((data) => safeSend("terminal-data", data));
  term.onExit(({ exitCode }) => {
    safeSend("terminal-exit", exitCode);
    terminals.delete(winId);
  });
  return { ok: true };
});
ipcMain.on("terminal-input", (event, data) => terminals.get(event.sender.id)?.write(data));
ipcMain.on("terminal-resize", (event, cols, rows) => terminals.get(event.sender.id)?.resize(cols, rows));
ipcMain.on("terminal-stop", (event) => stopTerminal(event.sender.id));

// ------------------------------------------------------------ 应用菜单

// About 菜单不使用 Electron 原生面板，改为通知渲染进程弹出设计版「关于」对话框
function showAbout() {
  for (const instance of localInstances.values()) {
    if (instance.window && !instance.window.isDestroyed()) {
      instance.window.webContents.send("show-about");
    }
  }
}

function setupMenu() {
  const isMac = process.platform === "darwin";
  const aboutItem = { label: `关于 ${app.name}`, click: showAbout };
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        aboutItem,
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    }] : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    ...(isMac ? [] : [{ role: "help", submenu: [aboutItem] }]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------ 启动

app.whenReady().then(async () => {
  setupMenu();
  fixPtySpawnHelperPermissions();

  // 开发模式：直接加载 Vite dev server
  if (process.env.LITEWORK_DEV_URL) {
    coreMode = "dev";
    remoteUrl = process.env.LITEWORK_DEV_URL;
    createWindow(remoteUrl);
    return;
  }

  const config = loadClientConfig();

  // 形态2：远程 Core
  if (config.coreUrl) {
    coreMode = "remote";
    remoteUrl = config.coreUrl;
    tokenInjector.register(config.coreUrl, config.token);
    writeLog("log", `连接远程 Core: ${config.coreUrl}`);
    createWindow(config.coreUrl);
    return;
  }

  // 形态1：本地 Core
  coreMode = "local";

  // 立即创建窗口 + 加载页（即使后端未就绪）
  await createLocalWindow();
});

// ── 托盘常驻（P4）─────────────────────────────────────────────────────
//
// 默认**关闭**（keepRunningInTray=false，行为与以前完全一致）。开启后：
// 关掉窗口不退出、Core 继续跑，盯梢/定时能在没人看着的时候照常触发；
// 从托盘菜单才真正退出（退出时照旧回收 Core，见 before-quit）。
//
// 为什么默认关：Core 常驻会持续占用内存与端口，且「关窗后应用还在后台
// 跑东西」是容易被用户误认为异常的行为，必须显式选择。
let tray = null;

function keepRunningInTray() {
  try {
    const cfg = loadClientConfig();
    return cfg.keepRunningInTray === true;
  } catch {
    return false;
  }
}

/** 托盘图标：**只认**随包分发的 electron/tray-icon.png。
 *
 *  刻意不回退到 scripts/app-icon.svg：Electron 的 Tray 在 Windows/Linux 上
 *  不接受 SVG，回退只会把「图标加载失败」推迟到更难排查的地方。找不到就
 *  返回 null，由调用方**降级为不常驻**（见 window-all-closed）——
 *  宁可关窗退出，也不能让应用静默驻留却没有图标可以唤回。
 */
function resolveTrayIcon() {
  const candidates = [
    path.join(__dirname, "tray-icon.png"),                       // 开发态 + 打包（files 含 electron/**）
    path.join(process.resourcesPath || "", "app", "electron", "tray-icon.png"), // 打包兜底路径
  ];
  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return null;
}

/** 托盘提示里的实例标识：工作区目录名（多后端时用于区分是哪一个）。
 *  同一进程内多窗口共用同一 Core 配置目录，故取第一个已知 workspace 即可。 */
function instanceLabel() {
  for (const record of localInstances.values()) {
    if (record.workspace) return path.basename(record.workspace);
  }
  return "";
}

/** 显示并聚焦现有窗口（托盘常驻下它们可能只是被收起）；一个都没有返回 false。 */
function revealWindows() {
  const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  for (const w of wins) {
    if (w.isMinimized()) w.restore();
    w.show();
  }
  if (wins.length) wins[wins.length - 1].focus();
  return wins.length > 0;
}

/** 显示/聚焦现有窗口；一个都没有时重新拉一个。 */
function showOrCreateWindow() {
  if (revealWindows()) return;
  if (coreMode === "local") void createLocalWindow();
  else if (remoteUrl) createWindow(remoteUrl);
}

/**
 * 托盘常驻下的「关窗」：只收起窗口，渲染进程与它的 Core 原样保留，
 * 从托盘 / Dock 图标恢复时状态不变，运行中的任务与调度不受影响。
 *
 * 三种情况不收起、按普通模式关窗：正在退出、未开启常驻、托盘图标建不起来
 * （窗口藏了却没有入口可以唤回，比直接退出更糟）。
 */
function collapseIntoTray(win) {
  if (appQuitting || !keepRunningInTray() || !createTray()) return false;
  win.hide();
  writeLog("log", "托盘常驻模式：窗口已收起，Core 与调度器继续运行");
  return true;
}

function createTray() {
  if (tray) return false;
  const iconPath = resolveTrayIcon();
  if (!iconPath) {
    writeLog("warn", "托盘常驻已开启，但找不到托盘图标（electron/tray-icon.png），"
      + "将降级为「关窗即退出」以免应用驻留却无法唤回");
    return false;
  }
  // Windows：用 nativeImage 而不是直接传路径——路径含空格/非 ASCII/中文用户名
  // 时，直接传字符串更容易失败；nativeImage 还能显式控制尺寸。
  // 尺寸按平台托盘逻辑尺寸设定（macOS 菜单栏 22pt / Windows 16px），
  // 让 Electron 按系统 DPR 自行取用，避免高 DPI 下拉伸发虚。
  let img;
  try {
    img = nativeImage.createFromPath(iconPath);
  } catch (err) {
    writeLog("warn", "托盘图标读取异常:", err.message);
    return false;
  }
  if (img.isEmpty()) {
    writeLog("warn", `托盘图标无法解码: ${iconPath}（将降级为「关窗即退出」）`);
    return false;
  }
  const logical = process.platform === "darwin" ? 22 : 16;
  try {
    tray = new Tray(img.resize({ width: logical, height: logical, quality: "best" }));
  } catch (err) {
    writeLog("warn", "创建托盘失败:", err.message);
    tray = null;
    return false;
  }
  // macOS：单色字形作为模板图标，系统按菜单栏明暗自动反色
  if (process.platform === "darwin") {
    try {
      tray.setIgnoreDoubleClickEvents?.(true);
    } catch { /* 旧版本无此 API */ }
    try {
      const tpl = img.resize({ width: logical, height: logical });
      tpl.setTemplateImage(true);
      tray.setImage(tpl);
    } catch { /* 模板图设置失败不影响可用性 */ }
  }
  refreshTrayText();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开 lite-work", click: () => showOrCreateWindow() },
    { type: "separator" },
    // 必须走 app.quit()：app.exit() 不触发 before-quit，Core 与终端不会被回收
    { label: "退出", click: () => { app.quit(); } },
  ]));
  // 单击托盘：显示窗口（与「打开」同义，符合各平台习惯）
  tray.on("click", () => showOrCreateWindow());
  writeLog("log", `托盘已创建（关窗后应用继续后台运行）: ${iconPath}`);
  return true;
}

/** 刷新托盘提示文案：带上工作区名，多实例并存时用户能分辨是哪一个。 */
function refreshTrayText() {
  if (!tray) return;
  const label = instanceLabel();
  tray.setToolTip(label
    ? `lite-work · ${label}（后台运行中，盯梢/定时继续生效）`
    : "lite-work（后台运行中，盯梢/定时继续生效）");
}

app.on("window-all-closed", () => {
  // 托盘常驻模式：关窗只是收起窗口，Core 与调度器继续跑（这是 P4 的全部意义）。
  // 显式退出走托盘菜单或 Cmd+Q（before-quit 照旧回收 Core）。
  //
  // fail-safe：托盘没建起来（图标缺失/创建失败）时**不能**驻留——否则应用
  // 在后台跑却没有窗口也没有图标，用户既看不到也无法唤回。
  // 这里懒创建一次（窗口就绪前 workspace 未知，tooltip 需要它）。
  if (keepRunningInTray() && createTray()) {
    writeLog("log", "所有窗口已关闭；托盘常驻模式，应用继续后台运行");
    return;
  }
  if (keepRunningInTray()) {
    writeLog("warn", "托盘常驻已开启但托盘不可用，按普通模式退出（关窗即退）");
  }
  // macOS 习惯：关窗不退出（应用驻留 Dock）；其余平台关窗即退出
  if (process.platform !== "darwin") app.quit();
});

app.on("ready", () => {
  // 提前建托盘让常驻尽早可见；建不起来也不影响启动（关窗时会再兜底判断）
  if (keepRunningInTray()) createTray();
});
// 工作区变化后刷新托盘文案（多实例并存时用于分辨）
app.on("browser-window-created", () => {
  if (tray) refreshTrayText();
});
// macOS：点 Dock 图标重新打开窗口（关窗后 Core 已随窗口回收，本地模式重新拉起）
app.on("activate", () => {
  // 托盘常驻下窗口只是被收起（未销毁），点 Dock 图标要先把它们恢复出来
  if (revealWindows()) return;
  if (coreMode === "local") {
    writeLog("log", "activate：重新拉起本地 Core 与窗口");
    void createLocalWindow();
  } else if (remoteUrl) {
    // dev / remote 模式：直接重开窗口
    createWindow(remoteUrl);
  }
});

// 统一退出清理：正常路径走窗口 closed 回调，这里兜底所有漏网情况
// （启动竞态孤儿、多窗口异常序、进程内崩溃后的退出）。安装器升级/卸载
// 依赖 app.exe 完全退出 + 无孤儿子进程锁住安装目录（litework-bin/）。
app.on("before-quit", () => {
  appQuitting = true;
  for (const term of terminals.values()) {
    try { term.kill(); } catch { /* ignore */ }
  }
  terminals.clear();
  for (const instance of localInstances.values()) {
    killBackendTree(instance.child);
  }
  localInstances.clear();
  // 竞态孤儿兜底：仍在启动中的 backend（窗口已关、未注册 instance）
  for (const child of [...coreChildren]) {
    killBackendTree(child);
  }
});
