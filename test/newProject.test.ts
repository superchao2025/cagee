import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CONFIG_CONFLICT } from "../src/core/configRevision";
import { createProject, parseNewProject, planProject, suggestProjectParent, type ProjectEnv, type ProjectHost, type ProjectStore } from "../src/core/newProject";
import { cloneError, cloneProgress, gitClone } from "../src/core/git";
import { parseGitUrl } from "../src/core/gitUrl";
import { addProjectGroup, groupIdOfProject, projectAliasOf } from "../src/core/projectGroups";
import { tempDir } from "./helpers";

let env: ProjectEnv;
let host: ProjectHost;
let store: ProjectStore;

beforeEach(() => {
  env = { home: tempDir("home-"), appHome: tempDir("app-") };
  fs.mkdirSync(path.join(env.home, "code"));
  host = { config: { workspaces: [], projectTree: addProjectGroup([], "工作", undefined, "g1") }, configRevision: 1, vm: { running: true, workspaces: [] } };
  store = {
    read: async () => structuredClone(host),
    write: async ({ baseRevision, ...config }) => {
      if (baseRevision !== host.configRevision) throw new Error(CONFIG_CONFLICT);
      host.config = config;
      host.configRevision++;
    },
  };
});

const at = (...parts: string[]) => path.join(env.home, ...parts);

describe("新建项目", () => {
  it("在所选目录里新建文件夹并放进分组", async () => {
    const created = await createProject({ mode: "create", dir: "~/code", name: " 演示 ", groupId: "g1" }, store, env);
    expect(created).toBe(at("code", "演示"));
    expect(fs.statSync(created).isDirectory()).toBe(true);
    expect(host.config.workspaces).toEqual([created]);
    expect(groupIdOfProject(host.config.projectTree, created)).toBe("g1");
  });

  it("使用已有目录，名称作为别名", async () => {
    const created = await createProject({ mode: "existing", dir: at("code"), name: "代码" }, store, env);
    expect(projectAliasOf(host.config.projectTree, created)).toBe("代码");
    await expect(createProject({ mode: "existing", dir: at("code"), name: "" }, store, env)).rejects.toThrow(/已经在项目列表/);
  });

  it("拒绝无效名称、重名和不能共享的位置", () => {
    fs.mkdirSync(at("code", "taken"));
    fs.mkdirSync(at(".ssh"));
    const error = (dir: string, name: string) => planProject({ mode: "create", dir, name }, host, env).error;
    expect(error(at("code"), "")).toBe("请填写项目名称");
    expect(error(at("code"), "a/b")).toMatch(/不能包含/);
    expect(error(at("code"), ".hidden")).toMatch(/开头/);
    expect(error(at("code"), "taken")).toMatch(/同名文件夹/);
    expect(error("code", "x")).toMatch(/完整路径/);
    expect(error(at("none"), "x")).toMatch(/不存在/);
    expect(error(at(".ssh"), "x")).toMatch(/敏感目录/);
    expect(error(at(".ssh"), "")).toMatch(/敏感目录/);
    expect(error("~", "Library")).toMatch(/敏感目录/);
    expect(error("~", "fresh")).toBe("");
    expect(planProject({ mode: "existing", dir: "~", name: "" }, host, env).error).toMatch(/家目录/);
  });

  it("已挂载目录里的新项目不用重启", () => {
    expect(planProject({ mode: "create", dir: at("code"), name: "x" }, host, env).restart).toBe(true);
    expect(planProject({ mode: "create", dir: at("code"), name: "x" }, { ...host, vm: { ...host.vm, liveShares: true } }, env).restart).toBe(false);
    host.vm.workspaces = [at("code")];
    expect(planProject({ mode: "create", dir: at("code"), name: "x" }, host, env).restart).toBe(false);
  });

  it("保存失败时删掉新建的文件夹，已有目录保留", async () => {
    store.write = async () => {
      throw new Error("坏了");
    };
    await expect(createProject({ mode: "create", dir: at("code"), name: "x" }, store, env)).rejects.toThrow("坏了");
    expect(fs.existsSync(at("code", "x"))).toBe(false);
    await expect(createProject({ mode: "existing", dir: at("code"), name: "" }, store, env)).rejects.toThrow("坏了");
    expect(fs.existsSync(at("code"))).toBe(true);
  });

  it("配置冲突时重试，保存后不等虚拟机重启", async () => {
    const write = store.write;
    let calls = 0;
    store.write = async (patch) => {
      if (++calls === 1) throw new Error(CONFIG_CONFLICT);
      await write(patch);
      return new Promise(() => undefined);
    };
    expect(await createProject({ mode: "create", dir: at("code"), name: "x" }, store, env)).toBe(at("code", "x"));
    expect(calls).toBe(2);
  });

  it("能直接挂载时等挂好再返回，改回重启就不等", async () => {
    const write = store.write;
    host.vm.liveShares = true;
    store.write = async (patch) => {
      await write(patch);
      await new Promise((resolve) => setTimeout(resolve, 400));
      host.vm.workspaces = patch.workspaces;
    };
    const created = await createProject({ mode: "create", dir: at("code"), name: "x" }, store, env);
    expect(host.vm.workspaces).toEqual([created]);
    store.write = async (patch) => {
      await write(patch);
      host.vm.liveShares = false;
      return new Promise(() => undefined);
    };
    expect(await createProject({ mode: "create", dir: at("code"), name: "y" }, store, env)).toBe(at("code", "y"));
  });

  it("默认位置优先取分组和上次用过的目录", async () => {
    expect(suggestProjectParent(host.config, "", "", env.home)).toBe(env.home);
    await createProject({ mode: "create", dir: at("code"), name: "x", groupId: "g1" }, store, env);
    expect(suggestProjectParent(host.config, "", "", env.home)).toBe(at("code"));
    expect(suggestProjectParent(host.config, "", env.home, env.home)).toBe(env.home);
    expect(suggestProjectParent(host.config, "g1", env.home, env.home)).toBe(at("code"));
    expect(() => parseNewProject({ mode: "other" })).toThrow();
  });
});

describe("克隆 Git 项目", () => {
  const url = "https://example.com/team/demo.git";
  const input = () => ({ mode: "clone" as const, dir: "~/code", name: "demo", url, groupId: "g1" });

  function origin(): string {
    const repo = tempDir("origin-");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@b", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
    git("init", "-q");
    fs.writeFileSync(path.join(repo, "README.md"), "hi");
    git("add", ".");
    git("commit", "-qm", "init");
    return repo;
  }

  it("识别仓库地址并取出名称", () => {
    expect(parseGitUrl(` git clone ${url} `)).toEqual({ url, name: "demo" });
    expect(parseGitUrl("git@github.com:team/my-app.git").name).toBe("my-app");
    expect(parseGitUrl("ssh://git@host:2222/team/app.git").name).toBe("app");
    expect(parseGitUrl("github.com/team/app")).toEqual({ url: "https://github.com/team/app", name: "app" });
    expect(parseGitUrl("https://github.com/team/app/tree/main/src").url).toBe("https://github.com/team/app");
    expect(parseGitUrl("https://gitlab.com/a/b/app/-/tree/main").url).toBe("https://gitlab.com/a/b/app");
    expect(parseGitUrl("https://github.com/team/.github").name).toBe("github");
    for (const bad of ["", "demo", "/tmp/repo", "file:///tmp/repo", "ext::sh -c id", "--upload-pack=x", "https://github.com/", "-oProxyCommand=x@h:r"]) {
      expect(() => parseGitUrl(bad), bad).toThrow();
    }
    expect(() => parseGitUrl("https://u:secret@example.com/r.git")).toThrow(/密码/);
  });

  it("克隆到所选目录并放进分组", async () => {
    const repo = origin();
    const seen: string[] = [];
    env.clone = (from, dir, options) => (seen.push(from), gitClone(repo, dir, { ...options, allowLocal: true }));
    const created = await createProject(input(), store, env);
    expect(seen).toEqual([url]);
    expect(fs.readFileSync(path.join(created, "README.md"), "utf8")).toBe("hi");
    expect(fs.readdirSync(at("code"))).toEqual(["demo"]);
    expect(groupIdOfProject(host.config.projectTree, created)).toBe("g1");
    expect(planProject(input(), host, env).error).toMatch(/同名文件夹/);
    expect(planProject({ ...input(), name: "other", url: "" }, host, env).error).toMatch(/仓库地址/);
    expect(parseNewProject(input())).toEqual(input());
  });

  it("失败或取消时不留文件", async () => {
    env.clone = (_from, dir, options) => gitClone(at("missing"), dir, { ...options, allowLocal: true });
    await expect(createProject(input(), store, env)).rejects.toThrow(/找不到这个仓库/);
    const control = new AbortController();
    env.clone = async (_from, dir) => {
      fs.mkdirSync(dir);
      control.abort();
    };
    await expect(createProject(input(), store, env, { signal: control.signal })).rejects.toThrow(/取消/);
    await expect(gitClone(origin(), at("x"), { signal: control.signal, allowLocal: true })).rejects.toThrow(/取消/);
    expect(fs.readdirSync(at("code"))).toEqual([]);
    expect(host.config.workspaces).toEqual([]);
  });

  it("放进已共享的目录时在别处下载", async () => {
    host.config.workspaces = [at("code")];
    let staged = "";
    env.clone = async (_from, dir) => {
      staged = dir;
      fs.mkdirSync(dir);
    };
    expect(await createProject(input(), store, env)).toBe(at("code", "demo"));
    expect(staged.startsWith(env.appHome)).toBe(true);
  });

  it("进度和错误换成易懂的说明", () => {
    expect(cloneProgress("Receiving objects:  45% (450/1000), 1.20 MiB | 2.00 MiB/s")).toBe("正在下载 45%（1.20 MiB，2.00 MiB/s）");
    expect(cloneError("Cloning into 'x'...\nHost key verification failed.\nfatal: Could not read from remote repository.")).toMatch(/^这台 Mac 还没有信任/);
    expect(cloneError("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toMatch(/^认证失败/);
  });
});
