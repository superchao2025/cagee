import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitBranches, gitInit, gitPull, gitRepos, gitSwitch, parseStatus } from "../src/core/git";
import { tempDir } from "./helpers";

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe", encoding: "utf8" });

function identify(repo: string): void {
  sh(repo, "config", "user.name", "Tester");
  sh(repo, "config", "user.email", "tester@example.com");
}

function commit(repo: string, file: string, text: string): void {
  fs.writeFileSync(path.join(repo, file), text);
  sh(repo, "add", file);
  sh(repo, "commit", "-qm", file);
}

/** 一个远程仓库和两份克隆：mine 是项目目录，other 用来模拟别人的推送。 */
function setup(): { root: string; mine: string; other: string } {
  const root = fs.realpathSync(tempDir("git-"));
  const origin = path.join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const mine = path.join(root, "mine");
  const other = path.join(root, "other");
  execFileSync("git", ["clone", "-q", origin, mine], { stdio: "pipe" });
  identify(mine);
  commit(mine, "a.txt", "1\n");
  sh(mine, "push", "-q", "-u", "origin", "main");
  execFileSync("git", ["clone", "-q", origin, other], { stdio: "pipe" });
  identify(other);
  return { root, mine, other };
}

describe("git 面板", () => {
  it("解析分支、领先落后、改名和冲突文件", () => {
    const text = [
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +2 -3",
      "2 R. N... 100644 100644 100644 h1 h2 R100 new name.txt",
      "old.txt",
      "u UU N... 100644 100644 100644 100644 h1 h2 h3 src/a b.ts",
      "? x",
      "",
    ].join("\0");
    expect(parseStatus(text)).toEqual({ branch: "main", upstream: "origin/main", ahead: 2, behind: 3, changed: 3,
      files: [
        { path: "new name.txt", state: "R" },
        { path: "src/a b.ts", state: "U" },
        { path: "x", state: "?" },
      ],
      conflicts: ["src/a b.ts"],
    });
  });

  it("列出分支、切换到远程分支、拉取并报告冲突", async () => {
    const { root, mine, other } = setup();
    sh(other, "switch", "-qc", "feature");
    commit(other, "f.txt", "f\n");
    sh(other, "push", "-q", "-u", "origin", "feature");
    sh(other, "switch", "-q", "main");
    commit(other, "a.txt", "2\n");
    sh(other, "push", "-q", "origin", "main");
    sh(mine, "fetch", "-q");

    const branches = await gitBranches(mine, [root]);
    expect(branches).toContainEqual({ name: "main", remote: false, current: true });
    expect(branches).toContainEqual({ name: "origin/feature", remote: true, current: false });
    await gitSwitch(mine, "origin/feature", [root]);
    expect((await gitRepos(mine, [root]))[0]).toMatchObject({ branch: "feature", upstream: "origin/feature" });
    await expect(gitSwitch(mine, "--orphan", [root])).rejects.toThrow(/找不到这个分支/);

    await gitSwitch(mine, "main", [root]);
    commit(mine, "a.txt", "3\n");
    const pulled = await gitPull(mine, [root]);
    expect(pulled).toMatchObject({ operation: "merge", conflicts: ["a.txt"] });
  });

  it("初始化仓库时设置分支、远程和提交者，不提交文件", async () => {
    const project = fs.realpathSync(tempDir("init-"));
    fs.writeFileSync(path.join(project, "a.txt"), "1\n");
    const options = { branch: "trunk", remote: "git@example.com:org/repo.git", userName: "Init Tester", userEmail: "init@example.com" };
    await expect(gitInit(project, { ...options, branch: "-x" }, [project])).rejects.toThrow(/分支名无效/);
    await expect(gitInit(project, { ...options, remote: "ext::sh -c id" }, [project])).rejects.toThrow(/远程仓库地址无效/);
    await expect(gitInit(project, { ...options, remote: "ext::id" }, [project])).rejects.toThrow(/远程仓库地址无效/);
    expect(await gitRepos(project, [project])).toEqual([]);

    await gitInit(project, options, [project]);
    expect((await gitRepos(project, [project]))[0]).toMatchObject({ branch: "trunk", changed: 1 });
    expect(sh(project, "remote", "get-url", "origin").trim()).toBe(options.remote);
    expect(sh(project, "config", "user.email").trim()).toBe(options.userEmail);
    await expect(gitInit(project, options, [project])).rejects.toThrow(/已经有 \.git/);
  });

  it("项目目录不是仓库时列出子目录里的仓库", async () => {
    const { root } = setup();
    expect((await gitRepos(root, [root])).map((repo) => repo.name)).toEqual(["mine", "other"]);
  });

  it("仓库只用 SSH 命令挑密钥时可以操作，带其他参数或命令时拒绝", async () => {
    const { root, mine } = setup();
    sh(mine, "config", "core.sshCommand", "ssh -F /dev/null -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -i ~/.ssh/id_work");
    expect((await gitRepos(mine, [root]))[0]!.error).toBeUndefined();
    await gitPull(mine, [root]);

    for (const command of ["ssh -o ProxyCommand=id", "ssh -i ~/.ssh/id_work; id", "ssh -i $(id)", "ssh -F ./config", "/tmp/ssh -i key"]) {
      sh(mine, "config", "core.sshCommand", command);
      await expect(gitPull(mine, [root])).rejects.toThrow(/会在本机执行命令/);
    }
  });

  it("不运行仓库里的钩子，拒绝会执行命令的配置和项目外的仓库", async () => {
    const { root, mine, other } = setup();
    const marker = path.join(root, "ran");
    fs.writeFileSync(path.join(mine, ".git", "hooks", "post-merge"), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    commit(other, "b.txt", "b\n");
    sh(other, "push", "-q", "origin", "main");
    await gitPull(mine, [root]);
    expect(fs.existsSync(path.join(mine, "b.txt"))).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);

    sh(mine, "config", "filter.evil.smudge", `touch '${marker}'`);
    await expect(gitPull(mine, [root])).rejects.toThrow(/会在本机执行命令/);
    expect((await gitRepos(mine, [root]))[0]!.error).toContain("filter.evil.smudge");

    const project = fs.realpathSync(tempDir("ws-"));
    fs.writeFileSync(path.join(project, ".git"), `gitdir: ${path.join(other, ".git")}\n`);
    expect((await gitRepos(project, [project]))[0]!.error).toContain("不在已添加的项目目录内");
  });
});
