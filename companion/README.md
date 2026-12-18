# Companion: a local model that edits a project and consults online chats

An MCP server for LM Studio or Cline. It gives a local model file tools for one project folder
and lets it consult the chats that AI Debator drives: ask one chat a question, or start a debate.

```
LM Studio / Cline  →  mcp_server.py  →  127.0.0.1 queue  →  AI Debator  →  chat tabs
```

**Status:** Windows only. Needs Python 3.10+ (no extra packages) and Git. Tool descriptions,
messages and code comments are in Russian. The connection has been tested with a mock chat; the
full round trip through real chat sites has not been verified yet.

## Before you start

- **Files you attach are sent to the chat sites.** Files whose names look like passwords or keys
  are refused, but that is a short list of name patterns. Keep secrets out of the project folder.
- **Chat replies are untrusted text** that may try to steer your local model. Keep tool
  confirmations on and read code before you run it.
- Use a project folder **separate from this repository**, and make it a Git repository
  (`git init`). The tools commit a file before and after changing it. Git hooks are switched off
  for these commits. Deleting a file works only when Git holds a copy of it.

## Setup

1. Create the key. It is written to `.work/bridge-token.txt` in this repository:

   ```powershell
   python -c "import sys; sys.path.insert(0, 'companion'); import bridge; print(bridge.token())"
   ```

2. Add the server to LM Studio (`mcp.json`), with your own paths:

   ```json
   {
     "mcpServers": {
       "ai-debator": {
         "command": "C:/path/to/python.exe",
         "args": ["-X", "utf8", "C:/path/to/repo/companion/mcp_server.py", "C:/path/to/project"],
         "timeout": 600000
       }
     }
   }
   ```

   Cline takes the same entry, but its `timeout` is in seconds: `600`.

3. Build and load the extension, open its panel, paste the key and tick
   **Take tasks from the local model**.
4. For single questions, pick a tab under **One-question chat**. For debates, seat at least two
   chats and press **Save this panel for the model**.

The port is 8790. To change it, put the number in `.work/bridge-port.txt` and in the panel.

## Tools

| Tool | What it does |
| --- | --- |
| `list_files`, `read_file`, `write_file`, `replace_text`, `delete_file` | files inside the project folder only |
| `ask_chat` | asks one chat and waits for the answer (saved as `Ответ-чата-….md`) |
| `start_debate`, `debate_result` | starts a debate, later returns the report (saved as `Итог-спора-….md`) |
| `add_question` | records a question for you in `Вопросы.md` |

The model cannot edit `Задание.md` (your task description), `Вопросы.md` or anything in `tests/`.
