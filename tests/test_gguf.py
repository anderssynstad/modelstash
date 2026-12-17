"""GGUF metadata reader, fed hand-built files. Standard library only."""

import struct

import pytest

from app import gguf


def text(value: str) -> bytes:
    data = value.encode()
    return struct.pack("<Q", len(data)) + data


def pair(key: str, kind: int, payload: bytes) -> bytes:
    return text(key) + struct.pack("<I", kind) + payload


def build(*pairs: bytes, version: int = 3, tensors: int = 7, count: int | None = None) -> bytes:
    return b"GGUF" + struct.pack("<IQQ", version, tensors, len(pairs) if count is None else count) + b"".join(pairs)


def write(tmp_path, data: bytes):
    path = tmp_path / "model.gguf"
    path.write_bytes(data)
    return path


def test_reads_scalars_strings_and_the_chat_template(tmp_path):
    template = "{% for m in messages %}{{ m.content }}{% endfor %}"
    data = build(
        pair("general.architecture", 8, text("llama")),
        pair("llama.context_length", 4, struct.pack("<I", 8192)),
        pair("general.quantized", 7, b"\x01"),
        pair("tokenizer.chat_template", 8, text(template)),
    )
    result = gguf.read(write(tmp_path, data))
    values = {entry["key"]: entry["value"] for entry in result["metadata"]}
    assert (result["version"], result["tensors"]) == (3, 7)
    assert values == {
        "general.architecture": "llama",
        "llama.context_length": 8192,
        "general.quantized": True,
        "tokenizer.chat_template": template,
    }


def test_long_arrays_are_sampled_and_what_follows_is_still_read(tmp_path):
    tokens = [f"tok{i}" for i in range(1000)]
    data = build(
        pair("tokenizer.ggml.tokens", 9, struct.pack("<IQ", 8, len(tokens)) + b"".join(text(t) for t in tokens)),
        pair("tokenizer.ggml.scores", 9, struct.pack("<IQ", 6, 1000) + struct.pack("<1000f", *range(1000))),
        pair("after", 8, text("still here")),
    )
    values = {entry["key"]: entry["value"] for entry in gguf.read(write(tmp_path, data))["metadata"]}
    assert values["tokenizer.ggml.tokens"] == {"count": 1000, "of": "string", "sample": tokens[:5]}
    assert values["tokenizer.ggml.scores"]["sample"] == [0.0, 1.0, 2.0, 3.0, 4.0]
    assert values["after"] == "still here"


def test_not_a_number_survives_as_text(tmp_path):
    data = build(pair("odd", 6, struct.pack("<f", float("nan"))))
    assert gguf.read(write(tmp_path, data))["metadata"][0]["value"] == "nan"


@pytest.mark.parametrize(
    "data, message",
    [
        (b"NOPE" + bytes(20), "not a GGUF file"),
        (build(version=1), "unsupported GGUF version"),
        (build(count=10**9), "implausibly many"),
        (build(pair("cut", 8, struct.pack("<Q", 500) + b"short")), "ends inside"),
        (build(pair("huge", 8, struct.pack("<Q", 2**62))), "ends inside|implausibly large"),
        (build(pair("huge", 9, struct.pack("<IQ", 4, 2**40))), "implausibly long"),
        (build(pair("odd", 99, b"")), "unknown value type"),
    ],
)
def test_broken_or_hostile_files_are_refused(tmp_path, data, message):
    with pytest.raises(ValueError, match=message):
        gguf.read(write(tmp_path, data))


def test_chat_template_is_found_or_reported_missing(tmp_path):
    with_template = write(tmp_path, build(pair("tokenizer.chat_template", 8, text("{{ messages }}"))))
    assert gguf.chat_template(with_template) == "{{ messages }}"
    without = write(tmp_path, build(pair("general.name", 8, text("x"))))
    assert gguf.chat_template(without) is None


def test_chat_template_is_read_once_until_the_file_changes(tmp_path, monkeypatch):
    reads = []
    read = gguf.read
    monkeypatch.setattr(gguf, "read", lambda path: reads.append(path) or read(path))
    path = write(tmp_path, build(pair("tokenizer.chat_template", 8, text("{{ old }}"))))
    assert gguf.chat_template(path) == gguf.chat_template(path) == "{{ old }}"
    assert len(reads) == 1
    write(tmp_path, build(pair("tokenizer.chat_template", 8, text("{{ changed }}"))))
    assert gguf.chat_template(path) == "{{ changed }}"
    assert len(reads) == 2


def test_an_oversized_chat_template_is_returned_but_not_kept(tmp_path):
    template = "x" * (gguf.MAX_KEPT_TEMPLATE + 1)
    path = write(tmp_path, build(pair("tokenizer.chat_template", 8, text(template))))
    assert gguf.chat_template(path) == template
    stat = path.stat()
    assert gguf._kept_template(path, stat.st_size, stat.st_mtime_ns) is gguf._TOO_LONG
