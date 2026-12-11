"""Static checks for required environment variables in docs examples."""

import runpy
from pathlib import Path

CHECK = runpy.run_path(str(Path(__file__).parents[2] / "scripts/check-doc-snippets.py"))["check"]


def test_code_env_read_needs_same_page_shell_setup(tmp_path: Path) -> None:
    page = tmp_path / "fixture.md"
    code = """```python
token = os.environ["KEBIVO_TOKEN"]
url = os.environ.get("KEBIVO_URL", "http://127.0.0.1:8000")
```
```ts
const token = process.env.KEBIVO_READ_TOKEN!;
const url = process.env.KEBIVO_URL ?? "http://127.0.0.1:8000";
```
"""
    page.write_text(code)
    assert CHECK(page, base=tmp_path) == [
        "fixture.md:2: KEBIVO_TOKEN is read in code but not set in a shell block on this page",
        "fixture.md:6: KEBIVO_READ_TOKEN is read in code but not set in a shell block on this page",
    ]

    page.write_text(
        "```sh\n"
        "read -rsp 'Project token: ' KEBIVO_TOKEN\n"
        "read -rsp 'Read token: ' KEBIVO_READ_TOKEN\n"
        "```\n" + code
    )
    assert CHECK(page, base=tmp_path) == [
        "fixture.md:6: KEBIVO_TOKEN is read in code but not set in a shell block on this page",
        "fixture.md:10: KEBIVO_READ_TOKEN is read in code but not set in a shell block "
        "on this page",
    ]

    page.write_text(
        "```sh\n"
        "read -rsp 'Project token: ' KEBIVO_TOKEN; export KEBIVO_TOKEN\n"
        "read -rsp 'Read token: ' KEBIVO_READ_TOKEN; export KEBIVO_READ_TOKEN\n"
        "```\n" + code
    )
    assert CHECK(page, base=tmp_path) == []


def test_unclosed_python_fence_is_checked(tmp_path: Path) -> None:
    page = tmp_path / "fixture.md"
    page.write_text('```python\ntoken = os.environ["KEBIVO_TOKEN"]\n')
    assert CHECK(page, base=tmp_path) == [
        "fixture.md:2: KEBIVO_TOKEN is read in code but not set in a shell block on this page"
    ]
