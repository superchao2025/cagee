// 把 kubeconfig 里引用的证书文件收成内嵌数据，虚拟机里的 kubectl 才能直接用。
import fs from "node:fs";
import path from "node:path";

const FILE_KEYS = ["certificate-authority", "client-certificate", "client-key"] as const;
const LIMIT = 1_000_000;

function dataKey(key: (typeof FILE_KEYS)[number]): string {
  return `${key}-data`;
}

/** 读出证书文件并写成 *-data。已经内嵌的保持原样。 */
export function flattenKubeconfig(text: string, baseDir: string): string {
  if (Buffer.byteLength(text) > LIMIT) throw new Error("kubeconfig 太大");
  return text
    .split(/\n/)
    .map((line) => {
      const match = /^(\s*)(certificate-authority|client-certificate|client-key):\s*(.+?)\s*$/.exec(line);
      if (!match) return line;
      const [, indent, key, raw] = match;
      const value = raw!.replace(/^['"]|['"]$/g, "");
      if (!value || value === "null") return line;
      const file = path.isAbsolute(value) ? value : path.resolve(baseDir, value);
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error(`kubeconfig 引用的文件不存在：${value}`);
      const data = fs.readFileSync(file);
      if (data.length > LIMIT) throw new Error(`kubeconfig 引用的文件太大：${value}`);
      return `${indent}${dataKey(key as (typeof FILE_KEYS)[number])}: ${data.toString("base64")}`;
    })
    .join("\n");
}

export function readFlatKubeconfig(file: string): string {
  if (!path.isAbsolute(file) || !fs.existsSync(file)) throw new Error(`找不到 kubeconfig 文件：${file}`);
  const text = fs.readFileSync(file, "utf8");
  return flattenKubeconfig(text, path.dirname(file));
}
