// node-pty 的预编译包里 spawn-helper 缺少可执行权限，不修会报 posix_spawnp failed。
const fs = require("node:fs");
const path = require("node:path");

for (const arch of ["darwin-arm64", "darwin-x64"]) {
  const helper = path.join(__dirname, "..", "node_modules", "node-pty", "prebuilds", arch, "spawn-helper");
  if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
}
