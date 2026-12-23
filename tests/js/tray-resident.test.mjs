// 托盘常驻单测（node --test tests/js/tray-resident.test.mjs）
//
// 回归点：keepRunningInTray 自加入起就调用了不存在的 readClientConfig()，异常被
// 吞掉后恒为 false——托盘常驻从未生效。主进程依赖 electron，无法直接 import，
// 这里用替身把它跑在 vm 里，钉死「关窗」这条链路上的每种形态：
//   - 开启常驻：关窗只是收起，窗口与它的 Core 都保留
//   - 未开启 / 正在退出 / 托盘图标缺失：照常关闭
//   - 托盘「退出」与切换 Core 后的重启走 app.quit()
//     （app.exit() 不触发 before-quit，回收 Core 与终端的清理不会执行）
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test, afterEach } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const electronDir = path.join(root, "electron");
const mainSource = fs.readFileSync(path.join(electronDir, "main.js"), "utf-8");
const realRequire = createRequire(path.join(electronDir, "main.js"));

// 主进程用 os.homedir() 定位 ~/.lite-work/client.json：临时改写 HOME，
// 既不读真实配置，日志也落在临时目录里
const HOME_VARS = ["HOME", "USERPROFILE"];
const savedHome = Object.fromEntries(HOME_VARS.map((key) => [key, process.env[key]]));
const homeDirs = [];

afterEach(() => {
  for (const key of HOME_VARS) {
    if (savedHome[key] === undefined) delete process.env[key];
    else process.env[key] = savedHome[key];
  }
  for (const dir of homeDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 以指定配置把主进程加载进沙箱，返回驱动它的替身句柄。 */
function start({ config = {}, platform = "darwin", icon = true } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lw-tray-"));
  homeDirs.push(homeDir);
  for (const key of HOME_VARS) process.env[key] = homeDir;
  fs.mkdirSync(path.join(homeDir, ".lite-work"), { recursive: true });
  fs.writeFileSync(path.join(homeDir, ".lite-work", "client.json"), JSON.stringify(config));

  const calls = [];
  const windows = [];
  const trays = [];
  const appHandlers = new Map();
  const ipcHandlers = new Map();
  let whenReady = null;
  let nextId = 0;

  class WebContents {
    constructor() {
      this.id = ++nextId;
      this.events = new Map();
      this.url = "";
    }
    on(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]); }
    setWindowOpenHandler() {}
    getURL() { return this.url; }
    send() {}
    isDestroyed() { return false; }
    reload() {}
  }

  class BrowserWindow {
    constructor(options) {
      this.options = options;
      this.webContents = new WebContents();
      this.events = new Map();
      this.destroyed = false;
      this.visible = true;
      windows.push(this);
    }
    static getAllWindows() { return windows.filter((win) => !win.destroyed); }
    on(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]); }
    once(name, fn) { this.on(name, fn); }
    loadURL(url) { this.webContents.url = url; }
    hide() { this.visible = false; }
    show() { this.visible = true; }
    focus() { calls.push("focus"); }
    isMinimized() { return false; }
    isDestroyed() { return this.destroyed; }
    maximize() {}
    restore() {}
    reload() {}
    setBackgroundColor() {}
    setTitleBarOverlay() {}
  }

  class Tray {
    constructor() { trays.push(this); }
    setContextMenu(menu) { this.menu = menu; }
    setToolTip(tooltip) { this.tooltip = tooltip; }
    on(name, fn) { if (name === "click") this.click = fn; }
    setImage() {}
    setIgnoreDoubleClickEvents() {}
  }

  const app = {
    name: "lite-work",
    getVersion: () => "0.0.0-test",
    isPackaged: false,
    getAppPath: () => root,
    whenReady: () => ({ then(fn) { whenReady = fn; } }),
    on(name, fn) { appHandlers.set(name, fn); },
    quit() { calls.push("app.quit"); },
    exit() { calls.push("app.exit"); },
    relaunch() { calls.push("app.relaunch"); },
  };
  const electron = {
    app, BrowserWindow, Tray,
    ipcMain: {
      handle(name, fn) { ipcHandlers.set(name, fn); },
      on() {},
    },
    Menu: {
      setApplicationMenu() {},
      buildFromTemplate: (template) => ({ template }),
    },
    nativeImage: {
      createFromPath: () => ({
        isEmpty: () => false,
        resize: () => ({ setTemplateImage() {} }),
      }),
    },
    session: {}, net: {}, shell: {}, dialog: {},
  };

  vm.runInNewContext(mainSource, {
    require: (id) => {
      if (id === "electron") return electron;
      if (id === "node-pty") return {};
      return realRequire(id);
    },
    // 图标缺失的场景：把 __dirname 指到一个没有 tray-icon.png 的目录
    __dirname: icon ? electronDir : path.join(homeDir, "no-icon"),
    process: {
      env: { ...process.env, LITEWORK_DEV_URL: "http://localhost:5173" },
      platform,
      argv: ["electron"],
      resourcesPath: path.join(homeDir, "resources"),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    },
    console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, URL, Buffer, fetch, AbortController,
  }, { filename: "electron/main.js" });

  const emitClose = (win) => {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of win.events.get("close") || []) fn(event);
    return event;
  };

  return {
    calls, windows, trays,
    /** 开发模式就绪：不拉起 Python，只建一个窗口。 */
    ready: () => { whenReady(); return windows[windows.length - 1]; },
    emitApp: (name) => appHandlers.get(name)?.(),
    close: emitClose,
    invoke: (name, ...args) => ipcHandlers.get(name)?.({ sender: { id: 1 } }, ...args),
  };
}

test("开启常驻：关窗只是收起，窗口不销毁", () => {
  const app = start({ config: { keepRunningInTray: true } });
  const win = app.ready();
  assert.equal(app.close(win).defaultPrevented, true);
  assert.equal(win.visible, false);
  assert.equal(win.isDestroyed(), false);
});

test("未开启常驻（默认）：关窗照常关闭，也不建托盘", () => {
  const app = start();
  const win = app.ready();
  assert.equal(app.close(win).defaultPrevented, false);
  assert.equal(win.visible, true);
  assert.equal(app.trays.length, 0);
});

test("正在退出：开着常驻也不拦截关窗，否则应用退不出去", () => {
  const app = start({ config: { keepRunningInTray: true } });
  const win = app.ready();
  app.emitApp("before-quit");
  assert.equal(app.close(win).defaultPrevented, false);
});

test("托盘图标缺失：不收起窗口（藏了就唤不回），按普通模式关窗", () => {
  const app = start({ config: { keepRunningInTray: true }, icon: false });
  const win = app.ready();
  assert.equal(app.close(win).defaultPrevented, false);
  assert.equal(app.trays.length, 0);
});

test("收起后：点 Dock 图标、单击托盘、托盘菜单「打开」都能恢复窗口", () => {
  const app = start({ config: { keepRunningInTray: true } });
  const win = app.ready();
  app.close(win);
  app.emitApp("activate");
  assert.equal(win.visible, true);

  app.close(win);
  app.trays[0].click();
  assert.equal(win.visible, true);

  app.close(win);
  const open = app.trays[0].menu.template.find((item) => item.label === "打开 lite-work");
  open.click();
  assert.equal(win.visible, true);
});

test("托盘「退出」走 app.quit()：app.exit() 不触发 before-quit，不会回收 Core", () => {
  const app = start({ config: { keepRunningInTray: true } });
  app.ready();
  app.emitApp("ready");
  const quit = app.trays[0].menu.template.find((item) => item.label === "退出");
  quit.click();
  assert.deepEqual(app.calls, ["app.quit"]);
});

test("所有窗口已关闭（Windows）：常驻且托盘可用时不退出，否则退出", () => {
  const resident = start({ config: { keepRunningInTray: true }, platform: "win32" });
  resident.ready();
  resident.emitApp("window-all-closed");
  assert.equal(resident.trays.length, 1);
  assert.equal(resident.calls.includes("app.quit"), false);

  const plain = start({ platform: "win32" });
  plain.ready();
  plain.emitApp("window-all-closed");
  assert.equal(plain.trays.length, 0);
  assert.equal(plain.calls.includes("app.quit"), true);
});

test("切换 Core 连接后重启应用：同样走 app.quit()", async () => {
  const app = start();
  app.ready();
  const result = app.invoke("core-switch", "");
  assert.equal(result.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(app.calls.includes("app.relaunch"), true);
  assert.equal(app.calls.includes("app.quit"), true);
  assert.equal(app.calls.includes("app.exit"), false);
});
