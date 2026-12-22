"""Every error code a REST or MCP client can receive is in the docs error tables."""

import ast
import re
from pathlib import Path

import pytest

from kebivo.errors import _code
from kebivo.tests.test_projects import ORIGIN, make_client, write_headers

ROOT = Path(__file__).parents[2]
CODE = re.compile(r"[a-z]+(?:_[a-z]+)*")
# Call name -> index of the positional argument that holds the error code.
CODE_ARGUMENT = {
    "error_response": 1,
    "ProjectAPIError": 1,
    "GapsQueryError": 0,
    "_error": 2,
    "_fail": 2,
    "_bad": 1,
}


def rest_sources() -> set[str]:
    """All modules mounting /api/v1 routes, plus shared API error paths."""
    sources = {"kebivo/errors.py", "kebivo/feedback_guard.py"}
    for path in (ROOT / "kebivo").rglob("*.py"):
        if "tests" in path.parts or path.name == "mcp_server.py":
            continue
        source = path.read_text(encoding="utf-8")
        if "/api/v1" in source and ("APIRouter" in source or path.name == "app.py"):
            sources.add(path.relative_to(ROOT).as_posix())
    return sources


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
            elif index is not None:
                for keyword in node.keywords:
                    if keyword.arg == "code" and (code := _constant(keyword.value)):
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
        for code in re.findall(r"`([a-z0-9_]+)`", cell)
    }


def test_rest_error_codes_are_documented() -> None:
    raised = set().union(*(codes_raised(source) for source in rest_sources()))
    assert {
        "scope_required",
        "invalid_cursor",
        "project_not_found",
        "sample_data_conflict",
        "sample_destination",
    } <= raised
    missing = raised - documented_codes("docs/rest-api.md")
    assert missing == set(), f"add these codes to a docs/rest-api.md error table: {missing}"


def test_mcp_error_codes_are_documented() -> None:
    # list_open_gaps shares the gap query errors with REST, not the REST responses.
    raised = codes_raised("kebivo/mcp_server.py") | codes_raised(
        "kebivo/gaps_read.py", {"GapsQueryError"}
    )
    assert {"validation_error", "storage_busy", "invalid_cursor"} <= raised
    missing = raised - documented_codes("docs/mcp.md")
    assert missing == set(), f"add these codes to the docs/mcp.md error table: {missing}"


def test_status_fallback_codes_are_documented() -> None:
    """HTTPException statuses without a mapped message get `_code(status)`, e.g. `http_503`."""
    statuses = {405}  # Starlette's method-not-allowed response
    for source in (ROOT / "kebivo").rglob("*.py"):
        if "tests" in source.parts:
            continue
        for node in ast.walk(ast.parse(source.read_text(encoding="utf-8"))):
            if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "HTTPException":
                for keyword in node.keywords:
                    if (
                        keyword.arg == "status_code"
                        and isinstance(keyword.value, ast.Constant)
                        and isinstance(keyword.value.value, int)
                    ):
                        statuses.add(keyword.value.value)
    assert {401, 403, 404, 409, 503} <= statuses
    missing = {_code(status) for status in statuses} - documented_codes("docs/rest-api.md")
    assert missing == set(), f"add these codes to a docs/rest-api.md error table: {missing}"


@pytest.mark.parametrize("frontend_built", [False, True])
def test_fallback_responses_return_documented_codes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, frontend_built: bool
) -> None:
    index_file = ROOT / "frontend" / "dist" / "index.html"
    is_file = Path.is_file
    with monkeypatch.context() as patch:
        patch.setattr(
            Path,
            "is_file",
            lambda path: frontend_built if path == index_file else is_file(path),
        )
        client, app = make_client(tmp_path / "errors.db")
    documented = documented_codes("docs/rest-api.md")
    cases: tuple[tuple[str, str, dict[str, str], int, str], ...] = (
        ("GET", "/api/v1/feedback", {}, 405, "http_405"),
        ("GET", "/api/v1/not-implemented", {}, 404, "not_found"),
        # Signed in, with Origin but without the CSRF token.
        ("POST", "/api/v1/projects", {"Origin": ORIGIN}, 403, "forbidden"),
    )
    for method, path, headers, status, code in cases:
        response = client.request(method, path, headers=headers, json={})
        assert response.status_code == status, path
        error = response.json()["error"]
        assert error["code"] == code, path
        assert error["request_id"] == response.headers["X-Request-ID"]
        assert code in documented, code
    app.state.engine.dispose()


def test_sample_conflicts_return_documented_codes(tmp_path: Path) -> None:
    client, app = make_client(tmp_path / "sample-errors.db")
    headers = write_headers(client)
    assert client.post("/api/v1/admin/sample-data", headers=headers).status_code == 201
    destinations = client.get("/api/v1/destinations").json()["items"]
    sample_id = next(item["id"] for item in destinations if item["is_sample"])
    for path, code in (
        ("/api/v1/admin/sample-data", "sample_data_conflict"),
        (f"/api/v1/destinations/{sample_id}/test", "sample_destination"),
    ):
        response = client.post(path, headers=headers)
        assert response.status_code == 409, path
        assert response.json()["error"]["code"] == code, path
        assert code in documented_codes("docs/rest-api.md"), code
    app.state.engine.dispose()
