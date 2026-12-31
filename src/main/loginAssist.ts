// 登录时浏览器页不再展示终端：授权码由这里从虚拟机页面读出并填回 CLI。
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { resourceDir } from "../core/paths";
import { sshExec } from "../core/vm/ssh";

const PASTE_PROMPT = /paste code here|paste the code|enter (?:the )?(?:authentication |authorization |login )?code|粘贴.{0,8}代码/i;
const HASH_CODE = /\b([A-Za-z0-9_-]{16,}#[A-Za-z0-9._~+/=-]{8,})\b/;
const LABELED_CODE =
  /(?:authentication code|authorization code|your code|login code|验证码|授权码)[:\s]+([A-Za-z0-9._~+/=#-]{16,})/i;

export function waitingForLoginCode(output: string): boolean {
  return PASTE_PROMPT.test(stripVTControlCharacters(output).slice(-4000));
}

export function extractLoginUrl(output: string): string {
  const text = stripVTControlCharacters(output);
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+/g)) {
    const url = match[0].replace(/[),.;]+$/, "");
    try {
      const host = new URL(url).hostname;
      // Codex 登录会先打印本机回调地址，真正要打开的是后面的授权页。
      if (host === "localhost" || host === "127.0.0.1") continue;
      return url;
    } catch {
      // 截出来的不一定是合法 URL。
    }
  }
  return "";
}

/** 登录页必须是真正打开的 http(s) 页面；空白页、崩溃页和恢复页都不算。 */
export function loginPageReady(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function extractLoginCode(url: string, text: string): string {
  try {
    const parsed = new URL(url);
    const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (local && parsed.searchParams.get("code")) return "";
    const fromQuery = parsed.searchParams.get("code") ?? "";
    if (!local && fromQuery.length >= 16) return fromQuery;
  } catch {
    // 页面地址不一定是合法 URL。
  }
  return text.match(HASH_CODE)?.[1] ?? text.match(LABELED_CODE)?.[1] ?? "";
}

export async function readBrowserPage(): Promise<{ url: string; text: string }> {
  const script = fs.readFileSync(path.join(resourceDir("guest"), "page-info.py"));
  const out = await sshExec("python3 -", { input: script, timeoutMs: 8_000 });
  const parsed = JSON.parse(out.trim().split("\n").pop() ?? "{}") as { url?: string; text?: string };
  return { url: parsed.url ?? "", text: parsed.text ?? "" };
}
