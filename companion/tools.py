"""Файловые инструменты локальной модели: одна папка проекта и ничего вне неё.

Ими пользуется mcp_server.py: так их видит модель в LM Studio или Cline.
"""
import fnmatch
import json
import subprocess
import time
from pathlib import Path

import bridge

QUESTIONS = "Вопросы.md"
# Задание и проверки модель читает, но не меняет; вопросы пишутся только своим инструментом.
READ_ONLY = ("Задание.md", QUESTIONS, "tests/")
# Пароли и ключи программа не читает и не отдаёт. Список можно менять.
SECRET_NAMES = (".env*", "*.key", "*.pem", "*.pfx", "*password*", "*passwd*", "*пароли*", "keys", ".git",
                "bridge-token*")
MAX_FILE_CHARS = 200_000
MAX_ANSWER_CHARS = 30_000
# Меньше, чем timeout сервера в mcp.json: иначе LM Studio оборвёт вызов раньше нас.
ASK_WAIT_SECONDS = 540
PICKUP_SECONDS = 75


class Box:
    def __init__(self, root, commit=False):
        self.root = Path(root).resolve()
        self.commit = commit

    def _inside(self, path):
        # Полный путь внутрь папки проекта равнозначен короткому; остальные отклоняются.
        if Path(path).is_absolute():
            if not Path(path).is_relative_to(self.root):
                raise ValueError("путь вне папки проекта")
            path = Path(path).relative_to(self.root).as_posix()
        parts = path.replace("\\", "/").split("/")
        # ':' открывает скрытый поток NTFS, а точку или пробел в конце имени Windows отбрасывает.
        if any(part not in (".", "..") and (part.endswith((".", " ")) or ":" in part) for part in parts):
            raise ValueError("недопустимое имя файла")
        full = (self.root / path).resolve()
        if full != self.root and self.root not in full.parents:
            raise ValueError("путь вне папки проекта")
        if any(self._secret(part) for part in full.relative_to(self.root).parts):
            raise ValueError("файл с паролями или ключами, доступ закрыт")
        return full

    @staticmethod
    def _secret(name):
        return any(fnmatch.fnmatch(name.lower(), pattern) for pattern in SECRET_NAMES)

    def _writable(self, path):
        full = self._inside(path)
        name = full.relative_to(self.root).as_posix().lower()
        for locked in READ_ONLY:
            if name == locked.lower() or (locked.endswith("/") and name.startswith(locked.lower())):
                raise ValueError(f"{name} только для чтения")
        return full

    def _git(self, *arguments):
        # Файлы в папке пишет модель. Без этих ключей git принял бы разложенные ею HEAD и config за
        # репозиторий или запустил бы написанный ею перехватчик и выполнил чужую команду.
        safe = ("-c", "safe.bareRepository=explicit", "-c", "core.fsmonitor=false",
                "-c", "core.hooksPath=/dev/null")
        # stdin занят обменом с LM Studio.
        return subprocess.run(["git", *safe, "-C", str(self.root), *arguments], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120).returncode

    def _save(self, full, note):
        """Коммит только этого файла. False, если папка не в git или сохранять нечего."""
        if not self.commit or not full.exists():
            return False
        rel = full.relative_to(self.root).as_posix()
        if self._git("add", "--", rel) != 0:
            return False
        return self._git("commit", "-q", "-m", f"{note}: {rel}", "--", rel) == 0

    def list_files(self):
        names = []
        for path in sorted(self.root.rglob("*")):
            rel = path.relative_to(self.root)
            if path.is_file() and not any(self._secret(part) for part in rel.parts):
                names.append(rel.as_posix())
        return "\n".join(names) or "папка пуста"

    def read_file(self, path):
        text = self._inside(path).read_text(encoding="utf-8")
        if len(text) > MAX_FILE_CHARS:
            raise ValueError(f"файл больше {MAX_FILE_CHARS} знаков")
        return text

    def _change(self, full, text):
        self._save(full, "перед правкой модели")
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_text(text, encoding="utf-8")
        return ", сохранено в git" if self._save(full, "правка модели") else ""

    def write_file(self, path, content):
        saved = self._change(self._writable(path), content)
        return f"записано, {len(content)} знаков{saved}"

    def replace_text(self, path, old, new):
        full = self._writable(path)
        text = full.read_text(encoding="utf-8")
        found = text.count(old)
        if found != 1:
            raise ValueError(f"кусок должен встречаться ровно один раз, а встречается {found}")
        return "заменено" + self._change(full, text.replace(old, new))

    def delete_file(self, path):
        full = self._writable(path)
        if not full.is_file():
            raise ValueError("такого файла нет; папки не удаляются")
        rel = full.relative_to(self.root).as_posix()
        self._save(full, "перед удалением моделью")
        # Удаляем, только если в git лежит ровно то, что сейчас на диске.
        kept = (self.commit and self._git("ls-files", "--error-unmatch", "--", rel) == 0
                and self._git("diff", "--quiet", "HEAD", "--", rel) == 0)
        if not kept:
            raise ValueError("копию файла в git сохранить не удалось, не удаляю")
        full.unlink()
        self._git("add", "--all", "--", rel)
        self._git("commit", "-q", "-m", f"удалено моделью: {rel}", "--", rel)
        return f"удалено, прежнее содержимое есть в git"

    def _order(self, kind, topic, files):
        names = [name.strip() for name in files.split(",") if name.strip()]
        attached = [{"name": name, "text": self.read_file(name)} for name in names]
        bridge.ensure(self.root)
        return bridge.request("/orders", {"kind": kind, "topic": topic, "files": attached})["id"]

    def ask_chat(self, question, files):
        number = self._order("ask", question, files)
        started = time.monotonic()
        while time.monotonic() - started < ASK_WAIT_SECONDS:
            time.sleep(2)
            state = bridge.request("/state")
            if state.get("id") != number:
                return "ошибка: вопрос заменён другим заданием"
            if state["status"] in ("done", "failed"):
                return self.debate_result()
            if state["status"] == "waiting" and time.monotonic() - started > PICKUP_SECONDS:
                note = ("расширение не взяло вопрос: проверь, открыт ли браузер, включено ли подключение "
                        "и не идёт ли в панели спор")
                bridge.request("/report", {"id": number, "status": "failed", "note": note})
                return f"вопрос не задан: {note}"
        return "чат ещё не ответил. Не повторяй вопрос: ответ забирается инструментом debate_result."

    def start_debate(self, topic, files):
        self._order("debate", topic, files)
        return ("задание передано расширению; спор идёт несколько минут. Не жди и не проверяй сам: "
                "сообщи пользователю и закончи ответ. Итог забирается инструментом debate_result, когда он попросит.")

    def debate_result(self):
        try:
            state = bridge.request("/state")
        except OSError:
            return "программа связи не запущена, спора нет"
        status, note = state.get("status"), state.get("note", "")
        silent = state["silent"]
        link = ("расширение ещё ни разу не обращалось: проверь, открыт ли браузер и включено ли подключение в AI Debator"
                if silent is None else f"расширение обращалось {silent} с назад")
        if status is None:
            return "спора нет"
        if status == "waiting":
            return f"задание ждёт расширение; {link}"
        if status == "running":
            return f"спор идёт. {note}".strip() + f"; {link}. Не проверяй повторно в этом ответе."
        if "file" not in state:
            return f"ответа нет: {note}" if state["kind"] == "ask" else f"спор не состоялся: {note}"
        text = self.read_file(state["file"])
        if state["kind"] == "ask":
            more = "\n\n[ответ обрезан, целиком он в файле]" if len(text) > MAX_ANSWER_CHARS else ""
            return f"ответ чата, сохранён в файле {state['file']}\n\n{text[:MAX_ANSWER_CHARS]}{more}"
        start = text.find("## Отчёт ведущего")
        end = text.find("\n## ", start + 3)
        report = text[start:end if end > 0 else len(text)].strip()
        return f"спор окончен. {note}\nПолный итог в файле {state['file']}\n\n{report}"

    def add_question(self, question, suggestion):
        path = self.root / QUESTIONS
        text = path.read_text(encoding="utf-8") if path.exists() else "# Вопросы модели\n"
        number = text.count("\n## ") + 1
        saved = self._change(path, f"{text}\n## {number}. {question.strip()}\n\nЧто предлагаю: {suggestion.strip()}\n")
        return f"вопрос {number} записан{saved}"


def spec(name, description, **fields):
    return {"name": name, "description": description, "parameters": {
        "type": "object", "required": list(fields),
        "properties": {key: {"type": "string", "description": text} for key, text in fields.items()}}}


SPECS = [
    spec("list_files", "Список файлов проекта"),
    spec("read_file", "Прочитать файл целиком", path="путь внутри проекта"),
    spec("write_file", "Создать файл или переписать целиком", path="путь внутри проекта",
         content="всё содержимое файла"),
    spec("replace_text", "Заменить в файле один кусок текста", path="путь внутри проекта",
         old="кусок, который есть в файле ровно один раз", new="чем заменить"),
    spec("delete_file", "Удалить один файл (не папку)", path="путь внутри проекта"),
    spec("ask_chat", "Спросить один чат-модель в интернете и дождаться ответа: образец кода, формула, разбор ошибки",
         question="вопрос целиком, со всем, что чат должен знать", files="файлы проекта через запятую или пустая строка"),
    spec("start_debate", "Начать спор чат-моделей через AI Debator, когда нужен их совет", topic="что обсудить и что нужно получить",
         files="файлы проекта для участников через запятую или пустая строка"),
    spec("debate_result", "Узнать, чем кончился спор, и получить отчёт"),
    spec("add_question", "Записать вопрос владельцу по неясному месту задания", question="вопрос одним абзацем",
         suggestion="какой ответ ты предлагаешь и почему"),
]


def call(box, name, arguments):
    """(успех, текст для модели). arguments — словарь или строка JSON."""
    if name not in {item["name"] for item in SPECS}:
        return False, f"ошибка: нет инструмента {name}"
    try:
        if isinstance(arguments, str):
            arguments = json.loads(arguments or "{}")
        return True, getattr(box, name)(**arguments)
    except (ValueError, TypeError, OSError, subprocess.TimeoutExpired) as error:
        return False, f"ошибка: {error}"
