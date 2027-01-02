// 克隆项目用的仓库地址。界面和主进程共用。
import { PROJECT_ALIAS_MAX } from "./projectGroups";

const SCHEMES = ["https:", "http:", "ssh:", "git:", "git+ssh:", "ssh+git:"];
const INVALID = "请填写 Git 仓库地址，例如 https://github.com/owner/repo.git 或 git@github.com:owner/repo.git";

export interface GitSource {
  url: string;
  /** 从地址里取出的仓库名，取不出时为空。 */
  name: string;
}

function repoName(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.at(-1) === ".git") parts.pop();
  let last = parts.at(-1) ?? "";
  try {
    last = decodeURIComponent(last);
  } catch {
    // 保留原样。
  }
  return last
    .replace(/\.git$/i, "")
    .replace(/[/\\:,"'\u0000-\u001f]/g, "-")
    .replace(/^\.+/, "")
    .slice(0, PROJECT_ALIAS_MAX)
    .trim();
}

/** 只接受网络上的仓库；可以直接粘贴 “git clone 地址”。无效时抛错。 */
export function parseGitUrl(input: string): GitSource {
  let url = input.trim();
  if (!url) throw new Error("请填写仓库地址");
  const pasted = /^git\s+clone\s+(\S+)$/.exec(url);
  if (pasted) url = pasted[1]!;
  url = url.replace(/^(["'<])(.*)["'>]$/, "$2");
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+\/[^/\s]+\/\S+$/i.test(url)) url = `https://${url}`;
  // “名称::地址”会调用远程助手程序，例如 ext:: 能执行任意命令。
  if (url.length > 1000 || /[\s\u0000-\u001f]/.test(url) || url.startsWith("-") || /^[\w+.-]+::/.test(url)) throw new Error(INVALID);

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(INVALID);
    }
    if (!SCHEMES.includes(parsed.protocol) || !parsed.hostname || parsed.hostname.startsWith("-") || parsed.username.startsWith("-")) throw new Error(INVALID);
    if (parsed.password) throw new Error("地址里不要带密码或令牌，请使用这台 Mac 上已配置的 Git 凭据");
    const web = parsed.protocol === "https:" || parsed.protocol === "http:";
    let pathname = parsed.pathname;
    if (web) {
      // 从浏览器地址栏复制的分支或文件页面。
      const host = parsed.hostname.toLowerCase();
      const page = /^(www\.)?(github\.com|gitee\.com|bitbucket\.org)$/.test(host) ? /^(\/[^/]+\/[^/]+)\/.+/.exec(pathname) : /^(\/.+?)\/-\/.*/.exec(pathname);
      if (page || parsed.search || parsed.hash) {
        if (page) pathname = page[1]!;
        parsed.pathname = pathname;
        parsed.search = "";
        parsed.hash = "";
        url = parsed.href;
      }
    }
    if (!pathname.replace(/\//g, "")) throw new Error(INVALID);
    return { url, name: repoName(pathname) };
  }

  const scp = /^(?:([\w.][\w.-]*)@)?([\w][\w.-]*):(?!\/?\/)(.+)$/.exec(url);
  if (!scp || (!scp[1] && !scp[2]!.includes("."))) throw new Error(INVALID);
  return { url, name: repoName(scp[3]!) };
}
