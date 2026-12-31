// 解析 OSC 52：CLI 把选中文本写到宿主剪贴板。查询请求不回传本机内容。

const LIMIT = 1_000_000;

function decodeBase64(payload: string): string {
  const binary = atob(payload);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/** 从 OSC 52 载荷取出要写入剪贴板的文本；查询或无法识别时返回 undefined。 */
export function oscClipboardText(data: string): string | undefined {
  const split = data.indexOf(";");
  if (split < 0) return undefined;
  const target = data.slice(0, split);
  const payload = data.slice(split + 1).replace(/\s/g, "");
  if (target && !/[cs]/i.test(target)) return undefined;
  if (!payload || payload === "?") return undefined;
  if (!/^[A-Za-z0-9+/]+=*$/.test(payload)) return undefined;
  try {
    const text = decodeBase64(payload);
    if (!text || text.length > LIMIT) return undefined;
    return text;
  } catch {
    return undefined;
  }
}
