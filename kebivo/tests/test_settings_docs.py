"""Every environment key the app reads is in the self-hosting settings tables."""

import ast
import re
from pathlib import Path

ROOT = Path(__file__).parents[2]
ENV_KEY = re.compile(r"[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+")


def keys_read(source: Path) -> set[str]:
    return {
        node.value
        for node in ast.walk(ast.parse(source.read_text(encoding="utf-8")))
        if isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and ENV_KEY.fullmatch(node.value)
    }


def documented_keys(text: str) -> set[str]:
    section = text.split("\n## Configuration\n", 1)[1].split("\n## ", 1)[0]
    return {
        key
        for line in section.splitlines()
        if line.startswith("| `")
        for key in re.findall(r"`([^`]+)`", line.split("|")[1])
    }


def test_every_settings_key_is_documented() -> None:
    read = keys_read(ROOT / "kebivo/settings.py") | keys_read(ROOT / "kebivo/first_run.py")
    assert {"SECRET_KEY", "KEBIVO_SECRETS_FILE", "AUDIT_RETENTION_DAYS"} <= read
    documented = documented_keys((ROOT / "docs/self-hosting.md").read_text(encoding="utf-8"))
    assert read - documented == set()


def test_documented_settings_are_still_read() -> None:
    read = keys_read(ROOT / "kebivo/settings.py") | keys_read(ROOT / "kebivo/first_run.py")
    documented = documented_keys((ROOT / "docs/self-hosting.md").read_text(encoding="utf-8"))
    assert documented - read - {"LLM_API_KEY_*"} == {"APP_BIND_ADDRESS", "APP_PORT"}
