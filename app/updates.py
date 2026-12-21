"""Upstream changes to stored models: compares what was downloaded with what the source has now.

The answers are kept in memory only. Each one can be worked out again from the download notes
on disk and one lookup at the source, so nothing is lost with a restart.
"""

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import storage

MAX_AGE = 24 * 3600  # an answer older than this is asked for again
SWEEP_EVERY = 3600  # how often the stored models are looked through for such answers
COMMITS_LISTED = 20


def compare(paths: list[str], records: dict[str, dict], upstream: dict[str, dict]) -> list[dict]:
    """The stored files that are not simply up to date, each with the state it is in."""
    found = []
    for path in paths:
        record, now = records.get(path), upstream.get(path)
        if record is None:
            state = "unknown"  # no note of what was downloaded, so there is nothing to compare
        elif now is None:
            state = "gone"
        elif now["etag"] != record["etag"]:
            state = "changed"
        else:
            continue
        found.append({"path": path, "state": state, "size": now["size"] if state == "changed" else None, "date": None, "title": None})
    return found


def _signature(model: dict) -> tuple:
    return len(model["files"]), model["size"], model["modified"]


class Checker:
    """One remembered answer per stored model, renewed in the background while the app is in use."""

    def __init__(self, source):
        self._source = source  # gives listing() and history(), as app.sources.huggingface does
        self._lock = threading.Lock()
        self._answers: dict[str, tuple[tuple, dict]] = {}
        self._pending: set[str] = set()
        self._sweeps = 0
        self._swept = None
        self._pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="updates")

    def check(self, model: dict) -> dict:
        """Ask the source now and remember the answer. Raises what the lookup raises."""
        root = Path(model["path"])
        paths = [f["path"] for f in model["files"]]
        records = {path: record for path in paths if (record := storage.download_record(root, path))}
        # Without a single note the files were all put there by hand, and the source is not asked.
        files = compare(paths, records, self._source.listing(model["id"]) if records else {})
        commits = []
        if any(f["state"] != "unknown" for f in files):
            changed = [f["path"] for f in files if f["state"] == "changed"]
            last, commits = self._source.history(model["id"], changed, {r["commit"] for r in records.values()})
            for f in files:
                f.update(last.get(f["path"], {}))
        answer = {
            "checked": time.time(),
            "error": False,
            "files": files,
            "commits": commits[:COMMITS_LISTED],
            "more_commits": max(0, len(commits) - COMMITS_LISTED),
        }
        self._remember(model, answer)
        return answer

    def answer(self, model: dict, refresh: bool = False) -> dict:
        """The remembered answer while it still describes these files, otherwise a new one."""
        known = self._known(model)
        if known and not known["error"] and not refresh:
            return known
        return self.check(model)

    def peek(self, model: dict) -> dict | None:
        """The remembered answer in short, for a list. A model without one is queued, never waited for."""
        known = self._known(model)
        if known is None:
            self._queue(model)
            return None
        counts = {state: sum(f["state"] == state for f in known["files"]) for state in ("changed", "gone", "unknown")}
        return {"checked": known["checked"], "error": known["error"], **counts}

    def tick(self) -> None:
        """Called whenever the app is in use: now and then, renew the answers that have grown old."""
        with self._lock:
            now = time.monotonic()
            if self._swept is not None and now - self._swept < SWEEP_EVERY:
                return
        self.check_all(force=False)

    def check_all(self, force: bool = True) -> None:
        with self._lock:
            self._swept = time.monotonic()
            self._sweeps += 1
        self._pool.submit(self._sweep, force)

    def forget(self, source: str, repo_id: str) -> None:
        with self._lock:
            self._answers.pop(f"{source}/{repo_id}", None)

    def status(self) -> dict:
        with self._lock:
            changed = sum(any(f["state"] == "changed" for f in answer["files"]) for _, answer in self._answers.values())
            return {"checking": bool(self._sweeps or self._pending), "changed": changed}

    def shutdown(self) -> None:
        self._pool.shutdown(wait=False, cancel_futures=True)

    def _key(self, model: dict) -> str:
        return f"{model['source']}/{model['id']}"

    def _known(self, model: dict) -> dict | None:
        with self._lock:
            signature, answer = self._answers.get(self._key(model), (None, None))
        # Files that were added, removed or replaced since make the answer one about another folder.
        return answer if signature == _signature(model) else None

    def _remember(self, model: dict, answer: dict) -> None:
        with self._lock:
            self._answers[self._key(model)] = (_signature(model), answer)

    def _queue(self, model: dict) -> None:
        with self._lock:
            if self._key(model) in self._pending:
                return
            self._pending.add(self._key(model))
        self._pool.submit(self._run, model)

    def _run(self, model: dict) -> None:
        try:
            self.check(model)
        except Exception:
            # Remembered too, so a source that is down is not asked again on every look at the list.
            self._remember(model, {"checked": time.time(), "error": True, "files": [], "commits": [], "more_commits": 0})
        finally:
            with self._lock:
                self._pending.discard(self._key(model))

    def _sweep(self, force: bool) -> None:
        try:
            models = storage.list_models()
            for model in models:
                known = self._known(model)
                if force or known is None or time.time() - known["checked"] > MAX_AGE:
                    self._queue(model)
            with self._lock:
                stored = {self._key(model) for model in models}
                self._answers = {key: value for key, value in self._answers.items() if key in stored}
        except OSError:
            pass  # the storage is away; the next sweep tries again
        finally:
            with self._lock:
                self._sweeps -= 1
