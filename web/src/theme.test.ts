import { describe, expect, it } from "vitest";
import { normalizeTheme, UI_THEMES } from "./App";

describe("UI 主题清单与迁移", () => {
  it("当前清单是 classic / swiss / neubrutalism / handdrawn", () => {
    expect(UI_THEMES).toEqual(["classic", "swiss", "neubrutalism", "handdrawn"]);
  });

  it("已下线主题 bauhaus 迁到手绘（老配置不丢主题）", () => {
    expect(normalizeTheme("bauhaus")).toBe("handdrawn");
  });

  it("合法值原样返回", () => {
    for (const t of UI_THEMES) expect(normalizeTheme(t)).toBe(t);
  });

  it("未知值 / 非字符串一律丢弃（回默认 classic）", () => {
    expect(normalizeTheme("cyberpunk")).toBeUndefined();
    expect(normalizeTheme("")).toBeUndefined();
    expect(normalizeTheme(null)).toBeUndefined();
    expect(normalizeTheme(42)).toBeUndefined();
    expect(normalizeTheme({ theme: "swiss" })).toBeUndefined();
  });
});
