// 虚拟机里没有 Mac 的 git 配置，提交时把项目实际生效的用户名和邮箱带进去。
import { execFileSync } from "node:child_process";

function read(cwd: string, key: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "config", "--get", key], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** 返回 NAME=value 形式的环境变量；没配置的项不设置。 */
export function gitIdentityEnv(cwd: string): string[] {
  const name = read(cwd, "user.name");
  const email = read(cwd, "user.email");
  return [
    ...(name ? [`GIT_AUTHOR_NAME=${name}`, `GIT_COMMITTER_NAME=${name}`] : []),
    ...(email ? [`GIT_AUTHOR_EMAIL=${email}`, `GIT_COMMITTER_EMAIL=${email}`] : []),
  ];
}
