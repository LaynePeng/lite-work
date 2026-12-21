// 打包裁剪器单测（node --test tests/js/prune-internal.test.mjs）
//
// 回归点：--collect-all 与 --add-data 会把开发态文件（source map / 调试符号 /
// 类型声明 / tests / __pycache__）一并收入 _internal；这些运行时用不到，
// 却占 260 MB+。裁剪必须只删这些，不能误伤 .js/.py/.pyd/.dll。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { isPrunableFile, pruneInternal } from "../../scripts/prune-internal.mjs";

test("isPrunableFile：只认开发态文件，运行期文件一律放过", () => {
  for (const name of [
    "index.js.map",
    "index.d.ts",
    "python314.pdb",
    "conftest.py",
    "test_server.py",
  ]) {
    assert.equal(isPrunableFile(name), true, `${name} 应被裁剪`);
  }
  for (const name of [
    "cli.js",
    "main.py",
    "cv2.pyd",
    "python314.dll",
    "package.json",
    "map_utils.py", // 文件名含 map 但不是 .map 后缀
    "ts_schema.py", // 含 .ts 片段但不是 .d.ts 后缀
  ]) {
    assert.equal(isPrunableFile(name), false, `${name} 不应被裁剪`);
  }
});

test("pruneInternal：删掉 .map/.d.ts/.pdb/tests/__pycache__，保留运行期文件", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lw-prune-"));
  try {
    const internal = path.join(root, "_internal");
    const write = (rel, content = "x") => {
      const p = path.join(internal, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
    };
    write("skills/diagram-to-office/node_modules/mermaid/dist/mermaid.js");
    write("skills/diagram-to-office/node_modules/mermaid/dist/mermaid.js.map", "x".repeat(1000));
    write("skills/diagram-to-office/node_modules/mermaid/dist/types.d.ts");
    write("skill-python/python314.pdb");
    write("skill-python/python.exe");
    write("pandas/tests/test_frame.py");
    write("pandas/__pycache__/core.cpython-312.pyc");
    write("pandas/core.py");

    const stats = pruneInternal(internal);

    assert.equal(fs.existsSync(path.join(internal, "skills/diagram-to-office/node_modules/mermaid/dist/mermaid.js")), true);
    assert.equal(fs.existsSync(path.join(internal, "skills/diagram-to-office/node_modules/mermaid/dist/mermaid.js.map")), false);
    assert.equal(fs.existsSync(path.join(internal, "skills/diagram-to-office/node_modules/mermaid/dist/types.d.ts")), false);
    assert.equal(fs.existsSync(path.join(internal, "skill-python/python314.pdb")), false);
    assert.equal(fs.existsSync(path.join(internal, "skill-python/python.exe")), true);
    assert.equal(fs.existsSync(path.join(internal, "pandas/tests")), false);
    assert.equal(fs.existsSync(path.join(internal, "pandas/__pycache__")), false);
    assert.equal(fs.existsSync(path.join(internal, "pandas/core.py")), true);

    assert.equal(stats.dirs, 2); // tests + __pycache__
    assert.equal(stats.files, 3); // .map + .d.ts + .pdb
    assert.ok(stats.bytes >= 1000, "应统计到释放的字节数");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("pruneInternal：目录不存在时静默返回零，不抛错", () => {
  const stats = pruneInternal(path.join(os.tmpdir(), "lw-prune-missing-nonexistent"));
  assert.deepEqual(stats, { dirs: 0, files: 0, bytes: 0 });
});
