"""MCP-сервер: файлы папки проекта для модели в чате LM Studio.

Запускает его сама LM Studio по записи в mcp.json:
    python -X utf8 <путь>/companion/mcp_server.py <папка проекта>
Сторонних пакетов не нужно. Обмен — по строке JSON на сообщение через stdin и stdout.
"""
import json
import sys

from tools import SPECS, Box, call


def reply(box, message):
    """Ответ на одно сообщение или None, если отвечать не нужно."""
    method, ident = message.get("method"), message.get("id")
    if ident is None:
        return None
    params = message.get("params") or {}
    if method == "initialize":
        result = {"protocolVersion": params.get("protocolVersion", "2025-03-26"),
                  "capabilities": {"tools": {}},
                  "serverInfo": {"name": "ai-debator-companion", "version": "3"}}
    elif method == "tools/list":
        result = {"tools": [{"name": s["name"], "description": s["description"], "inputSchema": s["parameters"]}
                            for s in SPECS]}
    elif method == "tools/call":
        done, text = call(box, params.get("name"), params.get("arguments") or {})
        result = {"content": [{"type": "text", "text": text}], "isError": not done}
    elif method == "ping":
        result = {}
    else:
        return {"jsonrpc": "2.0", "id": ident, "error": {"code": -32601, "message": f"нет метода {method}"}}
    return {"jsonrpc": "2.0", "id": ident, "result": result}


def main():
    box = Box(sys.argv[1], commit=True)
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    for line in sys.stdin:
        if line.strip():
            answer = reply(box, json.loads(line))
            if answer:
                print(json.dumps(answer, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
