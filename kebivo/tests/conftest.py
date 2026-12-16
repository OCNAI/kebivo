import importlib

import pytest


def pytest_configure(config: pytest.Config) -> None:
    if not hasattr(config, "workerinput"):
        # Initialize WAL before xdist workers import the app during collection.
        importlib.import_module("kebivo.db")
