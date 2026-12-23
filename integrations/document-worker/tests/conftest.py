from __future__ import annotations

import sys
from pathlib import Path

import pytest

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import fixture_factory  # noqa: E402


@pytest.fixture(scope="session")
def fixtures_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("document_worker_fixtures")
    fixture_factory.build_all_fixtures(root)
    return root


@pytest.fixture()
def fixtures(fixtures_dir: Path) -> dict[str, Path]:
    return {path.name: path for path in fixtures_dir.iterdir() if path.is_file()}
