"""The REST Python example retries connection resets, not only URLError and timeouts."""

import http.client
import importlib.util
import io
import json
import urllib.request
from pathlib import Path
from typing import Any

import pytest

EXAMPLE = Path(__file__).resolve().parents[2] / "examples" / "rest_python.py"


def _example() -> Any:
    spec = importlib.util.spec_from_file_location("rest_python_example", EXAMPLE)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _Accepted(io.BytesIO):
    status = 202
    headers: dict[str, str] = {}

    def __enter__(self) -> "_Accepted":
        return self

    def __exit__(self, *_: object) -> None:
        return None


def test_connection_resets_are_retried_with_the_same_key(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    example = _example()
    failures: list[BaseException] = [
        ConnectionResetError(104, "Connection reset by peer"),
        http.client.RemoteDisconnected("Remote end closed connection without response"),
    ]
    keys: list[str | None] = []

    def urlopen(request: urllib.request.Request, timeout: float) -> _Accepted:
        keys.append(request.get_header("Idempotency-key"))
        if failures:
            raise failures.pop(0)
        return _Accepted(b'{"event_id": "evt_1", "status": "accepted"}')

    monkeypatch.setattr(example.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(example.time, "sleep", lambda _: None)

    assert example.submit("http://kebivo.test", "token", {}, "key-1", attempts=4) == 0
    assert keys == ["key-1"] * 3
    assert json.loads(capsys.readouterr().out)["event_id"] == "evt_1"


def test_connection_resets_exhaust_retries_without_a_traceback(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    example = _example()

    def urlopen(request: urllib.request.Request, timeout: float) -> _Accepted:
        raise ConnectionResetError(104, "Connection reset by peer")

    monkeypatch.setattr(example.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(example.time, "sleep", lambda _: None)

    assert example.submit("http://kebivo.test", "token", {}, "key-1", attempts=2) == 1
    assert json.loads(capsys.readouterr().out)["http_status"] is None


def test_default_attempts_wait_long_enough_for_a_container_restart(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    example = _example()
    sleeps: list[float] = []

    def urlopen(request: urllib.request.Request, timeout: float) -> _Accepted:
        raise ConnectionResetError(104, "Connection reset by peer")

    monkeypatch.setattr(example.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(example.time, "sleep", sleeps.append)
    monkeypatch.setattr("sys.argv", ["rest_python.py"])
    monkeypatch.setenv("KEBIVO_TOKEN", "token")

    with pytest.raises(SystemExit) as exit_info:
        example.main()

    assert exit_info.value.code == 1
    assert sleeps == [1, 2, 4, 8, 16]
    assert json.loads(capsys.readouterr().out)["http_status"] is None


def test_non_json_success_answer_fails_without_a_traceback(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    example = _example()

    def urlopen(request: urllib.request.Request, timeout: float) -> _Accepted:
        return _Accepted(b"<html>proxy login</html>")

    monkeypatch.setattr(example.urllib.request, "urlopen", urlopen)

    assert example.submit("http://kebivo.test", "token", {}, "key-1", attempts=2) == 1
    out = json.loads(capsys.readouterr().out)
    assert out == {"http_status": 202, "body": "<html>proxy login</html>"}
