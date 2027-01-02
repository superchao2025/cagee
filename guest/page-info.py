#!/usr/bin/env python3
"""读取虚拟机 Chromium 当前页的 URL 和文本，供登录流程自动回填授权码。"""
import base64
import json
import os
import socket
import struct
import urllib.request

DEBUG = "http://127.0.0.1:9222"


def http_json(path):
    with urllib.request.urlopen(DEBUG + path, timeout=2) as resp:
        return json.load(resp)


def recv_exact(sock, size):
    buf = b""
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            raise EOFError("websocket closed")
        buf += chunk
    return buf


def ws_connect(url):
    rest = url[5:]
    hostport, _, path = rest.partition("/")
    host, _, port = hostport.partition(":")
    sock = socket.create_connection((host, int(port or "80")), timeout=3)
    key = base64.b64encode(os.urandom(16)).decode()
    sock.sendall(
        (
            f"GET /{path} HTTP/1.1\r\n"
            f"Host: {hostport}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
            "\r\n"
        ).encode()
    )
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = sock.recv(4096)
        if not chunk:
            raise EOFError("handshake failed")
        data += chunk
    if b" 101 " not in data.split(b"\r\n", 1)[0] + b" ":
        raise RuntimeError("websocket upgrade failed")
    return sock


def ws_send(sock, payload):
    mask = os.urandom(4)
    header = bytearray([0x81])
    size = len(payload)
    if size < 126:
        header.append(0x80 | size)
    elif size < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", size))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", size))
    header.extend(mask)
    sock.sendall(header + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))


def ws_recv(sock):
    while True:
        header = recv_exact(sock, 2)
        opcode = header[0] & 0x0F
        masked = header[1] & 0x80
        size = header[1] & 0x7F
        if size == 126:
            size = struct.unpack("!H", recv_exact(sock, 2))[0]
        elif size == 127:
            size = struct.unpack("!Q", recv_exact(sock, 8))[0]
        mask = recv_exact(sock, 4) if masked else b""
        payload = recv_exact(sock, size)
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if opcode == 0x8:
            raise EOFError("websocket closed")
        if opcode in (0x1, 0x2):
            return payload


def cdp_evaluate(ws_url, expression):
    sock = ws_connect(ws_url)
    try:
        ws_send(
            sock,
            json.dumps(
                {"id": 1, "method": "Runtime.evaluate", "params": {"expression": expression, "returnByValue": True}}
            ).encode(),
        )
        while True:
            data = json.loads(ws_recv(sock).decode())
            if data.get("id") == 1:
                return data.get("result", {}).get("result", {}).get("value")
    finally:
        sock.close()


def pick_page(pages):
    usable = [page for page in pages if page.get("type") == "page" and page.get("webSocketDebuggerUrl")]
    if not usable:
        return None

    def score(page):
        url = page.get("url") or ""
        value = 0
        if "localhost" in url and "callback" in url:
            value += 5
        if any(token in url for token in ("oauth", "login", "authorize", "claude", "cursor", "grok", "x.ai", "anthropic", "openai", "chatgpt")):
            value += 3
        return value

    return max(usable, key=score)


def main():
    try:
        pages = http_json("/json")
    except Exception as err:
        print(json.dumps({"ok": False, "error": str(err)}))
        return
    page = pick_page(pages if isinstance(pages, list) else [])
    if not page:
        print(json.dumps({"ok": False, "error": "no page"}))
        return
    url = page.get("url") or ""
    try:
        text = cdp_evaluate(page["webSocketDebuggerUrl"], "document.body ? document.body.innerText : ''") or ""
        print(json.dumps({"ok": True, "url": url, "text": str(text)[:20000]}))
    except Exception as err:
        print(json.dumps({"ok": True, "url": url, "text": "", "error": str(err)}))


if __name__ == "__main__":
    main()
