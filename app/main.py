"""Modelstash web app: JSON API plus the static web UI."""

import os
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.middleware.trustedhost import TrustedHostMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from huggingface_hub.errors import GatedRepoError, RepositoryNotFoundError
from pydantic import BaseModel, Field

from . import gguf, jobs, storage, updates
from .sources import huggingface

watchdog = storage.Watchdog()
queue = jobs.Queue()
checker = updates.Checker(huggingface)

HEADERS = {
    # Nothing is loaded from other origins, and inline scripts and styles are refused.
    "Content-Security-Policy": "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    watchdog.start()
    yield
    queue.shutdown()
    checker.shutdown()


app = FastAPI(title="Modelstash", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)

# Optional hardening: requests under any other host name are refused, which stops DNS rebinding.
# The image's health check calls 127.0.0.1, so that name always stays allowed.
if allowed_hosts := [name.strip() for name in os.environ.get("ALLOWED_HOSTS", "").split(",") if name.strip()]:
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=[*allowed_hosts, "127.0.0.1", "localhost"])


@app.middleware("http")
async def guard(request: Request, call_next):
    # Authentication happens in the reverse proxy, so the browser attaches credentials to any
    # request for this host. Changes are only accepted when they come from our own pages.
    if request.method not in ("GET", "HEAD"):
        site = request.headers.get("sec-fetch-site")
        origin = request.headers.get("origin")
        if (site and site not in ("same-origin", "none")) or (
            origin and urlsplit(origin).netloc != request.headers.get("host")
        ):
            return JSONResponse({"detail": "Cross-site request refused"}, status_code=403)
    response = await call_next(request)
    for name, value in HEADERS.items():
        response.headers[name] = value
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


def require_storage() -> None:
    if not watchdog.ok:
        raise HTTPException(503, f"Model storage is unavailable: {watchdog.error}")


def hub(call, *args):
    try:
        return call(*args)
    except GatedRepoError:
        raise HTTPException(403, "This model is gated. Request access on Hugging Face and set HF_TOKEN.")
    except RepositoryNotFoundError:
        raise HTTPException(404, "Model not found. Private models need an HF_TOKEN with access.")
    except FileNotFoundError:
        raise HTTPException(404, "File not found in the model")
    except ValueError as e:
        raise HTTPException(400, str(e))
    except Exception as e:
        raise HTTPException(502, huggingface.redact(f"Hugging Face request failed: {e}"))


def job_call(method, *args):
    try:
        return method(*args)
    except KeyError:
        raise HTTPException(404, "No such download")
    except ValueError as e:
        raise HTTPException(409, str(e))


@app.get("/healthz")
def healthz():
    if watchdog.ok:
        return {"status": "ok"}
    return JSONResponse({"status": "storage unavailable"}, status_code=503)


@app.get("/api/status")
def status():
    info = {"ok": watchdog.ok, "error": watchdog.error}
    if watchdog.ok:
        usage = shutil.disk_usage(storage.MODELS_DIR)
        info.update(total=usage.total, free=usage.free)
        # The page asks for this every few seconds while it is open, which is what keeps the answers fresh.
        checker.tick()
    return {"storage": info, "sources": [{"id": k, "name": v} for k, v in storage.SOURCES.items()], "updates": checker.status()}


Source = Literal["huggingface"]


@app.get("/api/explore/search")
def search(
    source: Source = "huggingface",
    q: Annotated[str, Query(max_length=200)] = "",
    sort: Literal["trending_score", "downloads", "likes", "last_modified", "created_at"] = "trending_score",
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
):
    return hub(huggingface.search, q, sort, limit)


@app.get("/api/explore/model")
def model(
    repo_id: Annotated[str, Query(pattern=huggingface.REPO_ID_PATTERN)],
    source: Source = "huggingface",
    include: Annotated[list[str], Query(max_length=20)] = [],
):
    return hub(huggingface.model, repo_id, include)


@app.get("/api/explore/text")
def text(
    repo_id: Annotated[str, Query(pattern=huggingface.REPO_ID_PATTERN)],
    # Markdown only: this endpoint exists for reading model cards, not for fetching model files.
    path: Annotated[str, Query(max_length=300, pattern=r"^[A-Za-z0-9._/ -]+\.(md|MD)$")],
    source: Source = "huggingface",
):
    if ".." in path.split("/") or path.startswith("/"):
        raise HTTPException(400, "Invalid file path")
    return {"path": path, "text": hub(huggingface.text_file, repo_id, path)}


class DownloadRequest(BaseModel):
    source: Source = "huggingface"
    repo_id: str = Field(pattern=huggingface.REPO_ID_PATTERN)
    include: list[Annotated[str, Field(min_length=1, max_length=1000)]] = Field(default=[], max_length=1000)
    size: int = Field(default=0, ge=0)  # shown while the job waits; the worker measures the real size


@app.get("/api/downloads")
def list_downloads():
    return queue.list_jobs()


@app.post("/api/downloads", status_code=201, dependencies=[Depends(require_storage)])
def add_download(request: DownloadRequest):
    return job_call(queue.add, request.source, request.repo_id, request.include, request.size)


@app.get("/api/downloads/{job_id}/log")
def download_log(job_id: int, after: int = 0):
    return job_call(queue.log, job_id, after)


@app.post("/api/downloads/{job_id}/{action}", status_code=204)
def download_action(job_id: int, action: Literal["pause", "resume", "cancel", "up", "down"]) -> None:
    if action in ("up", "down"):
        job_call(queue.move, job_id, -1 if action == "up" else 1)
    else:
        job_call(getattr(queue, action), job_id)


@app.delete("/api/downloads/{job_id}", status_code=204)
def remove_download(job_id: int) -> None:
    job_call(queue.remove, job_id)


@app.get("/api/models", dependencies=[Depends(require_storage)])
def list_models():
    # A model that is being downloaded changes by the second, so it is not checked until it is done.
    return [{**m, "upstream": None if queue.is_active(m["source"], m["id"]) else checker.peek(m)} for m in storage.list_models()]


@app.post("/api/updates/check", status_code=204, dependencies=[Depends(require_storage)])
def check_updates() -> None:
    checker.check_all()


@app.get("/api/models/{source}/{org}/{repo}", dependencies=[Depends(require_storage)])
def get_model(source: str, org: str, repo: str):
    try:
        return storage.get_model(source, org, repo)
    except ValueError:
        raise HTTPException(400, "Invalid model reference")
    except FileNotFoundError:
        raise HTTPException(404, "Model not found in storage")


@app.delete("/api/models/{source}/{org}/{repo}", status_code=204, dependencies=[Depends(require_storage)])
def delete_model(source: str, org: str, repo: str) -> None:
    if queue.is_active(source, f"{org}/{repo}"):
        raise HTTPException(409, "This model is in the download queue. Cancel the download first.")
    try:
        storage.delete_model(source, org, repo)
    except ValueError:
        raise HTTPException(400, "Invalid model reference")
    except FileNotFoundError:
        raise HTTPException(404, "Model not found in storage")
    checker.forget(source, f"{org}/{repo}")


@app.get("/api/models/{source}/{org}/{repo}/upstream", dependencies=[Depends(require_storage)])
def upstream(source: str, org: str, repo: str, refresh: bool = False):
    """What changed at the source since the stored files were downloaded."""
    try:
        model = storage.get_model(source, org, repo)
    except ValueError:
        raise HTTPException(400, "Invalid model reference")
    except FileNotFoundError:
        raise HTTPException(404, "Model not found in storage")
    return hub(checker.answer, model, refresh)


@app.get("/api/models/{source}/{org}/{repo}/gguf", dependencies=[Depends(require_storage)])
def gguf_metadata(source: str, org: str, repo: str, path: Annotated[str, Query(max_length=1000)]):
    try:
        return gguf.read(storage.model_file(source, org, repo, path))
    except FileNotFoundError:
        raise HTTPException(404, "File not found in storage")
    except ValueError as e:
        raise HTTPException(400, f"Cannot read the metadata: {e}")


class DeleteFilesRequest(BaseModel):
    paths: list[Annotated[str, Field(min_length=1, max_length=1000)]] = Field(min_length=1, max_length=5000)


@app.post("/api/models/{source}/{org}/{repo}/delete-files", status_code=204, dependencies=[Depends(require_storage)])
def delete_files(source: str, org: str, repo: str, request: DeleteFilesRequest) -> None:
    if queue.is_active(source, f"{org}/{repo}"):
        raise HTTPException(409, "This model is in the download queue. Cancel the download first.")
    try:
        storage.delete_files(source, org, repo, request.paths)
    except ValueError:
        raise HTTPException(400, "Invalid model reference")
    except FileNotFoundError:
        raise HTTPException(404, "File not found in storage")


@app.get("/api/models/{source}/{org}/{repo}/chat-templates", dependencies=[Depends(require_storage)])
def chat_templates(source: str, org: str, repo: str):
    """Group a model's GGUF files by the chat template they carry; one group means they all agree."""
    try:
        names = storage.gguf_files(source, org, repo)
    except ValueError:
        raise HTTPException(400, "Invalid model reference")
    except FileNotFoundError:
        raise HTTPException(404, "Model not found in storage")
    groups: dict[tuple, list[str]] = {}
    for name in names:
        try:
            key = (gguf.chat_template(storage.model_file(source, org, repo, name)), None)
        except (ValueError, OSError) as e:
            key = (None, str(e))
        groups.setdefault(key, []).append(name)
    return [{"template": template, "error": error, "files": files} for (template, error), files in groups.items()]


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True))
