"""Download queue. One worker process at a time; a paused job keeps its place at the front."""

import collections
import itertools
import json
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

from . import storage
from .sources import huggingface

ROOT = Path(__file__).resolve().parent.parent
ACTIVE = ("queued", "running", "paused")
LOG_LINES = 2000
FILES_LISTED = 20
PROGRESS_LOG_SECONDS = 10


def fmt_size(n: float) -> str:
    for unit in ("B", "kB", "MB", "GB"):
        if n < 1000:
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1000
    return f"{n:.1f} TB"


class Job:
    def __init__(self, job_id: int, source: str, repo_id: str, include: list[str], expected: int):
        self.id = job_id
        self.source = source
        self.repo_id = repo_id
        self.include = include
        self.state = "queued"
        self.phase = "downloading"
        self.expected = expected  # size the browser was shown; only for display while waiting
        self.created = time.time()
        self.finished = None
        self.error = None
        self.done = self.total = self.files_done = self.files_total = 0
        self.speed = 0.0
        self.log = collections.deque(maxlen=LOG_LINES)
        self.seq = 0
        self.proc = None
        self.cancelled = False
        self.samples = collections.deque(maxlen=10)
        self.logged = 0.0

    def public(self) -> dict:
        keys = ("id", "source", "repo_id", "include", "state", "phase", "expected", "created", "finished", "error", "done", "total", "files_done", "files_total", "speed")
        return {k: getattr(self, k) for k in keys}


class Queue:
    def __init__(self):
        self._lock = threading.RLock()
        self._jobs: dict[int, Job] = {}
        self._ids = itertools.count(1)

    def add(self, source: str, repo_id: str, include: list[str], expected: int = 0) -> dict:
        with self._lock:
            if self.is_active(source, repo_id):
                raise ValueError(f"{repo_id} is already in the queue")
            job = Job(next(self._ids), source, repo_id, include, expected)
            self._jobs[job.id] = job
            self._log(job, "Added to queue")
            self._start_next()
            return job.public()

    def is_active(self, source: str, repo_id: str) -> bool:
        with self._lock:
            return any(j.state in ACTIVE and (j.source, j.repo_id) == (source, repo_id) for j in self._jobs.values())

    def list_jobs(self) -> list[dict]:
        with self._lock:
            return [j.public() for j in self._jobs.values()]

    def log(self, job_id: int, after: int) -> list[dict]:
        with self._lock:
            return [{"seq": s, "time": t, "text": x} for s, t, x in self._jobs[job_id].log if s > after]

    def pause(self, job_id: int) -> None:
        with self._lock:
            job = self._expect(job_id, "running")
            # Stopping the process keeps the partly downloaded files in play; ending it would not.
            job.proc.send_signal(signal.SIGSTOP)
            job.state = "paused"
            job.speed = 0.0
            self._log(job, "Paused")

    def resume(self, job_id: int) -> None:
        with self._lock:
            job = self._expect(job_id, "paused")
            job.proc.send_signal(signal.SIGCONT)
            job.state = "running"
            job.samples.clear()
            self._log(job, "Resumed")

    def cancel(self, job_id: int) -> None:
        with self._lock:
            job = self._jobs[job_id]
            if job.state == "queued":
                job.state = "cancelled"
                job.finished = time.time()
                self._log(job, "Cancelled")
            elif job.state in ("running", "paused"):
                job.cancelled = True
                job.proc.kill()  # SIGKILL also ends a paused process; _watch then finishes the job
            else:
                raise ValueError(f"download is already {job.state}")

    def move(self, job_id: int, offset: int) -> None:
        """Swap a waiting job with the waiting job before (-1) or after (+1) it."""
        with self._lock:
            job = self._expect(job_id, "queued")
            waiting = [j for j in self._jobs.values() if j.state == "queued"]
            target = waiting.index(job) + offset
            if not 0 <= target < len(waiting):
                return
            order = list(self._jobs)
            a, b = order.index(job.id), order.index(waiting[target].id)
            order[a], order[b] = order[b], order[a]
            self._jobs = {job_id: self._jobs[job_id] for job_id in order}

    def remove(self, job_id: int) -> None:
        with self._lock:
            if self._jobs[job_id].state in ACTIVE:
                raise ValueError("cancel the download before removing it")
            del self._jobs[job_id]

    def shutdown(self) -> None:
        with self._lock:
            for job in self._jobs.values():
                if job.proc and job.proc.poll() is None:
                    job.proc.kill()

    def _expect(self, job_id: int, state: str) -> Job:
        job = self._jobs[job_id]
        if job.state != state:
            raise ValueError(f"download is {job.state}, not {state}")
        return job

    def _log(self, job: Job, text: str) -> None:
        job.seq += 1
        job.log.append((job.seq, time.time(), huggingface.redact(text)))

    def _start_next(self) -> None:
        if any(j.state in ("running", "paused") for j in self._jobs.values()):
            return
        job = next((j for j in self._jobs.values() if j.state == "queued"), None)
        if job is None:
            return
        dest = storage.repo_dir(job.source, *job.repo_id.split("/"))
        job.proc = subprocess.Popen(
            [sys.executable, "-m", "app.worker"],
            cwd=ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
        )
        # A ticked selection can be a thousand paths, more than a command line holds.
        json.dump({"repo_id": job.repo_id, "dest": str(dest), "include": job.include}, job.proc.stdin)
        job.proc.stdin.close()
        job.state = "running"
        self._log(job, f"Downloading to {dest}")
        threading.Thread(target=self._watch, args=(job, dest), daemon=True).start()

    def _watch(self, job: Job, dest: Path) -> None:
        for line in job.proc.stdout:
            with self._lock:
                self._handle(job, line.rstrip())
        code = job.proc.wait()
        ok = code == 0 and not job.cancelled
        cleanup_error = None
        if not ok:
            try:
                storage.discard_partials(dest)  # outside the lock: storage calls can block
            except OSError as e:
                cleanup_error = e
        with self._lock:
            job.speed = 0.0
            job.finished = time.time()
            if cleanup_error:
                self._log(job, f"Could not remove partial files: {cleanup_error}")
            if job.cancelled:
                job.state = "cancelled"
                self._log(job, "Cancelled")
            elif ok:
                job.state = "done"
                job.done, job.files_done = job.total, job.files_total
                self._log(job, "Finished")
            else:
                job.state = "failed"
                job.error = job.error or f"exit code {code}"
                self._log(job, f"Failed (exit code {code})")
            self._start_next()

    def _handle(self, job: Job, line: str) -> None:
        try:
            event = json.loads(line)
            kind = event["t"]
        except (ValueError, TypeError, KeyError):
            if line:
                self._log(job, line)
                job.error = huggingface.redact(line)[:300]  # the last plain line before a failure says why
            return
        if kind == "start":
            files = event["files"]
            job.total, job.files_total = event["total"], len(files)
            for f in files[:FILES_LISTED]:
                self._log(job, f"  {f['path']}  {fmt_size(f['size'])}")
            if len(files) > FILES_LISTED:
                self._log(job, f"  and {len(files) - FILES_LISTED} more")
            self._log(job, f"{len(files)} {'file' if len(files) == 1 else 'files'}, {fmt_size(job.total)}")
        elif kind == "log":
            self._log(job, event["msg"])
        elif kind == "phase":
            # The progress bar starts over: it now counts bytes read back for the checksums.
            job.phase = event["name"]
            job.done = job.files_done = 0
            job.samples.clear()
            job.logged = time.monotonic()
            self._log(job, "Verifying checksums")
        elif kind == "progress":
            now = time.monotonic()
            job.done, job.files_done = event["done"], event["files_done"]
            job.samples.append((now, job.done))
            then, done_then = job.samples[0]
            job.speed = (job.done - done_then) / (now - then) if now > then else 0.0
            if now - job.logged >= PROGRESS_LOG_SECONDS:
                job.logged = now
                percent = 100 * job.done / job.total if job.total else 0
                self._log(
                    job,
                    f"{job.phase.capitalize()}: {fmt_size(job.done)} of {fmt_size(job.total)}, {percent:.0f}%, "
                    f"{fmt_size(job.speed)}/s, files {job.files_done}/{job.files_total}",
                )
