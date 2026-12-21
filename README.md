# Modelstash

A self-hosted web tool for finding LLM models on Hugging Face, downloading them to shared storage,
and keeping that storage tidy. One Docker image, one process, no external web resources.

![A model's page: quantisations to tick on the left, the selection and its size on the right](docs/screenshots/explore-model.png)

## What it does

- **Explore.** Search the Hub, or paste a model name or link. A model's page shows its licence,
  base model and README, and lists its quantisations, files and folders. Tick what you want, see
  what it adds up to and what it leaves free, and add it to the queue.
- **Download.** One download runs at a time with its progress, speed and log; the rest wait in a
  queue you can reorder. Downloads can be paused, resumed and cancelled.
- **Verify.** After a download, every file is read back and compared with the checksum the Hub
  publishes. A file that differs is removed, so trying again fetches it anew.
- **Browse.** See what is stored and where the space goes. Delete a whole model, or only the
  quantisations you no longer need.
- **Update.** While the app is open it asks the Hub, at most once a day, whether the stored files
  have changed there. A changed model is marked on the Browse tab; its page says which files
  changed and fetches the new versions with one button.
- **Inspect.** Read the metadata inside a stored GGUF file, including its chat template, and see
  whether all GGUF files of a model carry the same template.
- **Help.** A built-in page explains what `Q4_K_M`, `mmproj`, `A3B` and the other names mean.

| | |
|---|---|
| ![Search results](docs/screenshots/explore-list.png) Search the Hub | ![The Download page](docs/screenshots/download.png) Watch the queue |
| ![Stored models](docs/screenshots/browse-list.png) See what is stored | ![A stored model](docs/screenshots/browse-model.png) Delete single quantisations |

The screenshots use placeholder files and simulated downloads.

## Try it locally

This runs Modelstash against a local folder, without NFS or a reverse proxy:

```sh
docker build -t modelstash .
mkdir -p models
docker run --rm --init \
  --read-only --tmpfs /tmp:size=256m --cap-drop ALL --security-opt no-new-privileges:true \
  --user "$(id -u):$(id -g)" \
  -e HF_HOME=/tmp/huggingface \
  -p 127.0.0.1:8080:8080 \
  -v "$PWD/models:/models" \
  modelstash
```

Open <http://127.0.0.1:8080>. For gated or private models, add `-e HF_TOKEN=...`.

Modelstash has no login of its own. Anyone who can reach it can download to and delete from your
storage, so keep it on `127.0.0.1` or put it behind a proxy that authenticates.

## Deploy

The intended setup has the models on an NFS share.

Released images are published as `ghcr.io/anderssynstad/modelstash`, tagged with the full version
(`1.2.3`), the minor version (`1.2`) and `latest`.

1. Save this as `compose.yaml`:

   ```yaml
   services:
     modelstash:
       image: ghcr.io/anderssynstad/modelstash:latest
       restart: unless-stopped
       init: true
       # Must be a user that may write to the NFS export.
       user: "1000:1000"
       read_only: true
       tmpfs:
         - /tmp:size=256m
       cap_drop:
         - ALL
       security_opt:
         - no-new-privileges:true
       environment:
         # Every HF_* variable is passed straight to huggingface_hub.
         HF_TOKEN: ${HF_TOKEN:-}
         # Scratch space for the library (not the models); the root filesystem is read-only.
         HF_HOME: /tmp/huggingface
         HF_HUB_DISABLE_TELEMETRY: "1"
       volumes:
         - models:/models

   volumes:
     models:
       driver: local
       driver_opts:
         type: nfs
         # rw: Modelstash downloads to and deletes from this share.
         o: addr=192.0.2.10,nfsvers=4.1,rw
         device: ":/export/models"
   ```

2. Point the `models` volume at your NFS export (`addr=` and `device:`), and set `user:` to a
   user that may write there.
3. For gated or private models, create `.env` beside it with a Hugging Face token:

   ```sh
   HF_TOKEN=...
   ```

4. Start it:

   ```sh
   docker compose up -d
   ```

The web UI is served on port 8080 in the container.

### Settings

| Variable | Meaning |
|---|---|
| `HF_TOKEN` | Hugging Face access token. Needed for gated and private models only. |
| `HF_HOME` | Scratch space for the Hugging Face library. Keep it on the tmpfs; models do not go here. |
| other `HF_*` | Passed to `huggingface_hub` untouched, for example `HF_ENDPOINT` or `HF_XET_HIGH_PERFORMANCE`. |
| `MODELS_DIR` | Where models are stored inside the container. Default `/models`. |
| `ALLOWED_HOSTS` | Optional hardening. Comma-separated host names Modelstash answers to, for example `models.example.lan` or `*.example.lan`. Requests under any other name are refused; `127.0.0.1` and `localhost` always work. Unset, every name is accepted. |

## How it works

### Storage layout

```
/models/<source>/<org>/<repo>/      for example /models/huggingface/unsloth/Qwen3.8-27B-GGUF/
```

Files keep the names they have on the Hub, so any program can be pointed at a folder or a file.
Each model folder also holds a `.cache/huggingface` folder with the library's bookkeeping.
Downloading more files of a model later adds them to the same folder.

### Choosing files

On a model's page you tick quantisations, files and folders. The Download page also takes a model
name with an optional pattern, for when you already know what you want:

- Text that is a file's full path selects that one file.
- Other text without wildcards selects every file whose path contains it: `UD-Q4_K_M`.
- With `*`, `?` or `[...]` the text is a glob pattern for the whole path: `UD-IQ3_S/*`.

Matching is case-sensitive. Either way you see the files and their total size before anything is
queued.

### Downloads

- Each download runs `snapshot_download` from `huggingface_hub` in its own process, pinned to the
  commit whose file list you approved.
- **Pause** suspends that process in place and **Resume** continues it. A paused download keeps
  its place: nothing else starts until it is resumed or cancelled.
- **Cancel** ends the download and removes its unfinished files. Finished files stay.
- The queue lives in memory. After a restart, add the model again: finished files are not
  downloaded twice, unfinished ones start over.

### Checksums

Large files are compared by SHA-256, small ones by their git blob hash, both as published by the
Hub. This proves a file arrived intact. It says nothing about whether its publisher can be trusted.

### When storage fails

A watchdog asks the storage for its status every 30 seconds, without writing to it. This shows
that the storage answers, not that it is writable: a read-only share is only noticed when a
download or delete fails.

- While the check fails, `/healthz` returns 503, the container shows as `unhealthy`, and the web
  UI turns off downloading and deleting.
- If the NFS server is unreachable, the tool waits. NFS mounts are `hard` by default and recover
  by themselves.
- If the mount has a stale file handle, the process exits after three failed checks. The restart
  policy starts the container again, and Docker mounts the volume afresh.

## Security

- **No built-in authentication.** Put it behind a reverse proxy that authenticates.
- **Hardened container.** Non-root user, read-only root filesystem, no capabilities, no published
  ports.
- **Self-contained web UI.** No scripts, styles, fonts or images from other origins, enforced by a
  `default-src 'self'` content security policy. It works without internet access in the browser.
- **Cross-site requests are refused** for anything that changes state.
- **Host names can be pinned.** With `ALLOWED_HOSTS` set, a request under any other host name is
  refused, which stops DNS rebinding.
- **Model cards are untrusted.** READMEs are shown through a small built-in Markdown renderer:
  HTML in them is dropped and images are not loaded.
- **GGUF files are untrusted.** The metadata reader bounds every length it reads.
- **Paths are checked.** Deleting and reading only ever touch files inside a model's own folder;
  symlinks leading elsewhere are not followed.
- **The access token stays on the server.** It is never sent to the browser and is removed from
  log lines.

## API

The web UI is a client of a small JSON API, which can also be scripted.

| Method and path | Purpose |
|---|---|
| `GET /healthz` | 200 when storage is usable, 503 otherwise |
| `GET /api/status` | Storage state and free space |
| `GET /api/explore/search?q=&sort=` | Search the Hub |
| `GET /api/explore/model?repo_id=&include=` | A model's facts and files, optionally filtered |
| `GET /api/explore/text?repo_id=&path=` | A Markdown file from a model, for example its README |
| `GET /api/downloads` | The queue |
| `POST /api/downloads` | Queue a download: `{"repo_id": "...", "include": ["..."]}` |
| `POST /api/downloads/{id}/{pause,resume,cancel,up,down}` | Act on a download |
| `GET /api/downloads/{id}/log?after=` | Its log lines |
| `DELETE /api/downloads/{id}` | Remove a finished download from the list |
| `GET /api/models` | Stored models and their files |
| `GET /api/models/{source}/{org}/{repo}` | One stored model and its files |
| `DELETE /api/models/{source}/{org}/{repo}` | Delete a stored model |
| `POST /api/models/{source}/{org}/{repo}/delete-files` | Delete some of its files: `{"paths": ["..."]}` |
| `GET /api/models/{source}/{org}/{repo}/gguf?path=` | Metadata of a stored GGUF file |
| `GET /api/models/{source}/{org}/{repo}/chat-templates` | Its GGUF files grouped by chat template |

## Development

```
app/
  main.py                 routes and request guarding
  jobs.py                 the download queue
  worker.py               one download: fetch, then verify
  storage.py              paths, listing, deleting, the storage watchdog
  gguf.py                 GGUF metadata reader
  sources/huggingface.py  everything that talks to the Hub
  static/                 the web UI: plain HTML, CSS and JavaScript, no build step
tests/                    storage rules and the GGUF reader
```

The backend is FastAPI served by uvicorn. The tests need only the standard library and pytest:

```sh
python -m pytest tests
```

`requirements.txt` is generated from `requirements.in` and pins every package with its hashes.
After changing `requirements.in`, regenerate it on the Python version the image uses. Add
`--upgrade` to move every package to its newest version:

```sh
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp -v "$PWD:/src" -w /src python:3.15-slim \
  sh -c "pip install -q pip-tools && python -m piptools compile --generate-hashes requirements.in"
```

## Status

Hugging Face is the only source so far; the storage layout and the API leave room for more.

Tested by running the container against a local folder: search, model pages, queueing, checksum
verification with real small downloads, deleting, and the GGUF and template views. Pausing and
reordering are tested with simulated downloads. Not yet exercised end to end: the compose setup
with a real NFS share, and pausing a large real download.
