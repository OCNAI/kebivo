"""Fail if a shell example in the docs would break when pasted.

For each fenced sh/bash block in README.md and docs/**/*.md:
- every $KEBIVO_* variable must be assigned earlier on the same page, or be in
  SET_ELSEWHERE (and actually assigned on the page named there);
- every curl that passes -s/--silent must also pass -f/--fail, so an HTTP error
  is not swallowed.
- required KEBIVO_* reads in Python and TypeScript blocks must be set in a
  shell block on the same page.
"""

import re
import sys
from pathlib import Path

root = Path(__file__).resolve().parent.parent

# Variables a reader sets once in the quickstart and reuses on other pages.
SET_ELSEWHERE = {"KEBIVO_TOKEN": "docs/quickstart.md"}

FENCE = re.compile(r"^\s*```+\s*([\w-]*)")
SHELL = {"sh", "bash", "shell", "console"}
PYTHON = {"python", "py"}
TYPESCRIPT = {"typescript", "ts"}
USE = re.compile(r"\$\{?(KEBIVO_[A-Z0-9_]+)")
PY_ENV = re.compile(r"""\bos\.environ\s*\[\s*['"](KEBIVO_[A-Z0-9_]+)['"]\s*\]""")
PY_GET = re.compile(r"""\bos\.(?:environ\.get|getenv)\(\s*['"](KEBIVO_[A-Z0-9_]+)['"]\s*\)""")
TS_ENV = re.compile(
    r"""\bprocess\.env(?:\.\s*(KEBIVO_[A-Z0-9_]+)|\[\s*['"](KEBIVO_[A-Z0-9_]+)['"]\s*\])"""
)
ASSIGN = re.compile(
    r"(?:^|[\s;&|(])(?:export\s+|local\s+|readonly\s+)?(KEBIVO_[A-Z0-9_]+)="
    r"|\bread\b[^;&|\n]*?\s(KEBIVO_[A-Z0-9_]+)\b"
    r"|\bfor\s+(KEBIVO_[A-Z0-9_]+)\s+in\b"
)
EXPORT = re.compile(r"(?:^|[;&|])\s*export\s+(KEBIVO_[A-Z0-9_]+)\b")
INLINE_ENV = re.compile(r"(?:^|[;&|])\s*(KEBIVO_[A-Z0-9_]+)=\S+\s+(?:python(?:3)?|node)\b")
CURL = re.compile(r"""\bcurl((?:\s+(?:'[^']*'|"[^"]*"|[^\s|;&)'"]+))*)""")


def shell_blocks(text: str):
    """Yield (line number, logical command) for shell fences, joining `\\` continuations."""
    lang = None
    pending, start = "", 0
    for number, line in enumerate(text.splitlines(), 1):
        fence = FENCE.match(line)
        if fence:
            lang = None if lang is not None else fence.group(1).lower()
            pending = ""
            continue
        if lang not in SHELL:
            continue
        if not pending:
            start = number
        if line.rstrip().endswith("\\"):
            pending += line.rstrip()[:-1] + " "
            continue
        yield start, pending + line
        pending = ""


def assigned(line: str) -> set[str]:
    return {name for match in ASSIGN.finditer(line) for name in match.groups() if name}


def exported(line: str) -> set[str]:
    return set(EXPORT.findall(line)) | set(INLINE_ENV.findall(line))


def code_env_reads(text: str):
    """Yield required environment reads and their lines in fenced code blocks."""
    lang = None
    lines: list[str] = []
    start = 0
    # The final sentinel also checks a code fence left open at EOF.
    for number, line in enumerate([*text.splitlines(), "```"], 1):
        fence = FENCE.match(line)
        if fence:
            if lang in PYTHON | TYPESCRIPT:
                body = "\n".join(lines)
                patterns = (PY_ENV, PY_GET) if lang in PYTHON else (TS_ENV,)
                for pattern in patterns:
                    for match in pattern.finditer(body):
                        if lang in TYPESCRIPT and body[match.end() :].lstrip().startswith(
                            ("??", "||")
                        ):
                            continue
                        yield (
                            start + body.count("\n", 0, match.start()),
                            next(name for name in match.groups() if name),
                        )
            lang = fence.group(1).lower() if lang is None else None
            lines = []
            start = number + 1
        elif lang is not None:
            lines.append(line)


def silent_without_fail(args: str) -> bool:
    flags = re.findall(r"(?:^|\s)(-[A-Za-z]+|--[\w-]+)", re.sub(r"'[^']*'|\"[^\"]*\"", "", args))
    short = "".join(f[1:] for f in flags if not f.startswith("--"))
    silent = "s" in short or "--silent" in flags
    fail = "f" in short or "--fail" in flags or "--fail-with-body" in flags
    return silent and not fail


def check(path: Path, *, base: Path = root) -> list[str]:
    rel = path.relative_to(base).as_posix()
    page = path.read_text()
    shell = [line for _, line in shell_blocks(page) if not line.lstrip().startswith("#")]
    shell_set = {name for line in shell for name in exported(line)} & {
        name for line in shell for name in assigned(line)
    }
    known: set[str] = set()
    problems = []
    for number, name in code_env_reads(page):
        if name not in shell_set:
            problems.append(
                f"{rel}:{number}: {name} is read in code but not set in a shell block on this page"
            )
    for number, line in shell_blocks(page):
        for name in dict.fromkeys(USE.findall(line)):
            if name in known:
                continue
            if name in SET_ELSEWHERE and SET_ELSEWHERE[name] != rel:
                continue
            problems.append(f"{rel}:{number}: ${name} is not set earlier on this page")
        known |= assigned(line)
        for match in CURL.finditer(line):
            if silent_without_fail(match.group(1)):
                problems.append(
                    f"{rel}:{number}: curl -s without -f hides HTTP errors; use curl -fsS"
                )
    return problems


def main() -> None:
    pages = [root / "README.md", *sorted((root / "docs").rglob("*.md"))]
    problems = [p for page in pages for p in check(page)]
    for name, page in SET_ELSEWHERE.items():
        if not any(name in assigned(line) for _, line in shell_blocks((root / page).read_text())):
            problems.append(
                f"{page}: SET_ELSEWHERE says it sets ${name}, but no shell example does"
            )
    if problems:
        sys.exit("Doc snippet problems:\n" + "\n".join(problems))
    print(f"Doc snippets ok ({len(pages)} pages)")


if __name__ == "__main__":
    main()
