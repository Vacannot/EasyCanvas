"""Optional AI ranking of a task's material (PLAN.md tier 4).

The rules in relevance.py always decide what the candidates are. The AI only reorders them and adds a
short reason, when the user presses "Rank with AI" on a task. Nothing runs in the background.

Providers: any service that speaks the OpenAI chat-completions API: OpenRouter (default, with its free
models), OpenAI, and Ollama or LM Studio on this computer. Standard library only (urllib).

Keys are saved in their own file next to the Canvas token, one per service host, and a key is only ever
sent to the host it was saved for. Keys are never logged, never put in error messages and never sent to
the page.
"""
import hashlib
import json
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

import content
import settings

PROVIDERS = {
    "off": {"label": "Off"},
    "openrouter": {"label": "OpenRouter", "base_url": "https://openrouter.ai/api/v1", "model": "openrouter/free",
                   "key": "required", "key_url": "https://openrouter.ai/settings/keys",
                   "note": "“openrouter/free” lets OpenRouter pick one of its free models each time. Free models "
                           "allow a limited number of requests per day."},
    "ollama": {"label": "Ollama (on this computer)", "base_url": "http://localhost:11434/v1", "model": "",
               "key": "none", "note": "Start Ollama and download a model first (for example: ollama pull qwen3)."},
    "lmstudio": {"label": "LM Studio (on this computer)", "base_url": "http://localhost:1234/v1", "model": "",
                 "key": "none", "note": "Start LM Studio's local server and load a model first."},
    "openai": {"label": "OpenAI", "base_url": "https://api.openai.com/v1", "model": "", "key": "required",
               "key_url": "https://platform.openai.com/api-keys"},
    "custom": {"label": "Another OpenAI-compatible service", "base_url": "", "model": "", "key": "optional"},
}
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
TIMEOUT = 90          # seconds to wait for an answer (free models can be slow)
MAX_CANDIDATES = 40
MAX_DESCRIPTION = 2500  # characters of the task's description sent along
MAX_EXCERPT = 160       # characters of a page's text per candidate
ANSWER_TTL = 30 * 86400


class AIError(Exception):
    """The AI couldn't be used. The message says why, in plain words, and never contains a key."""


def privacy_note(base_url):
    host = urlparse(base_url or "").netloc or "the AI service"
    where = "stays on this computer" if urlparse(base_url or "").hostname in LOCAL_HOSTS else f"is sent to {host}"
    return (f"Ranking a task {where}: the task's name and description, and the names of the candidate files "
            "and pages with their module names and a line of each page's text. Your Canvas token, your "
            "grades and your files themselves are never sent.")


# ---------- saved settings and keys ----------
def _host(base_url):
    return (urlparse(base_url or "").netloc or "").lower()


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
    cfg = {"provider": "off", "base_url": "", "model": "", "agreed": []}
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
        cfg["base_url"] = check_base_url(base_url or preset.get("base_url"))
        cfg["model"] = (model if model is not None else preset.get("model") or "").strip()
        if not cfg["model"]:
            raise AIError("Choose a model.")
        if len(cfg["model"]) > 200 or re.search(r"\s", cfg["model"]):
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


def agree(base_url):
    cfg = load_config()
    host = _host(base_url)
    if host not in cfg["agreed"]:
        cfg["agreed"].append(host)
        _write_json(settings.AI_CONFIG_FILE, cfg)


def public_settings():
    """What the page may see: no keys, only whether one is saved."""
    cfg = load_config()
    needs = PROVIDERS[cfg["provider"]].get("key", "none")
    has_key = bool(key_for(cfg["base_url"])) if cfg["provider"] != "off" else False
    ready = cfg["provider"] != "off" and bool(cfg["model"]) and (has_key or needs != "required")
    return {"provider": cfg["provider"], "base_url": cfg["base_url"], "model": cfg["model"], "has_key": has_key,
            "key_from_env": bool(os.environ.get("CANVAS_AI_KEY")), "ready": ready,
            "agreed": _host(cfg["base_url"]) in cfg["agreed"], "note": privacy_note(cfg["base_url"]),
            "providers": PROVIDERS}


# ---------- talking to the service ----------
class Client:
    def __init__(self, base_url, model, key=None, timeout=TIMEOUT):
        self.base_url, self.model, self.key, self.timeout = check_base_url(base_url), model, key, timeout
        self.host = urlparse(self.base_url).hostname

    def _scrub(self, text):
        text = str(text or "")
        return text.replace(self.key, "[key]") if self.key else text

    def _open(self, req):
        handlers = [urllib.request.ProxyHandler({})] if self.host in LOCAL_HOSTS else []
        return urllib.request.build_opener(*handlers).open(req, timeout=self.timeout)

    def request(self, path, body=None):
        headers = {"Accept": "application/json", "User-Agent": "canvas-study-app",
                   "X-Title": "Canvas study app"}  # OpenRouter shows this name in your activity list
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if self.key:
            headers["Authorization"] = f"Bearer {self.key}"
        req = urllib.request.Request(self.base_url + path, data=data, headers=headers,
                                     method="POST" if data is not None else "GET")
        name = urlparse(self.base_url).netloc
        try:
            with self._open(req) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise AIError(self._http_error(e, name)) from None
        except (socket.timeout, TimeoutError):
            raise AIError(f"{name} didn't answer within {self.timeout} seconds. Try again, or pick a faster model.") from None
        except urllib.error.URLError as e:
            if isinstance(e.reason, (socket.timeout, TimeoutError)):
                raise AIError(f"{name} didn't answer within {self.timeout} seconds. Try again, or pick a faster model.") from None
            local = " Is it running?" if self.host in LOCAL_HOSTS else " Check the address and your internet connection."
            raise AIError(f"Couldn't reach {name}.{local}") from None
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
        text = {401: f"{name} didn't accept the key. Check it in Settings.",
                402: f"{name} says your account has no credit left for this model. Pick a free model.",
                403: f"{name} refused the request.",
                404: f"{name} doesn't know this model or address. Check the model name and the address.",
                429: f"{name} says you've made too many requests. Free models allow only so many per minute and "
                     "per day: wait a bit, or pick another model."}.get(e.code, f"{name} answered with an error ({e.code}).")
        return f"{text} ({detail})" if detail and e.code not in (401,) else text

    def chat(self, system, user, max_tokens=1500):
        """(answer text, the model that answered)."""
        out = self.request("/chat/completions", {
            "model": self.model, "temperature": 0, "max_tokens": max_tokens,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]})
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


def client():
    cfg = load_config()
    if cfg["provider"] == "off":
        raise AIError("AI ranking is off. Turn it on in Settings.")
    key = key_for(cfg["base_url"])
    if PROVIDERS[cfg["provider"]].get("key") == "required" and not key:
        raise AIError("Paste your key in Settings first.")
    return Client(cfg["base_url"], cfg["model"], key)


def test():
    """A tiny question to check the settings. Returns (model that answered, seconds)."""
    start = time.time()
    text, model = client().chat("Answer with JSON only.", 'Reply with {"ok": true}.', max_tokens=400)
    if "ok" not in text.lower():
        raise AIError("The AI answered, but not as asked. Ranking may still work; try it on a task.")
    return model, round(time.time() - start, 1)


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
        if c.get("reasons"):
            bits.append("found because: " + "; ".join(c["reasons"][:2]))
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
    """[(short id, score 0-10, reason)] from the AI's answer; ids not in the list are ignored."""
    text = re.sub(r"^```(?:json)?|```$", "", text.strip(), flags=re.M).strip()
    data = None
    for start, end in (("{", "}"), ("[", "]")):
        i, j = text.find(start), text.rfind(end)
        if i != -1 and j > i:
            try:
                data = json.loads(text[i:j + 1])
                break
            except ValueError:
                continue
    if isinstance(data, dict):
        data = data.get("ranking") or data.get("results") or data.get("candidates")
    if not isinstance(data, list):
        raise AIError("The AI's answer couldn't be read. Try again, or pick another model.")
    out, seen = [], set()
    for row in data:
        if not isinstance(row, dict):
            continue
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
    if not out and ids:
        raise AIError("The AI's answer didn't rate any of the candidates. Try again, or pick another model.")
    return out


AI_MAIN, AI_MAYBE = 6, 3


def merge(candidates, ids, ranking, rule_main):
    """The material lists after ranking: {"main", "maybe"}. The AI decides the order; a candidate the rules
    were sure about never disappears (at worst it moves to "maybe")."""
    rated = {cid: (score, reason) for cid, score, reason in ranking}
    main, maybe = [], []
    for cid, c in ids.items():
        score, reason = rated.get(cid, (None, ""))
        row = dict(c, ai_score=score, ai_reason=reason)
        row.pop("excerpt", None)
        row.pop("modules", None)
        if score is not None and score >= AI_MAIN:
            main.append(row)
        elif (score is not None and score >= AI_MAYBE) or c["score"] >= rule_main:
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
        key = hashlib.sha256(json.dumps([cfg["base_url"], cfg["model"], SYSTEM, prompt]).encode("utf-8")).hexdigest()
        saved = None if fresh else self.cache.ai_answer(key, ANSWER_TTL)
        if saved:
            ranking, model, seconds, cached = saved["ranking"], saved["model"], 0, True
        else:
            if not self._busy.acquire(timeout=1):
                raise AIError("Another ranking is still running. Wait for it to finish.")
            try:
                start = time.time()
                text, model = client().chat(SYSTEM, prompt)
                ranking = parse_ranking(text, ids)
                seconds, cached = round(time.time() - start, 1), False
                self.cache.save_ai_answer(key, {"ranking": ranking, "model": model})
            finally:
                self._busy.release()
        ranking = [(cid, score, reason) for cid, score, reason in ranking if cid in ids]
        return merge(candidates, ids, ranking, rule_main), {"model": model, "cached": cached, "seconds": seconds}
