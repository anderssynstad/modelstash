"""Finding upstream changes to stored models. Standard library only, no network."""

import time

import pytest

from app import storage, updates


@pytest.fixture(autouse=True)
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "MODELS_DIR", tmp_path)
    return tmp_path


def make(root, files):
    """Store files as a download would: `files` maps a path to its checksum, or to None for no note."""
    path = root / "huggingface" / "acme" / "tiny"
    for name, etag in files.items():
        (path / name).parent.mkdir(parents=True, exist_ok=True)
        (path / name).write_bytes(b"x" * 10)
        if etag:
            note = path / ".cache" / "huggingface" / "download" / f"{name}.metadata"
            note.parent.mkdir(parents=True, exist_ok=True)
            note.write_text(f"commit-1\n{etag}\n1700000000.0\n")
    return storage.get_model("huggingface", "acme", "tiny")


class Source:
    """Stands in for the Hub: a fixed listing, and a count of how often it was asked."""

    def __init__(self, listing, fail=False):
        self.files = listing
        self.fail = fail
        self.asked = 0

    def listing(self, repo_id):
        self.asked += 1
        if self.fail:
            raise ConnectionError("unreachable")
        return {path: {"etag": etag, "size": 20} for path, etag in self.files.items()}

    def history(self, repo_id, paths, downloaded):
        assert downloaded == {"commit-1"}
        last = {path: {"date": "2026-12-16T00:00:00+00:00", "title": "new upload"} for path in paths}
        return last, [{"id": f"c{n}", "date": "2026-12-16T00:00:00+00:00", "title": "t"} for n in range(25)]


def settle(checker):
    """Wait for the background checks to finish."""
    deadline = time.monotonic() + 5
    while checker.status()["checking"]:
        assert time.monotonic() < deadline
        time.sleep(0.01)


def states(answer):
    return {f["path"]: f["state"] for f in answer["files"]}


def test_download_record_reads_commit_and_checksum(root):
    model = make(root, {"a.gguf": "aaa", "by-hand.gguf": None})
    assert storage.download_record(root / "huggingface/acme/tiny", "a.gguf") == {"commit": "commit-1", "etag": "aaa"}
    assert storage.download_record(root / "huggingface/acme/tiny", "by-hand.gguf") is None
    assert [f["path"] for f in model["files"]] == ["a.gguf", "by-hand.gguf"]


def test_download_record_ignores_an_unreadable_note(root):
    make(root, {"a.gguf": "aaa"})
    (root / "huggingface/acme/tiny/.cache/huggingface/download/a.gguf.metadata").write_text("only one line")
    assert storage.download_record(root / "huggingface/acme/tiny", "a.gguf") is None


def test_check_tells_the_states_apart(root):
    model = make(root, {"same.gguf": "s", "changed.gguf": "old", "sub/gone.gguf": "g", "by-hand.gguf": None})
    answer = updates.Checker(Source({"same.gguf": "s", "changed.gguf": "new", "other.gguf": "o"})).check(model)
    assert states(answer) == {"changed.gguf": "changed", "sub/gone.gguf": "gone", "by-hand.gguf": "unknown"}
    [changed] = [f for f in answer["files"] if f["state"] == "changed"]
    assert (changed["size"], changed["title"]) == (20, "new upload")
    assert (len(answer["commits"]), answer["more_commits"]) == (updates.COMMITS_LISTED, 5)


def test_files_put_there_by_hand_are_not_looked_up(root):
    source = Source({})
    answer = updates.Checker(source).check(make(root, {"a.gguf": None, "b.gguf": None}))
    assert states(answer) == {"a.gguf": "unknown", "b.gguf": "unknown"}
    assert source.asked == 0


def test_answer_is_remembered_until_the_files_change(root):
    source = Source({"a.gguf": "aaa"})
    checker = updates.Checker(source)
    checker.answer(make(root, {"a.gguf": "aaa"}))
    checker.answer(storage.get_model("huggingface", "acme", "tiny"))
    assert source.asked == 1
    checker.answer(storage.get_model("huggingface", "acme", "tiny"), refresh=True)
    assert source.asked == 2
    checker.answer(make(root, {"a.gguf": "aaa", "b.gguf": "bbb"}))
    assert source.asked == 3


def test_peek_never_asks_but_queues_the_model(root):
    source = Source({"a.gguf": "new"})
    checker = updates.Checker(source)
    model = make(root, {"a.gguf": "old"})
    assert checker.peek(model) is None
    settle(checker)
    assert checker.peek(model)["changed"] == 1
    assert checker.status() == {"checking": False, "changed": 1}
    checker.forget("huggingface", "acme/tiny")
    assert checker.status()["changed"] == 0


def test_a_failed_lookup_is_remembered_for_the_list_and_retried_for_the_page(root):
    source = Source({"a.gguf": "aaa"}, fail=True)
    checker = updates.Checker(source)
    model = make(root, {"a.gguf": "aaa"})
    checker.peek(model)
    settle(checker)
    assert checker.peek(model)["error"] is True
    assert source.asked == 1
    with pytest.raises(ConnectionError):
        checker.answer(model)
    assert source.asked == 2


def test_check_all_checks_every_stored_model_and_drops_deleted_ones(root):
    source = Source({"a.gguf": "new"})
    checker = updates.Checker(source)
    model = make(root, {"a.gguf": "old"})
    checker.check(model)
    checker.check_all()
    settle(checker)
    assert source.asked == 2
    storage.delete_model("huggingface", "acme", "tiny")
    checker.check_all()
    settle(checker)
    assert checker.status() == {"checking": False, "changed": 0}
