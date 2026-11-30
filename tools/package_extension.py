#!/usr/bin/env python3
"""Build the M1 source extension from the upstream v0.5.8 tar.gz and this repository."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import zipfile

from install_extension import HOST_VERSION, relative_path

ROOT = Path(__file__).resolve().parents[1]
NAME = f'VoiceDirector-M1-VoiceStudio-{HOST_VERSION}'
PATCH = ROOT / 'patches' / 'VoiceDirector-M1-v0.5.8.patch'
FEATURE = 'electron/src/renderer/src/features/voice-director/'
LAUNCHER = '启动 M1 桌面原型.command'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def build(archive):
    with tempfile.TemporaryDirectory() as temp:
        checkout = Path(temp)
        stats = subprocess.check_output(['git', 'apply', '--numstat', '-z', str(PATCH)], cwd=checkout)
        paths = sorted(relative_path(row.split(b'\t', 2)[2].decode()) for row in stats.split(b'\0') if row)
        before = {}
        with tarfile.open(archive, 'r:gz') as upstream:
            for path in paths:
                try:
                    member = upstream.getmember(f'VoiceStudio-{HOST_VERSION}/{path}')
                except KeyError:
                    continue  # Extension-owned files are added by the patch.
                if not member.isfile():
                    raise ValueError(f'Expected a regular host file: {path}')
                data = upstream.extractfile(member).read()
                dest = checkout / path
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
                before[path] = sha(data)

        subprocess.run(['git', 'apply', '--check', str(PATCH)], cwd=checkout, check=True)
        subprocess.run(['git', 'apply', str(PATCH)], cwd=checkout, check=True)
        members = {}
        entries = []
        for path in paths:
            data = (checkout / path).read_bytes()
            if path.startswith(FEATURE) and data != (ROOT / 'src' / path[len(FEATURE):]).read_bytes():
                raise ValueError(f'Public source differs from patch: {path}')
            if path == 'electron/tests/voice-director-desktop.test.mjs' and data != (ROOT / 'tests' / Path(path).name).read_bytes():
                raise ValueError('Desktop test differs from patch')
            entries.append({'path': path, 'beforeSha256': before.get(path), 'afterSha256': sha(data)})
            members['payload/' + path] = data
        manifest = {'format': 1, 'hostVersion': HOST_VERSION, 'files': entries}
        members['manifest.json'] = (json.dumps(manifest, indent=2) + '\n').encode()
        for path in ['tools/install_extension.py', 'LICENSE', 'NOTICE.md', 'licenses/T3CODE-LICENSE.txt',
                     'licenses/VoiceStudio-NOTICE.md', 'docs/quick-direction.png', LAUNCHER]:
            members[path] = (ROOT / path).read_bytes()
        # Keep the extracted guide's links usable without duplicating the payload.
        guide = (ROOT / 'README.md').read_text()
        guide = '\n'.join(line for line in guide.split('\n') if not line.startswith('[下载 M1 源码扩展包]'))
        guide = guide.replace('(src/)', f'(payload/{FEATURE})').replace('(tests/voice-director', '(payload/electron/tests/voice-director')
        members['README.md'] = guide.encode()
        members['patches/' + PATCH.name] = PATCH.read_bytes()
        sums = ''.join(f'{sha(data)}  {path}\n' for path, data in sorted(members.items()))
        members['SHA256SUMS'] = sums.encode()

    out = ROOT / 'dist'
    out.mkdir(exist_ok=True)
    bundle = out / (NAME + '.zip')
    with tempfile.NamedTemporaryFile(dir=out, delete=False) as tmp:
        temp_path = Path(tmp.name)
    try:
        with zipfile.ZipFile(temp_path, 'w') as z:
            for path, data in sorted(members.items()):
                item = zipfile.ZipInfo(f'{NAME}/{path}', (2026, 11, 30, 0, 0, 0))
                item.create_system = 3
                item.external_attr = (0o100755 if path == LAUNCHER else 0o100644) << 16
                z.writestr(item, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        temp_path.chmod(0o644)
        temp_path.replace(bundle)
    finally:
        temp_path.unlink(missing_ok=True)
    (out / (bundle.name + '.sha256')).write_text(f'{sha(bundle.read_bytes())}  {bundle.name}\n')
    print(f'Packaged {len(entries)} source files in {bundle.name}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path, help='Official VoiceStudio v0.5.8 tar.gz')
    build(parser.parse_args().archive)
