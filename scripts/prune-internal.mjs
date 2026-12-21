// 打包后裁剪 _internal：剔除运行期用不到的开发态文件。
//
// 体积大头（打包产物实测）：
//   - *.map     source map（skills/diagram-to-office/node_modules 里 5300+ 个，160 MB+）
//   - *.pdb     Windows 调试符号（skill-python 里 43 个，89 MB+）
//   - *.d.ts    TypeScript 类型声明（3600+ 个，12 MB+）
// 以及第三方包自带的 tests/__pycache__（--collect-all 一并收入，运行时用不到）。
// 只清第三方与随包技能，不碰 litework 自己的源码。
import fs from "node:fs";
import path from "node:path";

const PRUNE_DIRS = new Set(["__pycache__", "tests", "test"]);
const PRUNE_SUFFIXES = [".map", ".d.ts", ".pdb"];

export function isPrunableFile(name) {
  if (name === "conftest.py") return true;
  if (name.startsWith("test_") && name.endsWith(".py")) return true;
  return PRUNE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      total += dirSize(p);
    } else {
      try {
        total += fs.statSync(p).size;
      } catch {
        /* 统计失败不影响裁剪 */
      }
    }
  }
  return total;
}

/** 递归裁剪 dir，返回 { dirs, files, bytes }（已删除数量与释放字节数）。 */
export function pruneInternal(dir) {
  const stats = { dirs: 0, files: 0, bytes: 0 };
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (PRUNE_DIRS.has(e.name)) {
          stats.bytes += dirSize(p);
          fs.rmSync(p, { recursive: true, force: true });
          stats.dirs++;
        } else {
          walk(p);
        }
      } else if (isPrunableFile(e.name)) {
        try {
          stats.bytes += fs.statSync(p).size;
          fs.rmSync(p, { force: true });
          stats.files++;
        } catch {
          /* 单个文件删不掉（占用等）不阻断整体流程 */
        }
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return stats;
}
