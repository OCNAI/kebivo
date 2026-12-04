"""Every error code a REST or MCP client can receive is in the docs error tables."""

import ast
import re
from pathlib import Path

ROOT = Path(__file__).parents[2]
CODE = re.compile(r"[a-z]+(?:_[a-z]+)*")
# Call name -> index of the positional argument that holds the error code.
CODE_ARGUMENT = {"error_response": 1, "ProjectAPIError": 1, "GapsQueryError": 0}

REST_SOURCES = (
    "kebivo/errors.py",
    "kebivo/feedback/routes.py",
    "kebivo/gaps_read.py",
    "kebivo/projects.py",
)

# Codes the source can produce that a REST integration does not see, with the reason.
REST_INTERNAL = {
    "forbidden": "403 fallback for admin Origin and CSRF checks; project tokens get "
    "scope_required or corrections_disabled",
    "not_found": "404 fallback for an unknown URL",
    "conflict": "409 fallback; every 409 these routes raise has a specific code",
}


def _constant(node: ast.AST | None) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        if CODE.fullmatch(node.value):
            return node.value
    return None


def codes_raised(source: str, calls: set[str] | None = None) -> set[str]:
    """Error codes in `"code": ...` literals, error constructors and errors.py code maps.

    With `calls`, only codes passed to those constructors.
    """
    codes: set[str] = set()
    tree = ast.parse((ROOT / source).read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Dict) and calls is None:
            keys = [_constant(key) for key in node.keys]
            if "field" in keys:
                continue  # a details.fields entry: a field-level code, not an error code
            for key, value in zip(keys, node.values, strict=True):
                if key == "code" and (code := _constant(value)):
                    codes.add(code)
        elif isinstance(node, ast.Call):
            name = getattr(node.func, "id", getattr(node.func, "attr", None))
            index = CODE_ARGUMENT.get(name or "")
            if calls is not None and name not in calls:
                continue
            if index is not None and len(node.args) > index:
                if code := _constant(node.args[index]):
                    codes.add(code)
    if source == "kebivo/errors.py":
        # Message-to-code and status-to-code maps: every dict value is a code.
        for node in ast.walk(tree):
            if isinstance(node, ast.Dict):
                codes.update(code for value in node.values if (code := _constant(value)))
    return codes


def documented_codes(doc: str) -> set[str]:
    """Backticked codes in the first two columns of any table row."""
    text = (ROOT / doc).read_text(encoding="utf-8")
    return {
        code
        for line in text.splitlines()
        if line.startswith("| ")
        for cell in line.split("|")[1:3]
        for code in re.findall(r"`([a-z_]+)`", cell)
    }


def test_rest_error_codes_are_documented() -> None:
    raised = set().union(*(codes_raised(source) for source in REST_SOURCES))
    assert {"scope_required", "invalid_cursor", "project_not_found"} <= raised
    assert set(REST_INTERNAL) <= raised, "stale REST_INTERNAL entry"
    missing = raised - set(REST_INTERNAL) - documented_codes("docs/rest-api.md")
    assert missing == set(), f"add these codes to a docs/rest-api.md error table: {missing}"


def test_mcp_error_codes_are_documented() -> None:
    # list_open_gaps shares the gap query errors with REST, not the REST responses.
    raised = codes_raised("kebivo/mcp_server.py") | codes_raised(
        "kebivo/gaps_read.py", {"GapsQueryError"}
    )
    assert {"validation_error", "storage_busy", "invalid_cursor"} <= raised
    missing = raised - documented_codes("docs/mcp.md")
    assert missing == set(), f"add these codes to the docs/mcp.md error table: {missing}"
