"""Очередь между моделью и расширением AI Debator. Только на этом компьютере и только с ключом.

    python -X utf8 companion/bridge.py <папка для итогов>

Запускается сама из инструмента start_debate и живёт отдельно от LM Studio: та отключает
MCP-сервер, не дожидаясь конца спора.
"""
import json
import os
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DEFAULT_PORT = 8790
TOKEN_FILE = Path(__file__).resolve().parent.parent / ".work" / "bridge-token.txt"
MAX_BODY = 5_000_000


def token():
    if not TOKEN_FILE.exists():
        TOKEN_FILE.parent.mkdir(exist_ok=True)
        TOKEN_FILE.write_text(secrets.token_urlsafe(24), encoding="utf-8")
    return TOKEN_FILE.read_text(encoding="utf-8").strip()


def port():
    """Порт из .work/bridge-port.txt; тот же задаётся в панели AI Debator."""
    chosen = TOKEN_FILE.with_name("bridge-port.txt")
    text = chosen.read_text(encoding="utf-8-sig").strip() if chosen.exists() else ""
    if not text:
        return DEFAULT_PORT
    if not text.isdigit() or not 1024 <= int(text) <= 65535:
        raise ValueError("в .work/bridge-port.txt нужно число от 1024 до 65535")
    return int(text)


class Orders:
    """Одно задание за раз: вкладки чатов одни на всех."""

    def __init__(self, folder):
        self.folder = Path(folder).resolve()
        self.order = None
        self.seen = None  # когда расширение обращалось в последний раз
        self.lock = threading.Lock()

    def add(self, topic, files, kind="debate"):
        with self.lock:
            # Не взятое задание заменяется новым, а брошенное расширением не держит очередь.
            alive = self.seen is not None and time.time() - self.seen < 120
            if self.order and self.order["status"] == "running" and alive:
                raise ValueError("предыдущий спор или вопрос ещё не закончен")
            number = self.order["id"] + 1 if self.order else int(time.time())
            self.order = {"id": number, "status": "waiting", "note": "", "kind": kind, "topic": topic, "files": files}
            return number

    def take(self):
        with self.lock:
            self.seen = time.time()
            if not self.order or self.order["status"] != "waiting":
                return None
            self.order["status"] = "running"
            return {key: self.order[key] for key in ("id", "kind", "topic", "files")}

    def report(self, number, status, note="", markdown=""):
        with self.lock:
            self.seen = time.time()
            if not self.order or self.order["id"] != number:
                return
            if status != "running" and markdown:
                prefix = "Ответ-чата" if self.order["kind"] == "ask" else "Итог-спора"
                name = f"{prefix}-{time.strftime('%Y-%m-%d_%H-%M-%S')}.md"
                (self.folder / name).write_text(markdown, encoding="utf-8")
                self.order["file"] = name
            self.order.update(status=status, note=note)

    def state(self):
        with self.lock:
            order = dict(self.order or {})
            order.pop("files", None)
            order.pop("topic", None)
            order["silent"] = None if self.seen is None else int(time.time() - self.seen)
            return order


def handler(orders, key):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *arguments):
            pass

        def reply(self, code, data=None):
            body = json.dumps(data, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def allowed(self):
            # Проверка Host не даёт чужой странице достучаться, подменив адрес своего домена.
            host = f"127.0.0.1:{self.server.server_address[1]}"
            given = self.headers.get("Authorization", "")
            return self.headers.get("Host") == host and secrets.compare_digest(
                given.encode(), f"Bearer {key}".encode())

        def do_GET(self):
            if not self.allowed():
                return self.reply(403)
            if self.path == "/state":
                return self.reply(200, orders.state())
            if self.path == "/next":
                return self.reply(200, orders.take())
            self.reply(404)

        def do_POST(self):
            if not self.allowed():
                return self.reply(403)
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                return self.reply(413)
            try:
                data = json.loads(self.rfile.read(length) or b"{}")
                if self.path == "/orders":
                    return self.reply(200, {"id": orders.add(data["topic"], data["files"], data.get("kind", "debate"))})
                if self.path == "/report":
                    orders.report(data["id"], data["status"], data.get("note", ""), data.get("markdown", ""))
                    return self.reply(200, {})
                if self.path == "/stop":
                    self.reply(200, {})
                    return threading.Thread(target=self.server.shutdown).start()
            except (ValueError, KeyError) as error:
                return self.reply(400, {"error": str(error)})
            self.reply(404)

    return Handler


class Server(ThreadingHTTPServer):
    # На Windows повторное использование адреса пустило бы вторую копию на тот же порт.
    allow_reuse_address = False


def serve(folder, number=None, key=None):
    return Server(("127.0.0.1", number or port()), handler(Orders(folder), key or token()))


def request(path, data=None):
    body = None if data is None else json.dumps(data, ensure_ascii=False).encode()
    message = urllib.request.Request(f"http://127.0.0.1:{port()}{path}", body,
                                     {"Authorization": f"Bearer {token()}"})
    # Мимо системного прокси: он не должен видеть ни ключ, ни файлы проекта.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(message, timeout=10) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        answer = json.loads(error.read() or b"null")
        raise ValueError((answer or {}).get("error") or f"программа связи ответила {error.code}")


def launch(folder):
    """Процесс создаёт служба Windows (WMI), а не мы: LM Studio, отключая MCP-сервер,
    закрывает и всех его потомков, даже отсоединённых."""
    quiet = Path(sys.executable).with_name("pythonw.exe")
    command = subprocess.list2cmdline([str(quiet), "-X", "utf8", str(Path(__file__).resolve()),
                                       str(Path(folder).resolve())])
    script = ("$made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create "
              "-Arguments @{CommandLine=$env:COMPANION_COMMAND}; exit $made.ReturnValue")
    done = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
                          env={**os.environ, "COMPANION_COMMAND": command}, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
                          creationflags=subprocess.CREATE_NO_WINDOW)
    if done.returncode:
        raise ValueError("программа связи не запустилась")


def ensure(folder):
    """Запустить программу связи, если она ещё не работает."""
    try:
        request("/state")
        return
    except urllib.error.URLError:
        pass
    launch(folder)
    for _ in range(50):
        time.sleep(0.2)
        try:
            request("/state")
            return
        except urllib.error.URLError:
            continue
    raise ValueError("программа связи не запустилась")


if __name__ == "__main__":
    try:
        serve(sys.argv[1]).serve_forever()
    except OSError:
        pass  # уже запущена
