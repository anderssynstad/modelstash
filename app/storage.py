"""Model storage on disk: path rules, listing, deletion and the mount watchdog."""

import errno
import os
import re
import shutil
import sys
import threading
import time
from pathlib import Path

MODELS_DIR = Path(os.environ.get("MODELS_DIR", "/models"))
SOURCES = {"huggingface": "Hugging Face"}

_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,95}")


def repo_dir(source: str, org: str, repo: str) -> Path:
    if source not in SOURCES or not _NAME.fullmatch(org) or not _NAME.fullmatch(repo):
        raise ValueError("invalid model reference")
    return MODELS_DIR / source / org / repo


def _files(repo: Path) -> list[dict]:
    files = []
    for root, dirs, names in os.walk(repo):
        dirs[:] = [d for d in dirs if d != ".cache"]  # huggingface_hub's download bookkeeping
        for name in names:
            path = Path(root, name)
            stat = path.lstat()
            files.append({"path": path.relative_to(repo).as_posix(), "size": stat.st_size, "modified": stat.st_mtime})
    return sorted(files, key=lambda f: f["path"])


def _model(source: str, repo: Path) -> dict:
    files = _files(repo)
    return {
        "source": source,
        "org": repo.parent.name,
        "repo": repo.name,
        "id": f"{repo.parent.name}/{repo.name}",
        "path": str(repo),
        "size": sum(f["size"] for f in files),
        "modified": max((f["modified"] for f in files), default=repo.stat().st_mtime),
        "files": files,
    }


def list_models() -> list[dict]:
    models = []
    for source in SOURCES:
        for repo in sorted((MODELS_DIR / source).glob("[!.]*/[!.]*")):
            if not repo.is_dir():
                continue
            models.append(_model(source, repo))
    return models


def _remove_if_empty(directory: Path) -> None:
    try:
        directory.rmdir()
    except OSError:
        pass


def _stored(source: str, org: str, repo: str) -> Path:
    path = repo_dir(source, org, repo)
    # A symlink anywhere on the way would lead outside the storage root.
    if path.resolve() != MODELS_DIR.resolve() / source / org / repo or not path.is_dir():
        raise FileNotFoundError(path)
    return path


def get_model(source: str, org: str, repo: str) -> dict:
    return _model(source, _stored(source, org, repo))


def delete_model(source: str, org: str, repo: str) -> None:
    path = _stored(source, org, repo)
    shutil.rmtree(path)
    _remove_if_empty(path.parent)


def model_file(source: str, org: str, repo: str, relative: str) -> Path:
    root = _stored(source, org, repo).resolve()
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        raise FileNotFoundError(relative)
    return path


def delete_files(source: str, org: str, repo: str, relatives: list[str]) -> None:
    root = _stored(source, org, repo).resolve()
    # Every path is checked before anything is removed.
    targets = [model_file(source, org, repo, relative) for relative in relatives]
    if any(target.relative_to(root).parts[0] == ".cache" for target in targets):
        raise FileNotFoundError("download bookkeeping is not a model file")
    for target in targets:
        target.unlink()
        # Without its bookkeeping the library treats the file as never downloaded.
        (root / ".cache" / "huggingface" / "download" / f"{target.relative_to(root)}.metadata").unlink(missing_ok=True)
        for parent in target.parents:
            if parent == root:
                break
            _remove_if_empty(parent)
    if not _files(root):
        shutil.rmtree(root)
        _remove_if_empty(root.parent)


def download_record(repo: Path, relative: str) -> dict | None:
    """What huggingface_hub noted when it downloaded a file: the commit it came from and its checksum."""
    try:
        commit, etag = (repo / ".cache" / "huggingface" / "download" / f"{relative}.metadata").read_text().splitlines()[:2]
    except (OSError, ValueError):
        return None  # put there by hand, or the note cannot be read
    return {"commit": commit.strip(), "etag": etag.strip()}


# Told by the names their publishers give them: a projector says mmproj somewhere, a drafter starts with dflash or mtp.
_COMPANION = re.compile(r"(?:^|[-._])mmproj(?:[-._]|$)|^(?:dflash|mtp[-._])", re.IGNORECASE)


def gguf_files(source: str, org: str, repo: str) -> list[str]:
    """The GGUF files that hold a model's metadata: the first part of a split file, and no vision
    projectors or drafters, which are small models of their own beside it."""
    names = [f["path"] for f in _files(_stored(source, org, repo)) if f["path"].endswith(".gguf")]
    return [
        name for name in names
        if not _COMPANION.search(Path(name).name) and not re.search(r"-(?!00001)\d{5}-of-\d{5}\.gguf$", name)
    ]


def discard_partials(repo: Path) -> None:
    """Remove what an interrupted download left behind; the library does not resume from these files."""
    for partial in (repo / ".cache" / "huggingface" / "download").rglob("*.incomplete"):
        partial.unlink(missing_ok=True)
    if repo.is_dir() and not _files(repo):
        shutil.rmtree(repo)
        _remove_if_empty(repo.parent)


def _probe() -> OSError | None:
    try:
        # Asks the server without writing, so nothing is left on the share.
        os.statvfs(MODELS_DIR)
    except OSError as e:
        return e
    return None


class Watchdog:
    """Checks that the storage answers, and exits when only a remount can fix it.

    An unreachable server is waited out: a hard NFS mount recovers by itself, and a restart
    while the server is down could leave the container unable to start. A stale file handle
    means the server is back but this mount is dead, so the process exits and Docker's
    restart policy remounts the volume.
    """

    INTERVAL = 30
    TIMEOUT = 10
    STALE_LIMIT = 3

    def __init__(self):
        self.ok = False
        self.error = "not checked yet"

    def start(self) -> None:
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self) -> None:
        stale = 0
        while True:
            error = self._check()
            self.error = str(error or "")
            self.ok = error is None
            if isinstance(error, OSError) and error.errno == errno.ESTALE:
                stale += 1
                if stale >= self.STALE_LIMIT:
                    print("storage: stale NFS file handle, exiting so the volume is remounted", file=sys.stderr, flush=True)
                    os._exit(1)
            else:
                stale = 0
            time.sleep(self.INTERVAL)

    def _check(self) -> OSError | None:
        result = []
        probe = threading.Thread(target=lambda: result.append(_probe()), daemon=True)
        probe.start()
        probe.join(self.TIMEOUT)
        if probe.is_alive():
            self.error = "storage is not responding"
            self.ok = False
            probe.join()  # blocks until the NFS server answers again
        return result[0]
