#!/usr/bin/env python3
"""Verify that every @rpath dependency in an archived .app bundle resolves via LC_RPATH.

Catches native macOS / iOS runpath mismatches (e.g. XcodeGen emitting iOS-only
@executable_path/Frameworks for a macOS bundle whose frameworks live under
Contents/Frameworks) before distributing an unlaunchable binary.
"""

from __future__ import annotations

import os
import plistlib
import re
import subprocess
import sys
from pathlib import Path


def run_otool(flag: str, binary: Path) -> str:
    proc = subprocess.run(
        ["otool", flag, str(binary)],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"otool {flag} failed for {binary}: {proc.stderr.strip()}")
    return proc.stdout


def parse_install_names(binary: Path) -> set[str]:
    out = run_otool("-D", binary)
    names: set[str] = set()
    for line in out.splitlines():
        s = line.strip()
        if not s or s.endswith(":"):
            continue
        names.add(s)
    return names


def parse_rpath_deps(binary: Path) -> list[str]:
    out = run_otool("-L", binary)
    self_ids = parse_install_names(binary)
    deps: list[str] = []
    for line in out.splitlines():
        if not line.startswith("\t"):
            continue
        path = line.strip().split(" (", 1)[0]
        if path.startswith("@rpath/") and path not in self_ids:
            if path not in deps:
                deps.append(path)
    return deps


def parse_rpaths(binary: Path) -> list[str]:
    out = run_otool("-l", binary)
    rpaths: list[str] = []
    in_rpath = False
    for line in out.splitlines():
        stripped = line.strip()
        if stripped == "cmd LC_RPATH":
            in_rpath = True
            continue
        if in_rpath:
            m = re.match(r"path\s+(.+?)\s+\(offset\s+\d+\)$", stripped)
            if m:
                rp = m.group(1)
                if rp not in rpaths:
                    rpaths.append(rp)
                in_rpath = False
            elif stripped.startswith("Load command "):
                in_rpath = False
    return rpaths


def expand_rpath(rpath: str, exec_dir: Path, loader_dir: Path) -> Path | None:
    if rpath == "@executable_path" or rpath.startswith("@executable_path/"):
        rel = rpath[len("@executable_path"):].lstrip("/")
        return Path(os.path.normpath(str(exec_dir / rel)))
    if rpath == "@loader_path" or rpath.startswith("@loader_path/"):
        rel = rpath[len("@loader_path"):].lstrip("/")
        return Path(os.path.normpath(str(loader_dir / rel)))
    if rpath.startswith("/"):
        return Path(os.path.normpath(rpath))
    return None


def bundle_executable(bundle_dir: Path) -> Path:
    mac_info = bundle_dir / "Contents" / "Info.plist"
    ios_info = bundle_dir / "Info.plist"
    if mac_info.is_file():
        info_path = mac_info
        exec_dir = bundle_dir / "Contents" / "MacOS"
    elif ios_info.is_file():
        info_path = ios_info
        exec_dir = bundle_dir
    else:
        raise RuntimeError(f"No Info.plist found in {bundle_dir}")
    with info_path.open("rb") as f:
        info = plistlib.load(f)
    exe_name = info.get("CFBundleExecutable")
    if not exe_name:
        raise RuntimeError(f"CFBundleExecutable missing in {info_path}")
    exe_path = exec_dir / exe_name
    if not exe_path.is_file():
        raise RuntimeError(f"Executable not found: {exe_path}")
    return exe_path


def framework_binaries(frameworks_dir: Path) -> list[Path]:
    if not frameworks_dir.is_dir():
        return []
    bins: list[Path] = []
    for entry in sorted(frameworks_dir.iterdir()):
        if entry.suffix == ".dylib" and entry.is_file():
            bins.append(entry)
        elif entry.suffix == ".framework" and entry.is_dir():
            name = entry.stem
            candidates = [
                entry / "Versions" / "Current" / name,
                entry / name,
            ]
            for c in candidates:
                if c.is_file():
                    bins.append(c)
                    break
    return bins


def verify_binary(
    binary: Path,
    exec_dir: Path,
    inherited_rpaths: list[str] | None = None,
) -> tuple[list[str], int]:
    deps = parse_rpath_deps(binary)
    rpaths = parse_rpaths(binary)
    search_rpaths = list(rpaths)
    if inherited_rpaths:
        for rp in inherited_rpaths:
            if rp not in search_rpaths:
                search_rpaths.append(rp)

    errors: list[str] = []
    loader_dir = binary.parent
    for dep in deps:
        rel = dep[len("@rpath/"):]
        tried: list[str] = []
        found = False
        for rp in search_rpaths:
            base = expand_rpath(rp, exec_dir, loader_dir)
            if base is None:
                continue
            candidate = base / rel
            tried.append(str(candidate))
            if candidate.is_file():
                found = True
                break
        if not found:
            errors.append(
                f"{binary}: unresolved {dep}\n"
                f"  LC_RPATH={search_rpaths or ['<none>']}\n"
                f"  tried={tried or ['<none>']}"
            )
    return errors, len(deps)


def verify_app(app_path: Path) -> int:
    is_mac = (app_path / "Contents" / "Info.plist").is_file()
    main_exec = bundle_executable(app_path)
    main_exec_dir = main_exec.parent
    main_rpaths = [p.replace("@loader_path", "@executable_path") for p in parse_rpaths(main_exec)]

    errors: list[str] = []
    checked_bins = 0
    checked_deps = 0

    # 1. Main app executable
    errs, nd = verify_binary(main_exec, main_exec_dir)
    errors.extend(errs)
    checked_bins += 1
    checked_deps += nd

    # 2. Embedded frameworks/dylibs in main app (inherit host @executable_path + host rpaths)
    fw_dir = app_path / "Contents" / "Frameworks" if is_mac else app_path / "Frameworks"
    for fw_bin in framework_binaries(fw_dir):
        errs, nd = verify_binary(fw_bin, main_exec_dir, inherited_rpaths=main_rpaths)
        errors.extend(errs)
        checked_bins += 1
        checked_deps += nd

    # 3. Embedded app extensions (.appex)
    plugins_dir = app_path / "Contents" / "PlugIns" if is_mac else app_path / "PlugIns"
    if plugins_dir.is_dir():
        for ext in sorted(plugins_dir.glob("*.appex")):
            ext_info_path = ext / "Contents" / "Info.plist" if is_mac else ext / "Info.plist"
            if ext_info_path.is_file():
                with ext_info_path.open("rb") as f:
                    ext_info = plistlib.load(f)
                ns_ext = ext_info.get("NSExtension")
                if isinstance(ns_ext, dict) and ns_ext.get("NSExtensionPointIdentifier") == "com.apple.usernotifications.service":
                    subsystems = ns_ext.get("Subsystems")
                    if is_mac:
                        if not isinstance(subsystems, list) or "NSExtensionService_Subsystem" not in subsystems:
                            errors.append(
                                f"{ext}: macOS com.apple.usernotifications.service extension must declare "
                                f"NSExtension.Subsystems containing NSExtensionService_Subsystem "
                                f"(found {subsystems!r}); without it usernoted kills the extension for sluggish startup"
                            )
                    elif subsystems is not None:
                        errors.append(
                            f"{ext}: iOS com.apple.usernotifications.service extension should not override "
                            f"NSExtension.Subsystems (found {subsystems!r})"
                        )
                    leaked_plist = (ext / "Contents" / "Resources" / "Info-Mac.plist") if is_mac else (ext / "Info-Mac.plist")
                    if leaked_plist.exists():
                        errors.append(f"{ext}: unexpected bundled {leaked_plist.name} leaked into resources")
            ext_exec = bundle_executable(ext)
            ext_rpaths = [p.replace("@loader_path", "@executable_path") for p in parse_rpaths(ext_exec)]
            errs, nd = verify_binary(ext_exec, ext_exec.parent)
            errors.extend(errs)
            checked_bins += 1
            checked_deps += nd
            ext_fw_dir = ext / "Contents" / "Frameworks" if is_mac else ext / "Frameworks"
            for fw_bin in framework_binaries(ext_fw_dir):
                errs, nd = verify_binary(fw_bin, ext_exec.parent, inherited_rpaths=ext_rpaths)
                errors.extend(errs)
                checked_bins += 1
                checked_deps += nd

    if errors:
        print(f"[RPATH-VERIFY] FAIL for {app_path}:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1

    print(
        f"[RPATH-VERIFY] PASS ({'mac' if is_mac else 'ios'}): "
        f"{app_path.name} ({checked_bins} binaries, {checked_deps} @rpath deps, "
        f"main LC_RPATH={main_rpaths})"
    )
    return 0


def main() -> int:
    if len(sys.argv) != 2:
        print(f"usage: {sys.argv[0]} <path/to/App.app>", file=sys.stderr)
        return 2
    app_path = Path(sys.argv[1]).resolve()
    if not app_path.is_dir():
        print(f"error: app bundle not found: {app_path}", file=sys.stderr)
        return 2
    return verify_app(app_path)


if __name__ == "__main__":
    raise SystemExit(main())
