// 打包界面脚本并复制静态文件。
import { build } from "esbuild";
import fs from "node:fs";

await build({
  entryPoints: ["src/renderer/app.ts"],
  bundle: true,
  format: "esm",
  target: "chrome140",
  outdir: "dist/renderer",
  logLevel: "warning",
});
for (const file of ["index.html", "style.css", "chat.css", "workspace.css", "settings.css", "vm.css", "network.css", "home.css"]) {
  fs.copyFileSync(`src/renderer/${file}`, `dist/renderer/${file}`);
}
fs.cpSync("src/renderer/mascots", "dist/renderer/mascots", { recursive: true });
fs.copyFileSync("node_modules/@xterm/xterm/css/xterm.css", "dist/renderer/xterm.css");
