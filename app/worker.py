"""Download worker: one process per job, so the queue can pause or kill it without touching the web server.

Reads the job as JSON from stdin: {"repo_id": ..., "dest": ..., "include": [...]}.
Prints one JSON event per line; any other output is shown in the console as it is.
"""

import hashlib
import json
import os
import sys
import threading
from pathlib import Path

from huggingface_hub import snapshot_download
from tqdm import tqdm

from . import storage
from .sources import huggingface

_bars = []
_devnull = open(os.devnull, "w")


class _Bar(tqdm):
    """A progress bar that only counts; the reporter thread reads the numbers."""

    def __init__(self, *args, **kwargs):
        kwargs.pop("name", None)
        kwargs.update(disable=False, file=_devnull)
        super().__init__(*args, **kwargs)
        _bars.append(self)

    def display(self, *args, **kwargs):
        pass


def _emit(**event) -> None:
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def _present(dest: Path, file: dict) -> bool:
    try:
        if (dest / file["path"]).stat().st_size != file["size"]:
            return False
    except OSError:
        return False
    # A file of the right size with another checksum is an older version, which the library replaces.
    record = storage.download_record(dest, file["path"])
    return record is None or record["etag"] == (file["sha256"] or file["git_sha1"])


class _Reporter:
    """Emits a progress event every second while the block runs."""

    def __init__(self, measure):
        self._measure = measure
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        while not self._stop.wait(1):
            done, files_done = self._measure()
            _emit(t="progress", done=int(done), files_done=int(files_done))

    def __enter__(self):
        self._thread.start()

    def __exit__(self, *exc):
        self._stop.set()
        self._thread.join()


def _download_progress(total: int, already: int, file_count: int):
    def measure():
        bars = list(_bars)
        # The library keeps two byte bars (network and disk); the furthest one is bytes on disk.
        done = already + max((b.n for b in bars if b.unit == "B"), default=0)
        files_done = max((b.n for b in bars if b.unit != "B"), default=0)
        return min(done, total), min(files_done, file_count)

    return measure


def _verify(dest: Path, files: list[dict]) -> list[str]:
    """Compare every file with the checksum the Hub publishes; remove the ones that differ."""
    counted = [0, 0]
    bad = []
    with _Reporter(lambda: counted):
        for file in files:
            path = dest / file["path"]
            if file["sha256"]:
                digest, expected = hashlib.sha256(), file["sha256"]
            else:
                digest, expected = hashlib.sha1(b"blob %d\0" % path.stat().st_size), file["git_sha1"]
            with open(path, "rb") as f:
                while chunk := f.read(4 << 20):
                    digest.update(chunk)
                    counted[0] += len(chunk)
            counted[1] += 1
            if digest.hexdigest() != expected:
                bad.append(file["path"])
                # Without the file and its bookkeeping, the next attempt downloads it again.
                path.unlink()
                (dest / ".cache" / "huggingface" / "download" / f"{file['path']}.metadata").unlink(missing_ok=True)
    return bad


def main() -> None:
    job = json.load(sys.stdin)
    repo_id, dest, include = job["repo_id"], Path(job["dest"]), job["include"]
    info, patterns, files = huggingface.files(repo_id, include)
    if not files:
        sys.exit(f"No files in {repo_id} match the selection")
    total = sum(f["size"] for f in files)
    # Files that are already complete are skipped by the library and never reach a progress bar.
    already = sum(f["size"] for f in files if _present(dest, f))
    _emit(t="start", files=files, total=total)
    with _Reporter(_download_progress(total, already, len(files))):
        # The commit is pinned so the files match the checksums fetched above.
        snapshot_download(repo_id, revision=info.sha, local_dir=dest, allow_patterns=patterns or None, tqdm_class=_Bar)
    _emit(t="phase", name="verifying")
    bad = _verify(dest, files)
    if bad:
        sys.exit(f"Checksum mismatch, removed: {', '.join(bad)}. Try again to download them anew.")
    _emit(t="log", msg=f"Checksums match for all {len(files)} files")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # One line, however the library worded it: this line is also shown as the reason for the failure.
        sys.exit(f"{type(e).__name__}: {' '.join(str(e).split())}")
