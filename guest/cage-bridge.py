#!/usr/bin/env python3
"""把虚拟机内的本地连接经 vsock 转给宿主：检查网关、MCP 代理、adb、iOS 模拟器、Docker 和本机构建。"""
import asyncio
import functools
import os
import socket
import sys

HOST_CID = 2
GATE_PORT = 1080
# 远程 MCP 服务经宿主代理转发，密钥留在宿主。
MCP_PORT = 1085
# 设备与 Docker 通道；功能是否开启由宿主决定。
ADB_LISTEN = 5037
ADB_PORT = 1081
UNIX_LISTENERS = (("/run/cage/ios.sock", 1082), ("/run/docker.sock", 1083), ("/run/cage/build.sock", 1084))


async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
        if writer.can_write_eof():
            writer.write_eof()
    except (ConnectionError, OSError):
        writer.close()


async def handle(port, client_reader, client_writer):
    loop = asyncio.get_running_loop()
    sock = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    sock.setblocking(False)
    try:
        await loop.sock_connect(sock, (HOST_CID, port))
        reader, writer = await asyncio.open_connection(sock=sock)
    except OSError:
        sock.close()
        client_writer.close()
        return
    try:
        await asyncio.gather(pipe(client_reader, writer), pipe(reader, client_writer))
    finally:
        writer.close()
        client_writer.close()


async def listen_unix(path, port):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    server = await asyncio.start_unix_server(functools.partial(handle, port), path)
    # 虚拟机内不分用户限制：会话以普通用户运行，需要能连接。
    os.chmod(path, 0o666)
    return server


async def main():
    servers = [await asyncio.start_server(functools.partial(handle, GATE_PORT), "127.0.0.1", GATE_PORT)]
    # 附加通道监听失败不能拖垮网关桥接。
    try:
        servers.append(await asyncio.start_server(functools.partial(handle, MCP_PORT), "127.0.0.1", MCP_PORT))
    except OSError as err:
        print(f"MCP 通道监听失败: {err}", file=sys.stderr)
    try:
        servers.append(await asyncio.start_server(functools.partial(handle, ADB_PORT), "127.0.0.1", ADB_LISTEN))
    except OSError as err:
        print(f"adb 通道监听失败: {err}", file=sys.stderr)
    for path, port in UNIX_LISTENERS:
        try:
            servers.append(await listen_unix(path, port))
        except OSError as err:
            print(f"{path} 监听失败: {err}", file=sys.stderr)
    await asyncio.gather(*(server.serve_forever() for server in servers))


asyncio.run(main())
