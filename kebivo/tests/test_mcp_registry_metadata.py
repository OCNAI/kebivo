"""Keep server.json consistent with the image and the package version."""

import json
import re
import tomllib
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
SERVER = json.loads((ROOT / "server.json").read_text())


def test_oci_label_matches_server_name() -> None:
    dockerfile = (ROOT / "Dockerfile").read_text()
    labels = re.findall(r'io\.modelcontextprotocol\.server\.name="([^"]+)"', dockerfile)
    assert labels == [SERVER["name"]]


def test_namespace_keeps_github_owner_case() -> None:
    # The registry grants io.github.OWNER/* using the GitHub owner's exact case.
    owner = urlsplit(SERVER["repository"]["url"]).path.split("/")[1]
    assert SERVER["name"].startswith(f"io.github.{owner}/")


def test_versions_match_pyproject() -> None:
    version = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
    (package,) = SERVER["packages"]
    assert SERVER["version"] == version
    assert package["registryType"] == "oci"
    assert package["identifier"].endswith(f":{version}")
    assert len(SERVER["description"]) <= 100
    assert SERVER["websiteUrl"] == "https://kebivo.com"


def test_sdk_frontend_and_example_versions_match_pyproject() -> None:
    version = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["version"]
    sdk_python = tomllib.loads((ROOT / "sdk/python/pyproject.toml").read_text())["project"]
    assert sdk_python["version"] == version, "sdk/python/pyproject.toml"
    for path in ("sdk/typescript/package.json", "frontend/package.json"):
        assert json.loads((ROOT / path).read_text())["version"] == version, path
    lock = json.loads((ROOT / "frontend/package-lock.json").read_text())
    assert lock["version"] == version, "frontend/package-lock.json"
    assert lock["packages"][""]["version"] == version, "frontend/package-lock.json packages['']"
    langchain = (ROOT / "examples/frameworks/langchain/README.md").read_text()
    assert re.findall(r"run `ghcr\.io/ocnai/kebivo:([0-9.]+)`", langchain) == [version]
    docs_index = (ROOT / "docs/index.md").read_text()
    # The docs home page names the current release and links its notes.
    assert re.findall(r"\*\*New in ([0-9.]+):\*\*", docs_index) == [version], "docs/index.md"
    assert re.findall(r"/releases/tag/v([0-9.]+)\)", docs_index) == [version], "docs/index.md"


def test_package_runs_the_documented_container() -> None:
    (package,) = SERVER["packages"]
    assert package.get("environmentVariables", []) == []
    transport = package["transport"]
    url = urlsplit(transport["url"])
    assert transport["type"] == "streamable-http"
    assert (url.hostname, url.path) == ("127.0.0.1", "/mcp")
    assert f"127.0.0.1:{url.port}:8000" in [arg["value"] for arg in package["runtimeArguments"]]
    (header,) = transport["headers"]
    assert header["name"] == "Authorization" and header["isSecret"]
