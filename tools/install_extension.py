#!/usr/bin/env python3
"""Install an exact, hash-verified Voice Director source extension. Standard library only."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
import tempfile

BACKUP_NAME = '.voice-director-backup'
HOST_VERSION = '0.5.8'
DIGEST = re.compile(r'[0-9a-f]{64}\Z')
RESERVED = {'CON', 'PRN', 'AUX', 'NUL'} | {f'{p}{i}' for p in ('COM', 'LPT') for i in range(1, 10)}


class InstallError(Exception):
    """A validation or recoverable installation error, suitable for the CLI."""


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def relative_path(value: object) -> str:
    if not isinstance(value, str) or not value or '\\' in value or '\0' in value:
        raise InstallError(f'Unsafe relative path: {value!r}')
    path = PurePosixPath(value)
    if not path.parts or path.is_absolute() or str(path) != value or any(part in ('.', '..') for part in path.parts):
        raise InstallError(f'Unsafe relative path: {value!r}')
    if path.parts[0].casefold() in {'.git', BACKUP_NAME}:
        raise InstallError(f'Reserved target path: {value}')
    for part in path.parts:
        if any(character in ':<>"|?*' or ord(character) < 32 for character in part) or part.endswith(('.', ' ')) or part.split('.')[0].upper() in RESERVED:
            raise InstallError(f'Non-portable or reserved path: {value}')
    return value


def safe_path(root: Path, relative: str) -> Path:
    """Reject symlinks and non-directory parents, including dangling symlinks."""
    current = root
    if root.is_symlink():
        raise InstallError(f'Symlink is not allowed: {root}')
    parts = PurePosixPath(relative).parts
    for index, part in enumerate(parts):
        current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode):
            raise InstallError(f'Symlink is not allowed: {current}')
        if index < len(parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise InstallError(f'Parent is not a directory: {current}')
    return current


def file_bytes(path: Path) -> bytes | None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(info.st_mode):
        raise InstallError(f'Expected a regular file: {path}')
    return path.read_bytes()


def file_hash(path: Path) -> str | None:
    data = file_bytes(path)
    return None if data is None else sha256(data)


def directory(path: Path, description: str) -> Path:
    path = path.absolute()
    if path.is_symlink() or not path.is_dir():
        raise InstallError(f'{description} must be an existing directory, not a symlink: {path}')
    return path.resolve()


def read_json(path: Path) -> dict:
    content = file_bytes(path)
    if content is None:
        raise InstallError(f'Required file is missing: {path}')
    try:
        value = json.loads(content)
    except (ValueError, UnicodeError) as exc:
        raise InstallError(f'Invalid JSON: {path}') from exc
    if not isinstance(value, dict):
        raise InstallError(f'Expected a JSON object: {path}')
    return value


def load_manifest(bundle: Path) -> tuple[dict, str, dict[str, bytes]]:
    manifest = read_json(safe_path(bundle, 'manifest.json'))
    if manifest.get('format') != 1 or manifest.get('hostVersion') != HOST_VERSION:
        raise InstallError('Unsupported manifest. Expected format 1 for VoiceStudio 0.5.8.')
    files = manifest.get('files')
    if not isinstance(files, list) or not files:
        raise InstallError('Manifest files must be a nonempty list.')
    normalized = []
    seen: set[str] = set()
    payload: dict[str, bytes] = {}
    for entry in files:
        if not isinstance(entry, dict) or set(entry) != {'path', 'beforeSha256', 'afterSha256'}:
            raise InstallError('Each manifest file needs path, beforeSha256 and afterSha256 only.')
        path = relative_path(entry['path'])
        folded = path.casefold()
        if folded in seen or any(folded.startswith(p + '/') or p.startswith(folded + '/') for p in seen):
            raise InstallError(f'Duplicate or overlapping manifest path: {path}')
        seen.add(folded)
        before, after = entry['beforeSha256'], entry['afterSha256']
        if not isinstance(after, str) or not DIGEST.fullmatch(after):
            raise InstallError(f'Invalid afterSha256: {path}')
        if before is not None and (not isinstance(before, str) or not DIGEST.fullmatch(before)):
            raise InstallError(f'Invalid beforeSha256: {path}')
        if before == after:
            raise InstallError(f'Unchanged file must not be included in the extension: {path}')
        data = file_bytes(safe_path(bundle, 'payload/' + path))
        if data is None or sha256(data) != after:
            raise InstallError(f'Payload is missing or its SHA-256 does not match: {path}')
        payload[path] = data
        normalized.append(dict(entry))
    normalized.sort(key=lambda item: item['path'])
    canonical = {'format': 1, 'hostVersion': HOST_VERSION, 'files': normalized}
    identity = sha256(json.dumps(canonical, sort_keys=True, separators=(',', ':')).encode())
    return canonical, identity, payload


def inspect_target(target: Path, manifest: dict) -> str:
    package = read_json(safe_path(target, 'package.json'))
    if package.get('version') != HOST_VERSION:
        raise InstallError(f'Target VoiceStudio version must be {HOST_VERSION}; found {package.get("version")!r}.')
    states = set()
    conflicts = []
    for entry in manifest['files']:
        actual = file_hash(safe_path(target, entry['path']))
        if actual == entry['afterSha256']:
            states.add('installed')
        elif actual == entry['beforeSha256']:
            states.add('clean')
        else:
            conflicts.append(entry['path'])
    if conflicts:
        raise InstallError('Target files were modified or differ from the supported source; nothing was changed:\n  ' + '\n  '.join(conflicts))
    if len(states) != 1:
        raise InstallError('Partial installation detected; some files match the original and others the extension. Nothing was changed. Keep any backup for recovery.')
    return states.pop()


def atomic_write(path: Path, data: bytes, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix='.voice-director-', dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def write_state(backup: Path, identity: str, phase: str) -> None:
    atomic_write(safe_path(backup, 'state.json'), json.dumps({
        'format': 1, 'manifestSha256': identity, 'phase': phase,
    }, indent=2).encode() + b'\n', 0o600)


def backup_contents(target: Path, manifest: dict, identity: str) -> dict[str, tuple[bytes | None, int]]:
    backup = safe_path(target, BACKUP_NAME)
    if not backup.is_dir():
        raise InstallError('Original backup is missing. Uninstall cannot safely reconstruct your files.')
    state = read_json(safe_path(backup, 'state.json'))
    if state != {'format': 1, 'manifestSha256': identity, 'phase': 'installed'}:
        raise InstallError('Backup belongs to another extension or an interrupted operation. Nothing was changed; keep it for recovery.')
    originals = {}
    for entry in manifest['files']:
        path = safe_path(backup, 'original/' + entry['path'])
        data = file_bytes(path)
        if (None if data is None else sha256(data)) != entry['beforeSha256']:
            raise InstallError(f'Backup is missing or its SHA-256 does not match: {entry["path"]}')
        originals[entry['path']] = (data, stat.S_IMODE(path.stat().st_mode) if data is not None else 0o644)
    return originals


def cleanup_backup(target: Path, manifest: dict) -> None:
    """Remove only files created by this installer; leave unrelated files alone."""
    backup = safe_path(target, BACKUP_NAME)
    for entry in manifest['files']:
        if entry['beforeSha256'] is not None:
            safe_path(backup, 'original/' + entry['path']).unlink()
    safe_path(backup, 'state.json').unlink(missing_ok=True)
    directories = {backup, backup / 'original'}
    for entry in manifest['files']:
        path = (backup / 'original' / entry['path']).parent
        while path != backup:
            directories.add(path)
            path = path.parent
    for path in sorted(directories, key=lambda item: len(item.parts), reverse=True):
        try:
            path.rmdir()
        except (FileNotFoundError, OSError):
            # Never remove unrelated data someone placed in the backup folder.
            pass


def install(target: Path, manifest: dict, identity: str, payload: dict[str, bytes]) -> None:
    backup = safe_path(target, BACKUP_NAME)
    if backup.exists():
        raise InstallError(f'Backup directory already exists: {backup}. Nothing was changed; keep it for recovery.')
    originals = {}
    for entry in manifest['files']:
        path = safe_path(target, entry['path'])
        data = file_bytes(path)
        if (None if data is None else sha256(data)) != entry['beforeSha256']:
            raise InstallError(f'Target changed during validation: {entry["path"]}')
        originals[entry['path']] = (data, stat.S_IMODE(path.stat().st_mode) if data is not None else 0o644)
    backup.mkdir(mode=0o700)
    completed = []
    try:
        for relative, (data, mode) in originals.items():
            if data is not None:
                atomic_write(safe_path(backup, 'original/' + relative), data, mode)
        write_state(backup, identity, 'installing')
        for entry in manifest['files']:
            path = safe_path(target, entry['path'])
            if file_hash(path) != entry['beforeSha256']:
                raise InstallError(f'Target changed during installation: {entry["path"]}')
            atomic_write(path, payload[entry['path']], originals[entry['path']][1])
            completed.append(entry)
        write_state(backup, identity, 'installed')
    except Exception as exc:
        failures = []
        for entry in reversed(completed):
            try:
                path = safe_path(target, entry['path'])
                if file_hash(path) != entry['afterSha256']:
                    raise InstallError('file changed after replacement')
                data, mode = originals[entry['path']]
                if data is None:
                    path.unlink()
                else:
                    atomic_write(path, data, mode)
            except Exception:
                failures.append(entry['path'])
        detail = (' Rollback could not restore: ' + ', '.join(failures)) if failures else ' Replaced files were restored.'
        raise InstallError(f'Installation failed: {exc}.{detail} Keep {backup} for recovery.') from exc


def uninstall(target: Path, manifest: dict, identity: str, payload: dict[str, bytes]) -> None:
    originals = backup_contents(target, manifest, identity)
    backup = safe_path(target, BACKUP_NAME)
    completed = []
    modes = {entry['path']: stat.S_IMODE(safe_path(target, entry['path']).stat().st_mode) for entry in manifest['files']}
    try:
        write_state(backup, identity, 'uninstalling')
        for entry in manifest['files']:
            path = safe_path(target, entry['path'])
            if file_hash(path) != entry['afterSha256']:
                raise InstallError(f'Target changed during uninstall: {entry["path"]}')
            data, mode = originals[entry['path']]
            if data is None:
                path.unlink()
            else:
                atomic_write(path, data, mode)
            completed.append(entry)
    except Exception as exc:
        failures = []
        for entry in reversed(completed):
            try:
                path = safe_path(target, entry['path'])
                if file_hash(path) != entry['beforeSha256']:
                    raise InstallError('file changed after restoration')
                atomic_write(path, payload[entry['path']], modes[entry['path']])
            except Exception:
                failures.append(entry['path'])
        if not failures:
            write_state(backup, identity, 'installed')
        detail = (' Rollback could not restore: ' + ', '.join(failures)) if failures else ' Extension files were restored.'
        raise InstallError(f'Uninstall failed: {exc}.{detail} Keep {backup} for recovery.') from exc
    # Backup originals are no longer needed only after every target is restored.
    cleanup_backup(target, manifest)


def run(bundle: Path, target: Path, action: str = 'check') -> str:
    if action not in ('check', 'install', 'uninstall'):
        raise InstallError(f'Unknown action: {action}')
    bundle = directory(bundle, 'Bundle')
    target = directory(target, 'Target')
    manifest, identity, payload = load_manifest(bundle)
    status = inspect_target(target, manifest)
    backup = safe_path(target, BACKUP_NAME)
    if status == 'installed' and backup.exists():
        backup_contents(target, manifest, identity)
    if action == 'check':
        if status == 'clean' and backup.exists():
            raise InstallError('Target is original but a previous backup exists. Nothing was changed; keep it for recovery.')
        return f'Check passed: {len(manifest["files"])} files; extension is {"already installed" if status == "installed" else "ready to install"}.'
    if action == 'install':
        if status == 'installed':
            return 'Already installed; no files changed.'
        install(target, manifest, identity, payload)
        return f'Installed {len(manifest["files"])} files. Original files are backed up in {backup}.'
    if status != 'installed':
        raise InstallError('Extension is not fully installed. Uninstall requires all target files to match the extension hashes.')
    uninstall(target, manifest, identity, payload)
    return 'Uninstalled. Original files restored; extension-added files removed.'


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', type=Path, help='VoiceStudio 0.5.8 source checkout (not the installed application)')
    parser.add_argument('--bundle', type=Path, default=Path(__file__).resolve().parent.parent,
                        help='Extension bundle containing manifest.json and payload/ (default: parent of tools/)')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--check', dest='action', action='store_const', const='check', help='Validate without changing files (default)')
    modes.add_argument('--install', dest='action', action='store_const', const='install')
    modes.add_argument('--uninstall', dest='action', action='store_const', const='uninstall')
    parser.set_defaults(action='check')
    arguments = parser.parse_args(argv)
    try:
        print(run(arguments.bundle, arguments.target, arguments.action))
    except (InstallError, OSError) as exc:
        print(f'Voice Director: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
