#!/usr/bin/env python3
"""Tests that the release tag must match the version the bundled PWA shows (R55-S02)."""
from __future__ import annotations

import importlib.util
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
IDENTITY_PATH = ROOT / "scripts" / "release_identity.py"
WORKFLOW_PATH = ROOT / ".github" / "workflows" / "release.yml"


def load_identity_module():
    specification = importlib.util.spec_from_file_location("release_identity_web_version", IDENTITY_PATH)
    if specification is None or specification.loader is None:
        raise RuntimeError("cannot load release_identity.py")
    module = importlib.util.module_from_spec(specification)
    sys.modules[specification.name] = module
    specification.loader.exec_module(module)
    return module


def landing_html(version: str) -> str:
    return (
        "<!doctype html>\n<html lang=\"en\">\n<head>\n"
        f"  <meta name=\"pomodorough-version\" content=\"{version}\">\n"
        "</head>\n<body></body>\n</html>\n"
    )


def app_html(meta_version: str, text_version: str) -> str:
    return (
        "<!doctype html>\n<html lang=\"en\">\n<head>\n"
        f"  <meta name=\"pomodorough-version\" content=\"{meta_version}\">\n"
        "</head>\n<body>\n"
        f"        <p id=\"appVersion\" class=\"app-version\">Version {text_version}</p>\n"
        "</body>\n</html>\n"
    )


class WebTree:
    """A minimal server tree with the four places that name the PWA version."""

    def __init__(self, directory: Path, version: str):
        self.root = directory
        (directory / "web").mkdir()
        self.write(package=version, landing=version, app_meta=version, app_text=version)

    def write(self, package: str, landing: str, app_meta: str, app_text: str) -> None:
        package_json = {"name": "pomodorough-server-web", "version": package, "private": True}
        (self.root / "package.json").write_text(json.dumps(package_json, indent=2) + "\n", encoding="utf-8")
        (self.root / "web" / "index.html").write_text(landing_html(landing), encoding="utf-8")
        (self.root / "web" / "app.html").write_text(app_html(app_meta, app_text), encoding="utf-8")


class ReleaseWebVersionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.identity = load_identity_module()

    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.tree = WebTree(Path(self.directory.name), "0.57.0")

    def assert_refused(self, tag: str, *fragments: str) -> None:
        with self.assertRaises(ValueError) as raised:
            self.identity.validate_web_version(tag, self.tree.root)
        for fragment in fragments:
            self.assertIn(fragment, str(raised.exception))

    def test_matching_tag_passes_and_returns_the_version(self) -> None:
        self.assertEqual(self.identity.validate_web_version("v0.57.0", self.tree.root), "0.57.0")

    def test_tag_ahead_of_an_unbumped_tree_is_refused_naming_every_source(self) -> None:
        self.tree.write(package="0.56.2", landing="0.56.2", app_meta="0.56.2", app_text="0.56.2")
        self.assert_refused(
            "v0.57.0",
            "release tag v0.57.0 needs web version 0.57.0",
            "package.json version is '0.56.2'",
            "web/index.html pomodorough-version meta is '0.56.2'",
            "web/app.html pomodorough-version meta is '0.56.2'",
            "web/app.html appVersion text is '0.56.2'",
        )

    def test_each_source_alone_is_checked(self) -> None:
        cases = {
            "package.json version": dict(package="0.56.2", landing="0.57.0", app_meta="0.57.0", app_text="0.57.0"),
            "web/index.html pomodorough-version meta": dict(package="0.57.0", landing="0.56.2", app_meta="0.57.0", app_text="0.57.0"),
            "web/app.html pomodorough-version meta": dict(package="0.57.0", landing="0.57.0", app_meta="0.56.2", app_text="0.57.0"),
            "web/app.html appVersion text": dict(package="0.57.0", landing="0.57.0", app_meta="0.57.0", app_text="0.56.2"),
        }
        for source, versions in cases.items():
            with self.subTest(source=source):
                self.tree.write(**versions)
                with self.assertRaises(ValueError) as raised:
                    self.identity.validate_web_version("v0.57.0", self.tree.root)
                message = str(raised.exception)
                self.assertIn(f"{source} is '0.56.2'", message)
                self.assertEqual(message.count(" is '"), 1, message)

    def test_prerelease_and_build_tags_compare_the_whole_version(self) -> None:
        for tag in ("v0.57.0-rc.1", "v0.57.0+build.7", "v0.57.0-rc.1+build.7"):
            with self.subTest(tag=tag):
                version = tag[1:]
                self.tree.write(package=version, landing=version, app_meta=version, app_text=version)
                self.assertEqual(self.identity.validate_web_version(tag, self.tree.root), version)
                self.assert_refused("v0.57.0", f"package.json version is '{version}'")
        self.tree.write(package="0.57.0", landing="0.57.0", app_meta="0.57.0", app_text="0.57.0")
        self.assert_refused("v0.57.0-rc.1", "needs web version 0.57.0-rc.1")

    def test_invalid_tag_is_refused_before_reading_the_tree(self) -> None:
        self.assert_refused("0.57.0", "v-prefixed SemVer")

    def test_missing_or_repeated_markers_fail_closed(self) -> None:
        app = self.tree.root / "web" / "app.html"
        original = app.read_text(encoding="utf-8")
        app.write_text(original.replace('name="pomodorough-version"', 'name="other-version"'), encoding="utf-8")
        self.assert_refused("v0.57.0", "app.html must carry exactly one", "found 0")
        app.write_text(original.replace("</body>", original[original.index("        <p"):original.index("</body>")] + "</body>"), encoding="utf-8")
        self.assert_refused("v0.57.0", "app.html must carry exactly one", "found 2")
        (self.tree.root / "package.json").write_text('{"name": "x"}\n', encoding="utf-8")
        self.assert_refused("v0.57.0", "package.json must carry a string version")

    def test_command_line_exit_status_and_message(self) -> None:
        command = [sys.executable, str(IDENTITY_PATH), "validate-web-version", "--root", str(self.tree.root)]
        passed = subprocess.run([*command, "--tag", "v0.57.0"], check=False, capture_output=True, text=True)
        self.assertEqual((passed.returncode, passed.stdout, passed.stderr), (0, "0.57.0\n", ""))
        failed = subprocess.run([*command, "--tag", "v0.58.0"], check=False, capture_output=True, text=True)
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("release identity validation failed: release tag v0.58.0 needs web version 0.58.0", failed.stderr)

    def test_repository_tree_agrees_with_itself(self) -> None:
        version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
        self.assertEqual(self.identity.validate_web_version(f"v{version}", ROOT), version)

    def test_preflight_runs_the_check_on_the_pushed_tag(self) -> None:
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        preflight = re.search(r"^  preflight:\n(.*?)(?=^  [A-Za-z0-9_-]+:\n)", workflow, re.MULTILINE | re.DOTALL)
        self.assertIsNotNone(preflight)
        self.assertIn(
            '      - name: Validate tag-bound web version\n'
            '        run: python3 scripts/release_identity.py validate-web-version --tag "$GITHUB_REF_NAME"\n',
            preflight.group(1),
        )


if __name__ == "__main__":
    unittest.main()
