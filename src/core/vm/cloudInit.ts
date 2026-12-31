import fs from "node:fs";
import path from "node:path";
import { paths, writeFileAtomic } from "../paths";
import { SSH_VSOCK_PORT } from "./vfkit";

export function userData(publicKey: string): string {
  const unit = (lines: string[]) => lines.map((line) => `      ${line}`).join("\n");
  return `#cloud-config
hostname: cage
manage_etc_hosts: true
users:
  - name: cage
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    lock_passwd: true
    ssh_authorized_keys:
      - ${publicKey}
ssh_pwauth: false
package_update: false
package_upgrade: false
write_files:
  - path: /etc/systemd/system/cage-ssh.socket
    content: |
${unit(["[Unit]", "Description=Cage SSH over vsock", "[Socket]", `ListenStream=vsock::${SSH_VSOCK_PORT}`, "Accept=yes", "[Install]", "WantedBy=sockets.target"])}
  - path: /etc/systemd/system/cage-ssh@.service
    content: |
${unit(["[Unit]", "Description=Cage SSH session", "[Service]", "ExecStartPre=/bin/mkdir -p /run/sshd", "ExecStart=-/usr/sbin/sshd -i", "StandardInput=socket", "KillMode=process"])}
runcmd:
  - [systemctl, daemon-reload]
  - [sh, -c, "ssh-keygen -A"]
  - [systemctl, enable, --now, cage-ssh.socket]
`;
}

export function writeCloudInit(publicKey: string): string[] {
  const dir = path.join(paths.vm, "cloud-init");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = {
    "user-data": userData(publicKey),
    "meta-data": "instance-id: cagee-1\nlocal-hostname: cage\n",
    "network-config": "version: 2\nethernets: {}\n",
  };
  return Object.entries(files).map(([name, content]) => {
    const file = path.join(dir, name);
    writeFileAtomic(file, content);
    return file;
  });
}
