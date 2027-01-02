import { describe, expect, it, beforeEach } from "vitest";
import { CONFIG_DOCUMENT, defaultConfig, loadConfig, normalizeProjectTree, saveConfig } from "../src/core/config";
import { writeDocument } from "../src/core/db";
import {
  addProjectGroup,
  moveGroupToParent,
  moveProjectToGroup,
  parseProjectTree,
  projectDisplayName,
  removeProjectGroup,
  setProjectAlias,
  syncProjectTree,
} from "../src/core/projectGroups";
import { ensureDirs } from "../src/core/paths";
import { tempDir } from "./helpers";

describe("项目分组", () => {
  const workspaces = ["/tmp/a", "/tmp/b", "/tmp/c"];

  it("旧配置没有分组时，项目按原列表排在根级", () => {
    expect(syncProjectTree(undefined, workspaces)).toEqual(workspaces.map((path) => ({ type: "project", path })));
  });

  it("分组最多两层，第三层会被拒绝", () => {
    let tree = addProjectGroup([], "工作", undefined, "g1");
    tree = addProjectGroup(tree, "前端", "g1", "g2");
    expect(() => addProjectGroup(tree, "组件", "g2", "g3")).toThrow(/两层/);
    expect(() =>
      parseProjectTree(
        [{ type: "group", id: "g1", name: "工作", children: [{ type: "group", id: "g2", name: "前端", children: [{ type: "group", id: "g3", name: "组件", children: [] }] }] }],
        [],
      ),
    ).toThrow(/两层/);
  });

  it("项目只能属于一个分组，缺失的项目会补回根级", () => {
    const tree = syncProjectTree(
      [{ type: "group", id: "g1", name: "工作", children: [{ type: "project", path: "/tmp/a" }, { type: "project", path: "/tmp/a" }] }],
      workspaces,
    );
    expect(tree).toEqual([
      { type: "group", id: "g1", name: "工作", children: [{ type: "project", path: "/tmp/a" }] },
      { type: "project", path: "/tmp/b" },
      { type: "project", path: "/tmp/c" },
    ]);
  });

  it("解散分组后项目和子分组回到上一层", () => {
    let tree = addProjectGroup([], "工作", undefined, "g1");
    tree = addProjectGroup(tree, "前端", "g1", "g2");
    tree = moveProjectToGroup(tree, "/tmp/a", "g2");
    tree = syncProjectTree(tree, ["/tmp/a"]);
    expect(removeProjectGroup(tree, "g1")).toEqual([
      { type: "group", id: "g2", name: "前端", children: [{ type: "project", path: "/tmp/a" }] },
    ]);
  });

  it("项目别名只改显示名称，移动和分组后仍保留", () => {
    let tree = syncProjectTree([{ type: "project", path: "/tmp/a", alias: "  前端 应用 " }], ["/tmp/a"]);
    expect(tree).toEqual([{ type: "project", path: "/tmp/a", alias: "前端 应用" }]);
    expect(projectDisplayName(tree, "/tmp/a")).toBe("前端 应用");
    tree = addProjectGroup(tree, "工作", undefined, "g1");
    tree = moveProjectToGroup(tree, "/tmp/a", "g1");
    expect(tree).toEqual([{ type: "group", id: "g1", name: "工作", children: [{ type: "project", path: "/tmp/a", alias: "前端 应用" }] }]);
    tree = setProjectAlias(tree, "/tmp/a", "");
    expect(projectDisplayName(tree, "/tmp/a")).toBe("a");
    expect(() => setProjectAlias(tree, "/tmp/a", "x".repeat(41))).toThrow(/别名/);
    expect(() => parseProjectTree([{ type: "project", path: "/tmp/a", alias: "x".repeat(41) }], ["/tmp/a"])).toThrow(/别名/);
  });

  it("带有子分组的一级分组不能再移到另一组下面", () => {
    let tree = addProjectGroup([], "工作", undefined, "g1");
    tree = addProjectGroup(tree, "个人", undefined, "g2");
    tree = addProjectGroup(tree, "前端", "g1", "g3");
    expect(() => moveGroupToParent(tree, "g1", "g2")).toThrow(/两层/);
    expect(moveGroupToParent(tree, "g3", "g2").find((node) => node.type === "group" && node.id === "g2")).toMatchObject({
      children: [{ type: "group", id: "g3", name: "前端" }],
    });
  });
});

describe("项目分组配置", () => {
  beforeEach(() => {
    process.env.CAGEMATE_HOME = tempDir();
    ensureDirs();
  });

  it("保存时会把新项目补进分组树，且路径对齐到真实项目目录", () => {
    const workspace = tempDir("ws-");
    saveConfig({ ...defaultConfig(), workspaces: [workspace] });
    const loaded = loadConfig();
    expect(loaded.projectTree).toEqual([{ type: "project", path: loaded.workspaces[0] }]);
  });

  it("读取旧配置时自动补上分组树", () => {
    const workspace = tempDir("ws-");
    writeDocument(CONFIG_DOCUMENT, { ...defaultConfig(), workspaces: [workspace], projectTree: undefined });
    expect(loadConfig().projectTree).toEqual([{ type: "project", path: workspace }]);
  });

  it("规范化会把可解析的路径映射到项目列表中的目录", () => {
    const workspace = tempDir("ws-");
    const tree = normalizeProjectTree([{ type: "project", path: workspace }], [workspace]);
    expect(tree).toEqual([{ type: "project", path: workspace }]);
  });
});
