"""Every environment key the app reads is in the self-hosting settings tables."""

import ast
import re
from pathlib import Path

ROOT = Path(__file__).parents[2]
ENV_KEY = re.compile(r"[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+")


def keys_read(source: Path) -> set[str]:
    tree = ast.parse(source.read_text(encoding="utf-8"))

    def values_get(node: ast.AST) -> bool:
        return (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id == "values"
            and node.func.attr == "get"
        )

    helpers: set[str] = set()
    functions = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)]
    for _ in functions:
        for function in functions:
            if not function.args.args:
                continue
            parameter = function.args.args[0].arg
            if any(
                isinstance(call, ast.Call)
                and call.args
                and isinstance(call.args[0], ast.Name)
                and call.args[0].id == parameter
                and (
                    values_get(call) or isinstance(call.func, ast.Name) and call.func.id in helpers
                )
                for call in ast.walk(function)
            ):
                helpers.add(function.name)

    read: set[str] = set()
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and node.args
            and (values_get(node) or isinstance(node.func, ast.Name) and node.func.id in helpers)
        ):
            key = node.args[0]
        elif isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name):
            if node.value.id != "values":
                continue
            key = node.slice
        elif isinstance(node, ast.Compare) and isinstance(node.left, ast.Constant):
            if not any(
                isinstance(op, ast.In) and isinstance(right, ast.Name) and right.id == "values"
                for op, right in zip(node.ops, node.comparators, strict=True)
            ):
                continue
            key = node.left
        else:
            continue
        if (
            isinstance(key, ast.Constant)
            and isinstance(key.value, str)
            and ENV_KEY.fullmatch(key.value)
        ):
            read.add(key.value)
    return read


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


def test_key_like_literal_is_not_a_setting_read(tmp_path: Path) -> None:
    source = tmp_path / "settings.py"
    source.write_text(
        'STALE_NAME = "MCP_ENABLED"\ndef read(values):\n    return values.get("APP_ENV")\n'
    )
    assert keys_read(source) == {"APP_ENV"}
