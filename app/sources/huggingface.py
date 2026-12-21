"""Hugging Face Hub lookups. Every HF_* setting is read by huggingface_hub itself."""

import os
import re
import tempfile
from pathlib import Path

from huggingface_hub import HfApi, hf_hub_download
from huggingface_hub.utils import filter_repo_objects

REPO_ID_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$"
TEXT_LIMIT = 1_000_000
TITLE_LIMIT = 200


def redact(text: str) -> str:
    """Keep the access token out of anything shown in the web UI."""
    token = os.environ.get("HF_TOKEN")
    return text.replace(token, "[token]") if token else text


def _summary(info) -> dict:
    return {
        "id": info.id,
        "downloads": info.downloads,
        "likes": info.likes,
        "pipeline": info.pipeline_tag,
        "gated": bool(info.gated),
        "gguf": "gguf" in (info.tags or []),
        "modified": info.last_modified.isoformat() if info.last_modified else None,
    }


def _facts(info) -> dict:
    """What the Hub states about a model as data. Anything can be missing."""
    card = info.card_data.to_dict() if info.card_data else {}
    base = card.get("base_model") or []
    gguf = info.gguf if isinstance(info.gguf, dict) else {}
    return {
        "license": card.get("license") if isinstance(card.get("license"), str) else None,
        "base_models": [b for b in ([base] if isinstance(base, str) else base) if isinstance(b, str) and re.match(REPO_ID_PATTERN, b)],
        "library": info.library_name,
        "parameters": gguf.get("total") or (info.safetensors.total if info.safetensors else None),
        "architecture": gguf.get("architecture"),
        "context_length": gguf.get("context_length"),
    }


def text_file(repo_id: str, path: str) -> str:
    """Fetch one small text file, such as the README, to show in the browser."""
    found = HfApi().get_paths_info(repo_id, [path])
    if not found or getattr(found[0], "size", None) is None:
        raise FileNotFoundError(path)
    if found[0].size > TEXT_LIMIT:
        raise ValueError("The file is too large to show here.")
    # Fetched into a folder that is removed again; the library's own cache would keep every file.
    with tempfile.TemporaryDirectory() as scratch:
        return Path(hf_hub_download(repo_id, path, local_dir=scratch)).read_text(encoding="utf-8", errors="replace")


def search(query: str, sort: str, limit: int) -> list[dict]:
    return [_summary(m) for m in HfApi().list_models(search=query or None, sort=sort, limit=limit, full=True)]


def _patterns(include: list[str], paths: set[str]) -> list[str]:
    """Text without wildcards names one file if it is a file's full path, else every file containing it."""
    return [p if any(c in p for c in "*?[") or p in paths else f"*{p}*" for p in include]


def files(repo_id: str, include: list[str]):
    """Return the repo info, the patterns as the library will apply them, and the files they select."""
    info = HfApi().model_info(repo_id, files_metadata=True)
    siblings = info.siblings or []
    patterns = _patterns(include, {s.rfilename for s in siblings})
    matched = filter_repo_objects(siblings, allow_patterns=patterns or None, key=lambda s: s.rfilename)
    return info, patterns, [
        {
            "path": s.rfilename,
            "size": s.size or 0,
            # Large files carry a SHA-256; for the rest the Hub only has the git blob hash.
            "sha256": s.lfs["sha256"] if s.lfs else None,
            "git_sha1": None if s.lfs else s.blob_id,
        }
        for s in matched
    ]


def listing(repo_id: str) -> dict[str, dict]:
    """Every file the model has now, with the checksum huggingface_hub notes when it downloads one."""
    info = HfApi().model_info(repo_id, files_metadata=True)
    return {s.rfilename: {"size": s.size or 0, "etag": s.lfs["sha256"] if s.lfs else s.blob_id} for s in info.siblings or []}


def history(repo_id: str, paths: list[str], downloaded: set[str]) -> tuple[dict[str, dict], list[dict]]:
    """The last change to each given file, and the commits made after the newest one in `downloaded`."""
    api = HfApi()
    found = api.get_paths_info(repo_id, paths, expand=True) if paths else []
    last = {
        f.path: {"date": f.last_commit.date.isoformat(), "title": f.last_commit.title[:TITLE_LIMIT]}
        for f in found
        if getattr(f, "last_commit", None)
    }
    commits = []
    for commit in api.list_repo_commits(repo_id):
        if commit.commit_id in downloaded:
            return last, commits
        commits.append({"id": commit.commit_id[:7], "date": commit.created_at.isoformat(), "title": commit.title[:TITLE_LIMIT]})
    # No download is in the history, which was rewritten: "since the download" then has no answer.
    return last, []


def model(repo_id: str, include: list[str]) -> dict:
    info, _, matched = files(repo_id, include)
    return {**_summary(info), **_facts(info), "files": matched, "size": sum(f["size"] for f in matched)}
