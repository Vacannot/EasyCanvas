"""Optional AI ranking of a task's material (PLAN.md tier 4).

The rules in relevance.py always decide what the candidates are. The AI only reorders them and adds a
short reason, when the user presses "Rank with AI" on a task. Nothing runs in the background.

Three kinds of provider, standard library only:
- "openai": any service that speaks the OpenAI chat-completions API: OpenRouter (with its free models),
  OpenAI, and Ollama or LM Studio on this computer (urllib).
- "anthropic": Anthropic's Messages API (urllib; the format follows the current API docs).
- "cli": a command-line AI tool the user is already signed in to (Claude Code, Codex, agy), run with
  subprocess: arguments as a list (never a shell), in an empty temporary folder, with tools off where the
  tool allows it, the Canvas token and AI keys removed from its environment, and a time limit.

Keys are saved in their own file next to the Canvas token, one per service host, and a key is only ever
sent to the host it was saved for. Keys are never logged, never put in error messages and never sent to
the page.
"""
import hashlib
import http.client
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

import content
import settings

PROVIDERS = {
    "off": {"label": "Off"},
    "openrouter": {"kind": "openai", "label": "OpenRouter", "base_url": "https://openrouter.ai/api/v1", "model": "openrouter/free",
                   "key": "required", "key_url": "https://openrouter.ai/settings/keys",
                   "note": "“openrouter/free” lets OpenRouter pick one of its free models each time. Free models "
                           "allow a limited number of requests per day."},
    "anthropic": {"kind": "anthropic", "label": "Anthropic (Claude API)", "base_url": "https://api.anthropic.com",
                  "model": "claude-haiku-5-5", "key": "required", "key_url": "https://platform.claude.com",
                  "note": "Needs an API key from the Claude Console. API use is billed by Anthropic separately "
                          "from a Claude subscription; to use your subscription instead, choose Claude Code."},
    "claude-code": {"kind": "cli", "tool": "claude", "label": "Claude Code (your Claude subscription)",
                    "model": "", "key": "none",
                    "note": "Uses the Claude Code you're signed in to on this computer. Each ranking starts it once, "
                            "with its tools off, in an empty folder. Leave the model empty for its default."},
    "codex": {"kind": "cli", "tool": "codex", "label": "Codex (your ChatGPT subscription)", "model": "", "key": "none",
              "note": "Uses the Codex CLI you're signed in to on this computer, read-only, in an empty folder. "
                      "Leave the model empty for its default."},
    "agy": {"kind": "cli", "tool": "agy", "label": "agy", "model": "", "key": "none",
            "note": "Uses the agy you're signed in to on this computer, in plan mode (it changes nothing), in an "
                    "empty folder. Leave the model empty for its default."},
    "ollama": {"kind": "openai", "label": "Ollama (on this computer)", "base_url": "http://localhost:11434/v1", "model": "",
               "key": "none", "note": "Start Ollama and download a model first (for example: ollama pull qwen3)."},
    "lmstudio": {"kind": "openai", "label": "LM Studio (on this computer)", "base_url": "http://localhost:1234/v1", "model": "",
                 "key": "none", "note": "Start LM Studio's local server and load a model first."},
    "openai": {"kind": "openai", "label": "OpenAI", "base_url": "https://api.openai.com/v1", "model": "", "key": "required",
               "key_url": "https://platform.openai.com/api-keys"},
    "custom": {"kind": "openai", "label": "Another OpenAI-compatible service", "base_url": "", "model": "", "key": "optional"},
}
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
TIMEOUT = 90          # seconds to wait for an answer (free models can be slow)
CLI_TIMEOUT = 180     # command-line tools start up first
MODEL_NAME = re.compile(r"^[\w.:/@-]{1,120}$")
MAX_CANDIDATES = 40
MAX_DESCRIPTION = 2500  # characters of the task's description sent along
MAX_EXCERPT = 160       # characters of a page's text per candidate
MAX_FILE_EXCERPT = 800  # characters of a downloaded file's text, in courses where the user lets the AI read files
ANSWER_TTL = 30 * 86400


class AIError(Exception):
    """The AI couldn't be used. The message says why, in plain words, and never contains a key."""

    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status  # the HTTP status, when there was one


def privacy_note(provider, base_url):
    preset = PROVIDERS.get(provider) or {}
    host = urlparse(base_url or "").netloc or "the AI service"
    if preset.get("kind") == "cli":
        where = f"is given to {preset['label'].split(' (')[0]}, which sends it to the AI service it uses"
    elif urlparse(base_url or "").hostname in LOCAL_HOSTS:
        where = "stays on this computer"
    else:
        where = f"is sent to {host}"
    return (f"Ranking a task {where}: the task's name and description, and the names of the candidate files "
            "and pages with their module names (for zip files, the names of the files inside) and a line of each page's text. Your Canvas token and grades "
            "are never sent, and the text of your files only for courses where you turned on “Let the AI read "
            "files you've downloaded”.")


# ---------- saved settings and keys ----------
def _host(base_url):
    return (urlparse(base_url or "").netloc or "").lower()


def _scope(provider, base_url):
    """What an agreement (and a key) belongs to: the service's host, or the command-line tool."""
    preset = PROVIDERS.get(provider) or {}
    return f"cli:{preset['tool']}" if preset.get("kind") == "cli" else _host(base_url)


def _read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _write_json(path, data, private=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    if private and os.name != "nt":
        os.chmod(path, 0o600)


def load_config():
    # courses / read_files / course_agreed: which courses the AI may work on, on which it may read downloaded files, and
    # what the user agreed to send (ai_files.py). Every key in the file must be here, or saving drops it.
    cfg = {"provider": "off", "base_url": "", "model": "", "agreed": [], "courses": [], "read_files": [], "course_agreed": []}
    cfg.update({k: v for k, v in _read_json(settings.AI_CONFIG_FILE).items() if k in cfg})
    if cfg["provider"] not in PROVIDERS:
        cfg["provider"] = "off"
    return cfg


def key_for(base_url):
    env = os.environ.get("CANVAS_AI_KEY")
    if env:
        return env.strip()
    return _read_json(settings.AI_KEY_FILE).get(_host(base_url)) or None


def check_base_url(base_url):
    """A cleaned base URL, or AIError. Plain http only for this computer, so keys never travel unencrypted."""
    url = (base_url or "").strip().rstrip("/")
    u = urlparse(url)
    if u.scheme not in ("http", "https") or not u.netloc:
        raise AIError("Enter the service's address, starting with https:// (for example https://openrouter.ai/api/v1).")
    if u.scheme == "http" and u.hostname not in LOCAL_HOSTS:
        raise AIError("Use an https:// address. Plain http:// is only allowed for a service on this computer.")
    return url


def save_config(provider, base_url=None, model=None, key=None, forget_key=False):
    if provider not in PROVIDERS:
        raise AIError("Choose a provider from the list.")
    cfg = load_config()
    cfg["provider"] = provider
    if provider != "off":
        preset = PROVIDERS[provider]
        cli = preset.get("kind") == "cli"
        cfg["base_url"] = "" if cli else check_base_url(base_url or preset.get("base_url"))
        cfg["model"] = (model if model is not None else preset.get("model") or "").strip()
        if not cfg["model"] and not cli:
            raise AIError("Choose a model.")
        if cfg["model"] and not MODEL_NAME.match(cfg["model"]):
            raise AIError("That doesn't look like a model name (they have no spaces, like openrouter/free).")
    _write_json(settings.AI_CONFIG_FILE, cfg)
    keys = _read_json(settings.AI_KEY_FILE)
    host = _host(cfg["base_url"])
    if key is not None and key.strip():
        if re.search(r"\s", key.strip()) or len(key.strip()) > 500:
            raise AIError("That doesn't look like a key (keys have no spaces).")
        keys[host] = key.strip()
        _write_json(settings.AI_KEY_FILE, keys, private=True)
    elif forget_key and host in keys:
        del keys[host]
        _write_json(settings.AI_KEY_FILE, keys, private=True)
    return cfg


def agree():
    cfg = load_config()
    scope = _scope(cfg["provider"], cfg["base_url"])
    if scope not in cfg["agreed"]:
        cfg["agreed"].append(scope)
        _write_json(settings.AI_CONFIG_FILE, cfg)


def tool_path(tool):
    return shutil.which(tool)


def public_settings():
    """What the page may see: no keys, only whether one is saved."""
    cfg = load_config()
    preset = PROVIDERS[cfg["provider"]]
    needs = preset.get("key", "none")
    cli = preset.get("kind") == "cli"
    has_key = bool(key_for(cfg["base_url"])) if cfg["provider"] != "off" and not cli else False
    if cfg["provider"] == "off":
        ready = False
    elif cli:
        ready = bool(tool_path(preset["tool"]))
    else:
        ready = bool(cfg["model"]) and (has_key or needs != "required")
    providers = {}
    for pid, p in PROVIDERS.items():
        providers[pid] = dict(p)
        if p.get("kind") == "cli":
            providers[pid]["installed"] = bool(tool_path(p["tool"]))
    return {"provider": cfg["provider"], "base_url": cfg["base_url"], "model": cfg["model"], "has_key": has_key,
            "key_from_env": bool(os.environ.get("CANVAS_AI_KEY")), "ready": ready,
            "agreed": _scope(cfg["provider"], cfg["base_url"]) in cfg["agreed"],
            "note": privacy_note(cfg["provider"], cfg["base_url"]), "providers": providers}


# ---------- talking to the service ----------
class _HTTPClient:
    """What the two web backends share: requests, timeouts and plain error messages."""
    auth_hint = "Check it in Settings."

    def __init__(self, base_url, model, key=None, timeout=TIMEOUT):
        self.base_url, self.model, self.key, self.timeout = check_base_url(base_url), model, key, timeout
        self.host = urlparse(self.base_url).hostname

    def _scrub(self, text):
        text = str(text or "")
        return text.replace(self.key, "[key]") if self.key else text

    def _open(self, req):
        handlers = [urllib.request.ProxyHandler({})] if self.host in LOCAL_HOSTS else []
        return urllib.request.build_opener(*handlers).open(req, timeout=self.timeout)

    def headers(self):
        return {}

    def request(self, path, body=None, extra=None):
        headers = {"Accept": "application/json", "User-Agent": "canvas-study-app", **self.headers(), **(extra or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers,
                                     method="POST" if data is not None else "GET")
        name = urlparse(self.base_url).netloc
        try:
            with self._open(req) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise AIError(self._http_error(e, name), e.code) from None
        except (socket.timeout, TimeoutError):
            raise AIError(f"{name} didn't answer within {self.timeout} seconds. Try again, or pick a faster model.") from None
        except urllib.error.URLError as e:
            if isinstance(e.reason, (socket.timeout, TimeoutError)):
                raise AIError(f"{name} didn't answer within {self.timeout} seconds. Try again, or pick a faster model.") from None
            local = " Is it running?" if self.host in LOCAL_HOSTS else " Check the address and your internet connection."
            raise AIError(f"Couldn't reach {name}.{local}") from None
        except (http.client.HTTPException, OSError):
            raise AIError(f"{name} closed the connection before it had answered. Try again.") from None
        except (ValueError, UnicodeDecodeError):
            raise AIError(f"{name} answered with something that isn't JSON. Check the address (it usually ends in /v1).") from None

    def _http_error(self, e, name):
        detail = ""
        try:
            body = json.loads(e.read().decode("utf-8", "replace"))
            err = body.get("error") if isinstance(body, dict) else None
            detail = (err.get("message") if isinstance(err, dict) else err) or ""
        except Exception:  # noqa: BLE001 - any body at all
            pass
        detail = self._scrub(detail)[:300]
        if "credit balance" in detail.lower():
            return f"{name} says your account has no credit left. Add some in its billing settings, or pick another provider."
        if e.code in (500, 502, 503, 529):
            return f"{name} is busy or having trouble right now ({e.code}). Try again in a minute."
        text = {401: f"{name} didn't accept the key. Check it in Settings.",
                402: f"{name} says your account has no credit left for this model. Pick a free model.",
                403: f"{name} refused the request.",
                404: f"{name} doesn't know this model or address. Check the model name and the address.",
                429: f"{name} says you've made too many requests. Free models allow only so many per minute and "
                     "per day: wait a bit, or pick another model."}.get(e.code, f"{name} answered with an error ({e.code}).")
        return f"{text} ({detail})" if detail and e.code not in (401,) else text



class Client(_HTTPClient):
    """OpenAI-compatible services (OpenRouter, OpenAI, Ollama, LM Studio …)."""

    def headers(self):
        h = {"X-Title": "Canvas study app"}  # OpenRouter shows this name in your activity list
        if self.key:
            h["Authorization"] = f"Bearer {self.key}"
        return h

    def chat(self, system, user, max_tokens=1500):
        """(answer text, the model that answered)."""
        body = {"model": self.model, "temperature": 0, "max_tokens": max_tokens,
                "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
        while True:
            try:
                out = self.request("/chat/completions", body)
                break
            except AIError as e:  # some models refuse one of these settings and name it: ask again without it
                said = str(e).lower() if e.status == 400 else ""
                if "max_tokens" in body and "max_completion_tokens" in said:
                    del body["max_tokens"]
                    body["max_completion_tokens"] = max(max_tokens, 8000)  # these models think first, within the same limit
                elif "temperature" in body and "temperature" in said:
                    del body["temperature"]
                else:
                    raise
        try:
            choice = out["choices"][0]
            text = choice["message"].get("content") or ""
        except (KeyError, IndexError, TypeError, AttributeError):
            raise AIError("The AI's answer was empty. Try again, or pick another model.") from None
        if isinstance(text, list):  # some services send parts
            text = "".join(p.get("text", "") for p in text if isinstance(p, dict))
        text = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
        if not text:
            reason = choice.get("finish_reason")
            hint = " (it ran out of room while thinking)" if reason == "length" else ""
            raise AIError(f"The AI's answer was empty{hint}. Try again, or pick another model.")
        return text, out.get("model") or self.model

    def models(self):
        """[{"id", "free"}] from the service's model list, free ones first."""
        out = self.request("/models")
        rows = out.get("data") if isinstance(out, dict) else out
        found = []
        for m in rows or []:
            if not isinstance(m, dict) or not m.get("id"):
                continue
            outputs = (m.get("architecture") or {}).get("output_modalities")
            if outputs and set(outputs) != {"text"}:
                continue  # models that make music or pictures
            price = m.get("pricing") or {}
            zero = bool(price) and all(str(price.get(k)) in ("0", "0.0") for k in ("prompt", "completion"))
            found.append({"id": m["id"], "free": m["id"].endswith(":free") or m["id"] == "openrouter/free" or zero})
        return sorted(found, key=lambda m: (not m["free"], m["id"] != "openrouter/free", m["id"]))


class AnthropicClient(_HTTPClient):
    """Anthropic's Messages API (POST /v1/messages), as its current docs describe it."""
    VERSION = "2026-10-21"
    # models that take server-side refusal fallbacks; "default" lets Anthropic pick the fallback model
    FALLBACK_MODELS = {"claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"}
    FALLBACK_BETA = "server-side-fallback-2026-07-01"

    def headers(self):
        return {"x-api-key": self.key or "", "anthropic-version": self.VERSION}

    def chat(self, system, user, max_tokens=4000):
        body = {"model": self.model, "max_tokens": max_tokens, "system": system,
                "messages": [{"role": "user", "content": user}],
                "output_config": {"effort": "low"}}  # a short ranking job: little thinking needed
        extra = {}
        if self.model in self.FALLBACK_MODELS:
            body["fallbacks"] = "default"
            extra["anthropic-beta"] = self.FALLBACK_BETA
        try:
            out = self.request("/v1/messages", body, extra)
        except AIError as e:
            if e.status != 400 or "effort" not in str(e).lower():
                raise
            body.pop("output_config")  # an older model that has no effort setting
            out = self.request("/v1/messages", body, extra)
        if out.get("stop_reason") == "refusal":
            raise AIError("Claude declined to answer this one. Try again, or pick another model.")
        text = "".join(b.get("text", "") for b in out.get("content") or [] if isinstance(b, dict) and b.get("type") == "text")
        if not text.strip():
            hint = " (it ran out of room)" if out.get("stop_reason") == "max_tokens" else ""
            raise AIError(f"Claude's answer was empty{hint}. Try again.")
        return text.strip(), out.get("model") or self.model

    def models(self):
        out = self.request("/v1/models?limit=100")
        return [{"id": m["id"], "free": False} for m in out.get("data") or [] if isinstance(m, dict) and m.get("id")]


def _cli_args(tool, model, prompt):
    """(argument list, text for stdin) to run a command-line tool once. Never through a shell."""
    exe = tool_path(tool)
    if not exe:
        raise AIError(f"Couldn't find “{tool}” on this computer. Install it and sign in, or pick another provider.")
    batch = exe.lower().endswith((".bat", ".cmd"))
    if model and not MODEL_NAME.match(model):
        raise AIError("That doesn't look like a model name.")
    if tool == "claude":
        args = [exe, "-p", "--output-format", "json", "--tools", "", "--no-session-persistence"]
        return args + (["--model", model] if model else []), prompt
    if tool == "codex":
        args = [exe, "exec", "--skip-git-repo-check", "--sandbox", "read-only", "--color", "never"]
        return args + (["--model", model] if model else []) + ["-"], prompt
    if tool == "agy":
        if batch:  # the prompt has to go on its command line, which a batch file would parse
            raise AIError("agy has to be the agy program itself, not a batch file. Reinstall it, or pick another provider.")
        args = [exe, "--output-format", "json", "--mode", "plan", "--print-timeout", f"{CLI_TIMEOUT - 10}s"]
        return args + (["--model", model] if model else []) + [f"-p={prompt}"], None
    raise AIError("Unknown tool.")


def _cli_answer(tool, stdout):
    """(answer text, model name) from a tool's output."""
    if tool == "codex":
        return stdout.strip(), "Codex"
    try:
        out = json.loads(stdout.strip().splitlines()[-1] if stdout.strip() else "")
    except (ValueError, IndexError):
        raise AIError(f"{tool} answered with something the app can't read. Is it up to date?") from None
    if tool == "claude":
        if out.get("is_error") or out.get("subtype") not in (None, "success"):
            raise AIError(f"Claude Code stopped with an error: {str(out.get('result') or out.get('subtype'))[:200]}")
        models = list(out.get("modelUsage") or {})
        return str(out.get("result") or ""), (models[0] if models else "Claude Code")
    if str(out.get("status", "SUCCESS")).upper() != "SUCCESS":
        raise AIError(f"agy stopped with an error: {str(out.get('error') or out.get('status'))[:200]}")
    return str(out.get("response") or ""), "agy"


class CLIClient:
    """A command-line AI tool the user is signed in to (their subscription), run once per question."""

    def __init__(self, tool, model="", timeout=CLI_TIMEOUT):
        self.tool, self.model, self.timeout = tool, model, timeout

    def chat(self, system, user, max_tokens=None):
        prompt = f"{system}\n\n{user}"
        args, stdin = _cli_args(self.tool, self.model, prompt)
        env = {k: v for k, v in os.environ.items() if k not in ("CANVAS_TOKEN", "CANVAS_AI_KEY")}
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        with tempfile.TemporaryDirectory(prefix="canvas-ai-") as empty:
            try:
                done = subprocess.run(args, input=stdin, capture_output=True, text=True, encoding="utf-8",
                                      errors="replace", cwd=empty, env=env, timeout=self.timeout,
                                      creationflags=flags, stdin=None if stdin is not None else subprocess.DEVNULL)
            except subprocess.TimeoutExpired:
                raise AIError(f"{self.tool} didn't answer within {self.timeout} seconds. Try again.") from None
            except OSError as e:
                raise AIError(f"Couldn't start {self.tool}: {e.strerror or e}") from None
        if done.returncode != 0 and not done.stdout.strip():
            last = (done.stderr.strip().splitlines() or ["no message"])[-1][:200]
            raise AIError(f"{self.tool} stopped with an error: {last}. Is it installed and are you signed in?")
        text, model = _cli_answer(self.tool, done.stdout)
        text = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
        if not text:
            raise AIError(f"{self.tool}'s answer was empty. Try again.")
        return text, (f"{model} ({self.model})" if self.model and self.model not in model else model)

    def models(self):
        raise AIError("Command-line tools don't list their models here. Leave the model empty for the tool's default.")


def make_client(provider, base_url, model, key=None, timeout=None):
    preset = PROVIDERS.get(provider) or {}
    kind = preset.get("kind")
    if kind == "cli":
        return CLIClient(preset["tool"], model, timeout or CLI_TIMEOUT)
    if kind == "anthropic":
        return AnthropicClient(base_url, model, key, timeout or TIMEOUT)
    if kind == "openai":
        return Client(base_url, model, key, timeout or TIMEOUT)
    raise AIError("AI ranking is off. Turn it on in Settings.")


def client():
    cfg = load_config()
    if cfg["provider"] == "off":
        raise AIError("AI ranking is off. Turn it on in Settings.")
    preset = PROVIDERS[cfg["provider"]]
    key = key_for(cfg["base_url"]) if preset.get("kind") != "cli" else None
    if preset.get("key") == "required" and not key:
        raise AIError("Paste your key in Settings first.")
    return make_client(cfg["provider"], cfg["base_url"], cfg["model"], key)


def test():
    """A tiny question to check the settings. Returns (model that answered, seconds)."""
    start = time.time()
    text, model = client().chat("Answer with JSON only.", 'Reply with {"ok": true}.')
    if "ok" not in text.lower():
        raise AIError("The AI answered, but not as asked. Ranking may still work; try it on a task.")
    return model, round(time.time() - start, 1)


# ---------- answers ----------
def answer_key(what, cfg, system, prompt):
    """What a saved answer is found by: the same question to the same provider and model. (The command-line tools
    have no address, and often no model, so the provider has to be part of it.)"""
    return hashlib.sha256(json.dumps([what, cfg["provider"], cfg["base_url"], cfg["model"], system, prompt])
                          .encode("utf-8")).hexdigest()


def read_rows(text, names, row_key):
    """(rows, whole) from an AI's JSON answer. rows: the dicts in the list, which may be under one of `names`, stand on
    its own, or be cut off half-way (the complete rows are used then, and whole is False: don't save the answer).
    An empty list is an answer too. AIError when there's no such list. row_key: a key every row has."""
    text = text or ""
    decoder, rows, at = json.JSONDecoder(), [], 0
    while True:
        starts = [i for i in (text.find("{", at), text.find("[", at)) if i != -1]
        if not starts:
            break
        at = min(starts)
        try:
            data, end = decoder.raw_decode(text, at)
        except (ValueError, RecursionError):
            at += 1  # not JSON, or cut off: look further in
            continue
        at = end
        if isinstance(data, dict):
            found = next((data[n] for n in names if isinstance(data.get(n), list)), None)
            if found is not None:
                return [r for r in found if isinstance(r, dict)], True
            if row_key in data:
                rows.append(data)
        elif not data or any(isinstance(r, dict) and row_key in r for r in data):
            return [r for r in data if isinstance(r, dict)], True
    if rows:
        return rows, False
    raise AIError("The AI's answer couldn't be read. Try again, or pick another model.")


# ---------- ranking ----------
SYSTEM = (
    "You help a university student find the course material they need for one task (an assignment, lab, "
    "quiz or project). You get the task and a numbered list of candidate files and pages from the course. "
    "Judge how useful each candidate is for doing this task: 10 = essential (instructions, the lab PM, "
    "the lecture it builds on), 5 = useful background, 0 = unrelated. Answer with JSON only, no other text: "
    '{"ranking": [{"id": "c1", "score": 8, "reason": "one short sentence"}]}. Use only ids from the list. '
    "Include every candidate that scores 3 or more. Write each reason in English, under 20 words."
)


def candidate_id(c):
    return f"file:{c['id']}" if c["type"] == "file" else f"page:{c['url']}"


def build_prompt(task, description, candidates):
    """(prompt text, {short id: candidate})."""
    lines, ids = [], {}
    for n, c in enumerate(candidates[:MAX_CANDIDATES], 1):
        cid = f"c{n}"
        ids[cid] = c
        bits = [cid, "file" if c["type"] == "file" else "page", c["name"]]
        if c.get("modules"):
            bits.append("module: " + "; ".join(c["modules"][:2]))
        if c.get("folder"):
            bits.append("folder: " + c["folder"])
        if c.get("contains"):
            bits.append("contains: " + c["contains"])
        if c.get("reasons"):
            bits.append("found because: " + "; ".join(c["reasons"][:2]))
        if c.get("ai_link"):
            bits.append("an earlier search of the course linked it to this task: " + c["ai_link"])
        if c.get("excerpt"):
            bits.append("text: " + c["excerpt"])
        lines.append(" | ".join(b.replace("\n", " ") for b in bits))
    desc = " ".join((description or "").split())
    if len(desc) > MAX_DESCRIPTION:
        desc = desc[:MAX_DESCRIPTION] + " …"
    prompt = (f"Task: {task['name']}\n"
              f"Kind: {task.get('kind') or 'assignment'}\n"
              f"Description: {desc or '(none)'}\n\n"
              f"Candidates:\n" + "\n".join(lines))
    return prompt, ids


def parse_ranking(text, ids):
    """([(short id, score 0-10, reason)], whole) from the AI's answer; ids not in the list are ignored. An empty list
    means the AI found nothing useful. whole: see read_rows."""
    data, whole = read_rows(text, ("ranking", "results", "candidates"), "id")
    out, seen = [], set()
    for row in data:
        cid = str(row.get("id") or "").strip()
        if cid not in ids or cid in seen:
            continue
        try:
            score = max(0.0, min(10.0, float(row.get("score"))))
        except (TypeError, ValueError):
            continue
        seen.add(cid)
        reason = " ".join(str(row.get("reason") or "").split())[:200]
        out.append((cid, score, reason))
    if not out and data:
        raise AIError("The AI's answer didn't rate any of the candidates. Try again, or pick another model.")
    return out, whole


AI_MAIN, AI_MAYBE = 6, 3


def merge(candidates, ids, ranking, rule_main):
    """The material lists after ranking: {"main", "maybe"}. The AI decides the order; a candidate the rules
    were sure about, or that the AI linked to the task before, never disappears (at worst it moves to "maybe")."""
    rated = {cid: (score, reason) for cid, score, reason in ranking}
    main, maybe = [], []
    for cid, c in ids.items():
        score, reason = rated.get(cid, (None, ""))
        row = dict(c, ai_score=score, ai_reason=reason)
        row.pop("excerpt", None)
        row.pop("modules", None)
        row.pop("folder", None)
        row.pop("contains", None)
        if score is not None and score >= AI_MAIN:
            main.append(row)
        elif (score is not None and score >= AI_MAYBE) or c["score"] >= rule_main or c.get("ai_link"):
            maybe.append(row)
    order = lambda r: (-(r["ai_score"] if r["ai_score"] is not None else -1), -r["score"])  # noqa: E731
    return {"main": sorted(main, key=order)[:15], "maybe": sorted(maybe, key=order)[:10]}


class Ranker:
    """Ranks a task's candidates, caching answers by task, model and candidate list."""

    def __init__(self, cache):
        self.cache = cache
        self._busy = threading.Lock()

    def rank(self, task, description_html, candidates, rule_main, fresh=False):
        cfg = load_config()
        description = content.text(description_html or "")
        prompt, ids = build_prompt(task, description, candidates)
        if not ids:
            return {"main": [], "maybe": []}, {"model": cfg["model"], "cached": False, "seconds": 0}
        key = answer_key("rank", cfg, SYSTEM, prompt)
        saved = None if fresh else self.cache.ai_answer(key, ANSWER_TTL)
        if saved:
            ranking, model, seconds, cached = saved["ranking"], saved["model"], 0, True
        else:
            if not self._busy.acquire(timeout=1):
                raise AIError("Another ranking is still running. Wait for it to finish.")
            try:
                start = time.time()
                text, model = client().chat(SYSTEM, prompt, 4000)
                ranking, whole = parse_ranking(text, ids)
                seconds, cached = round(time.time() - start, 1), False
                if whole:
                    self.cache.save_ai_answer(key, {"ranking": ranking, "model": model})
            finally:
                self._busy.release()
        ranking = [(cid, score, reason) for cid, score, reason in ranking if cid in ids]
        return merge(candidates, ids, ranking, rule_main), {"model": model, "cached": cached, "seconds": seconds}
