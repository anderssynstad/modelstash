"""Storage rules that protect the disk. Standard library only, no network."""

import pytest

from app import storage


@pytest.fixture(autouse=True)
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "MODELS_DIR", tmp_path)
    return tmp_path


def make(root, org="acme", repo="tiny", files=("model.gguf",)):
    path = root / "huggingface" / org / repo
    for name in files:
        (path / name).parent.mkdir(parents=True, exist_ok=True)
        (path / name).write_bytes(b"x" * 10)
    return path


@pytest.mark.parametrize(
    "source, org, repo",
    [
        ("huggingface", "..", "tiny"),
        ("huggingface", "acme", ".."),
        ("huggingface", "acme/evil", "tiny"),
        ("huggingface", ".hidden", "tiny"),
        ("huggingface", "", "tiny"),
        ("elsewhere", "acme", "tiny"),
    ],
)
def test_repo_dir_rejects_unsafe_references(source, org, repo):
    with pytest.raises(ValueError):
        storage.repo_dir(source, org, repo)


def test_list_models_reports_files_without_download_bookkeeping(root):
    make(root, files=("model.gguf", "sub/config.json", ".cache/huggingface/download/model.gguf.metadata"))
    [model] = storage.list_models()
    assert model["id"] == "acme/tiny"
    assert [f["path"] for f in model["files"]] == ["model.gguf", "sub/config.json"]
    assert model["size"] == 20


def test_get_model_reports_one_model_as_the_list_does(root):
    make(root, repo="tiny", files=("model.gguf", "sub/config.json"))
    make(root, repo="other")
    [other, tiny] = storage.list_models()
    assert storage.get_model("huggingface", "acme", "tiny") == tiny
    with pytest.raises(FileNotFoundError):
        storage.get_model("huggingface", "acme", "missing")


def test_delete_model_removes_the_model_and_its_empty_org(root):
    make(root, repo="tiny")
    storage.delete_model("huggingface", "acme", "tiny")
    assert not (root / "huggingface" / "acme").exists()


def test_delete_model_keeps_other_models_of_the_org(root):
    make(root, repo="tiny")
    other = make(root, repo="other")
    storage.delete_model("huggingface", "acme", "tiny")
    assert other.is_dir()


def test_delete_model_refuses_to_follow_symlinks(root, tmp_path_factory):
    outside = tmp_path_factory.mktemp("outside")
    (outside / "tiny").mkdir()
    (outside / "tiny" / "precious.txt").write_text("keep me")
    (root / "huggingface").mkdir()
    (root / "huggingface" / "acme").symlink_to(outside)
    with pytest.raises(FileNotFoundError):
        storage.delete_model("huggingface", "acme", "tiny")
    assert (outside / "tiny" / "precious.txt").exists()


def test_discard_partials_removes_a_download_that_got_nowhere(root):
    path = make(root, files=(".cache/huggingface/download/abc.etag.incomplete",))
    storage.discard_partials(path)
    assert not path.exists()


def test_discard_partials_keeps_finished_files(root):
    path = make(root, files=("model.gguf", ".cache/huggingface/download/sub/abc.etag.incomplete"))
    storage.discard_partials(path)
    assert (path / "model.gguf").exists()
    assert not list(path.rglob("*.incomplete"))


def test_delete_files_removes_only_what_was_named(root):
    path = make(root, files=("a.gguf", "Q8_0/part-00001-of-00002.gguf", "Q8_0/part-00002-of-00002.gguf", ".cache/huggingface/download/a.gguf.metadata"))
    storage.delete_files("huggingface", "acme", "tiny", ["a.gguf", "Q8_0/part-00001-of-00002.gguf"])
    assert not (path / "a.gguf").exists()
    assert not (path / ".cache/huggingface/download/a.gguf.metadata").exists()
    assert (path / "Q8_0/part-00002-of-00002.gguf").exists()


def test_delete_files_tidies_empty_folders_and_the_empty_model(root):
    path = make(root, files=("Q8_0/part.gguf", ".cache/huggingface/download/Q8_0/part.gguf.metadata"))
    storage.delete_files("huggingface", "acme", "tiny", ["Q8_0/part.gguf"])
    assert not path.exists()
    assert not (root / "huggingface" / "acme").exists()


@pytest.mark.parametrize("bad", ["../other/model.gguf", "/etc/passwd", ".cache/huggingface/download/x.metadata", "missing.gguf"])
def test_delete_files_refuses_paths_outside_the_model_and_touches_nothing(root, bad):
    path = make(root, files=("keep.gguf", ".cache/huggingface/download/x.metadata"))
    make(root, repo="other")
    with pytest.raises(FileNotFoundError):
        storage.delete_files("huggingface", "acme", "tiny", ["keep.gguf", bad])
    assert (path / "keep.gguf").exists()
    assert (root / "huggingface" / "acme" / "other" / "model.gguf").exists()


def test_gguf_files_lists_first_parts_and_skips_vision_projectors(root):
    make(root, files=("m-Q4_K_M.gguf", "mmproj-F16.gguf", "Q8_0/m-00001-of-00002.gguf", "Q8_0/m-00002-of-00002.gguf", "config.json"))
    assert storage.gguf_files("huggingface", "acme", "tiny") == ["Q8_0/m-00001-of-00002.gguf", "m-Q4_K_M.gguf"]


def test_gguf_files_skips_projectors_and_drafters_however_they_are_named(root):
    beside = ("m.mmproj-Q8_0.gguf", "m-mmproj-BF16.gguf", "dflash-m-Q4_K_M.gguf", "dflash2-m-BF16.gguf", "MTP/mtp-m-Q8_0.gguf")
    models = ("m-Dflash2-Q4_K_M.gguf", "m-PQ2_0-mtp.gguf", "m-NVFP4.gguf")
    make(root, files=beside + models)
    assert storage.gguf_files("huggingface", "acme", "tiny") == sorted(models)


def test_probe_reports_missing_storage_and_writes_nothing(root, monkeypatch):
    assert storage._probe() is None
    assert not list(root.iterdir())
    monkeypatch.setattr(storage, "MODELS_DIR", root / "gone")
    assert isinstance(storage._probe(), FileNotFoundError)
