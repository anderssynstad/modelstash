"""Reads the metadata block of a GGUF file. The file is untrusted, so every length is bounded."""

import functools
import math
import struct
from pathlib import Path

MAX_PAIRS = 10_000
MAX_ELEMENTS = 10_000_000
MAX_TEXT = 1 << 20  # longest string returned; chat templates are a few kB
MAX_METADATA = 256 << 20
MAX_KEPT_TEMPLATE = 64 << 10  # longest chat template held in memory between requests
SAMPLE = 5

_SCALARS = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}
_NAMES = dict(enumerate(
    ("uint8", "int8", "uint16", "int16", "uint32", "int32", "float32", "bool", "string", "array", "uint64", "int64", "float64")
))
_STRING, _ARRAY = 8, 9
_TOO_LONG = object()


class _Reader:
    def __init__(self, f):
        self._f = f
        self._used = 0

    def _count(self, n: int) -> None:
        self._used += n
        if self._used > MAX_METADATA:
            raise ValueError("the metadata is implausibly large")

    def take(self, n: int) -> bytes:
        self._count(n)
        data = self._f.read(n)
        if len(data) != n:
            raise ValueError("the file ends inside the metadata")
        return data

    def skip(self, n: int) -> None:
        self._count(n)
        self._f.seek(n, 1)

    def number(self, fmt: str):
        value = struct.unpack(fmt, self.take(struct.calcsize(fmt)))[0]
        if isinstance(value, float) and not math.isfinite(value):
            return str(value)  # JSON has no NaN or Infinity
        return value

    def text(self) -> str:
        length = self.number("<Q")
        text = self.take(min(length, MAX_TEXT)).decode("utf-8", "replace")
        if length > MAX_TEXT:
            self.skip(length - MAX_TEXT)
            text += f" [cut, {length} bytes in total]"
        return text

    def value(self, kind: int, depth: int = 0):
        if kind in _SCALARS:
            return self.number(_SCALARS[kind])
        if kind == _STRING:
            return self.text()
        if kind == _ARRAY and depth < 4:
            inner, count = self.number("<I"), self.number("<Q")
            if count > MAX_ELEMENTS:
                raise ValueError("an array is implausibly long")
            sample = [self.value(inner, depth + 1) for _ in range(min(count, SAMPLE))]
            rest = count - len(sample)
            if inner in _SCALARS:
                self.skip(rest * struct.calcsize(_SCALARS[inner]))
            else:
                for _ in range(rest):
                    self.value(inner, depth + 1)
            return {"count": count, "of": _NAMES.get(inner, str(inner)), "sample": sample}
        raise ValueError(f"unknown value type {kind}")


def chat_template(path: Path) -> str | None:
    # Reading walks the whole vocabulary, so the answer is kept until the file changes.
    stat = path.stat()
    template = _kept_template(path, stat.st_size, stat.st_mtime_ns)
    return _read_template(path) if template is _TOO_LONG else template


def _read_template(path: Path) -> str | None:
    for entry in read(path)["metadata"]:
        if entry["key"] == "tokenizer.chat_template" and isinstance(entry["value"], str):
            return entry["value"]
    return None


@functools.lru_cache(maxsize=512)
def _kept_template(path: Path, size: int, modified: int) -> object:
    # A hostile file can carry a megabyte here; such a template is read again each time, not kept.
    template = _read_template(path)
    return _TOO_LONG if template and len(template) > MAX_KEPT_TEMPLATE else template


def read(path: Path) -> dict:
    with open(path, "rb", buffering=1 << 20) as f:
        reader = _Reader(f)
        if reader.take(4) != b"GGUF":
            raise ValueError("not a GGUF file")
        version = reader.number("<I")
        if version not in (2, 3):
            raise ValueError(f"unsupported GGUF version {version}")
        tensors, pairs = reader.number("<Q"), reader.number("<Q")
        if pairs > MAX_PAIRS:
            raise ValueError("the metadata has implausibly many entries")
        metadata = []
        for _ in range(pairs):
            key, kind = reader.text(), reader.number("<I")
            metadata.append({"key": key, "type": _NAMES.get(kind, str(kind)), "value": reader.value(kind)})
    return {"version": version, "tensors": tensors, "metadata": metadata}
