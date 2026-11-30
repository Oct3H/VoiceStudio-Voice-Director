"""No third-party packages, network, or real application data required."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('install_extension', Path(__file__).with_name('install_extension.py'))
installer = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(installer)


class InstallExtensionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.bundle = self.root / 'bundle'
        self.target = self.root / 'VoiceStudio'
        self.bundle.mkdir()
        self.target.mkdir()
        (self.target / 'package.json').write_text(json.dumps({'version': '0.5.8'}))
        (self.target / '.git').mkdir()
        (self.target / '.git/config').write_text('untouched repository config')
        self.original = b'original source\n'
        self.modified = b'extended source\n'
        self.added = b'new director module\n'
        (self.target / 'existing.ts').write_bytes(self.original)
        self.manifest = {'format': 1, 'hostVersion': '0.5.8', 'files': [
            {'path': 'existing.ts', 'beforeSha256': installer.sha256(self.original), 'afterSha256': installer.sha256(self.modified)},
            {'path': 'features/director.ts', 'beforeSha256': None, 'afterSha256': installer.sha256(self.added)},
        ]}
        (self.bundle / 'payload/features').mkdir(parents=True)
        (self.bundle / 'payload/existing.ts').write_bytes(self.modified)
        (self.bundle / 'payload/features/director.ts').write_bytes(self.added)
        self.write_manifest()

    def write_manifest(self):
        (self.bundle / 'manifest.json').write_text(json.dumps(self.manifest))

    def run_action(self, action='check'):
        return installer.run(self.bundle, self.target, action)

    def assert_original(self):
        self.assertEqual((self.target / 'existing.ts').read_bytes(), self.original)
        self.assertFalse((self.target / 'features/director.ts').exists())
        self.assertEqual((self.target / '.git/config').read_text(), 'untouched repository config')

    def assert_installed(self):
        self.assertEqual((self.target / 'existing.ts').read_bytes(), self.modified)
        self.assertEqual((self.target / 'features/director.ts').read_bytes(), self.added)

    def test_default_check_never_mutates_checkout(self):
        self.assertIn('ready to install', self.run_action())
        self.assert_original()
        self.assertFalse((self.target / installer.BACKUP_NAME).exists())

    def test_install_uninstall_preserves_original_permissions_and_unrelated_files(self):
        (self.target / 'existing.ts').chmod(0o755)
        self.run_action('install')
        self.assert_installed()
        self.assertEqual((self.target / 'existing.ts').stat().st_mode & 0o777, 0o755)
        (self.target / 'features/user.txt').write_text('user data')
        self.run_action('uninstall')
        self.assert_original()
        self.assertEqual((self.target / 'existing.ts').stat().st_mode & 0o777, 0o755)
        self.assertEqual((self.target / 'features/user.txt').read_text(), 'user data')
        self.assertFalse((self.target / installer.BACKUP_NAME).exists())

    def test_reinstall_is_idempotent_and_second_install_after_uninstall_works(self):
        self.run_action('install')
        before = (self.target / installer.BACKUP_NAME / 'state.json').read_bytes()
        self.assertIn('Already installed', self.run_action('install'))
        self.assertEqual((self.target / installer.BACKUP_NAME / 'state.json').read_bytes(), before)
        self.run_action('uninstall')
        self.run_action('install')
        self.assert_installed()

    def test_all_after_without_backup_allows_noop_but_not_uninstall(self):
        (self.target / 'existing.ts').write_bytes(self.modified)
        (self.target / 'features').mkdir()
        (self.target / 'features/director.ts').write_bytes(self.added)
        self.assertIn('Already installed', self.run_action('install'))
        with self.assertRaisesRegex(installer.InstallError, 'backup is missing'):
            self.run_action('uninstall')
        self.assert_installed()

    def test_conflict_anywhere_prevents_all_writes(self):
        (self.target / 'features').mkdir()
        (self.target / 'features/director.ts').write_bytes(b'user-owned module')
        with self.assertRaisesRegex(installer.InstallError, 'modified or differ'):
            self.run_action('install')
        self.assertEqual((self.target / 'existing.ts').read_bytes(), self.original)
        self.assertEqual((self.target / 'features/director.ts').read_bytes(), b'user-owned module')
        self.assertFalse((self.target / installer.BACKUP_NAME).exists())

    def test_partial_installation_is_rejected_without_changes(self):
        (self.target / 'existing.ts').write_bytes(self.modified)
        for action in ('check', 'install', 'uninstall'):
            with self.subTest(action=action), self.assertRaisesRegex(installer.InstallError, 'Partial installation'):
                self.run_action(action)
        self.assertEqual((self.target / 'existing.ts').read_bytes(), self.modified)
        self.assertFalse((self.target / installer.BACKUP_NAME).exists())

    def test_traversal_absolute_reserved_and_nonportable_paths_are_rejected(self):
        paths = ['.', '../outside', '/outside', 'a/../../outside', 'a//b', 'a/./b', 'a\\b',
                 'C:/outside', '.git/config', '.voice-director-backup/state.json', 'CON.txt',
                 'a./b', 'file ', 'bad\nname', 'x:y', 'a?b']
        for unsafe in paths:
            with self.subTest(path=unsafe):
                self.manifest['files'][0]['path'] = unsafe
                self.write_manifest()
                with self.assertRaises(installer.InstallError):
                    self.run_action('install')
                self.assert_original()

    def test_duplicate_and_file_directory_overlaps_rejected(self):
        for duplicate in ('existing.ts', 'EXISTING.ts', 'existing.ts/nested'):
            with self.subTest(path=duplicate):
                self.manifest['files'][1]['path'] = duplicate
                self.write_manifest()
                with self.assertRaisesRegex(installer.InstallError, 'Duplicate or overlapping'):
                    self.run_action('install')
                self.assert_original()

    def test_payload_tampering_is_detected_before_backup(self):
        (self.bundle / 'payload/features/director.ts').write_bytes(b'tampered')
        with self.assertRaisesRegex(installer.InstallError, 'Payload is missing or its SHA-256'):
            self.run_action('install')
        self.assert_original()
        self.assertFalse((self.target / installer.BACKUP_NAME).exists())

    def test_target_file_and_parent_symlinks_are_rejected(self):
        outside = self.root / 'outside'
        outside.mkdir()
        original_path = outside / 'original.ts'
        original_path.write_bytes(self.original)
        (self.target / 'existing.ts').unlink()
        (self.target / 'existing.ts').symlink_to(original_path)
        with self.assertRaisesRegex(installer.InstallError, 'Symlink'):
            self.run_action('install')
        self.assertEqual(original_path.read_bytes(), self.original)
        (self.target / 'existing.ts').unlink()
        (self.target / 'existing.ts').write_bytes(self.original)
        (self.target / 'features').symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(installer.InstallError, 'Symlink'):
            self.run_action('install')
        self.assertFalse((outside / 'director.ts').exists())

    def test_payload_and_backup_symlinks_are_rejected(self):
        payload = self.bundle / 'payload/existing.ts'
        alternate = self.root / 'alternate'
        alternate.write_bytes(self.modified)
        payload.unlink()
        payload.symlink_to(alternate)
        with self.assertRaisesRegex(installer.InstallError, 'Symlink'):
            self.run_action('install')
        payload.unlink()
        payload.write_bytes(self.modified)
        (self.target / installer.BACKUP_NAME).symlink_to(self.root / 'missing', target_is_directory=True)
        with self.assertRaisesRegex(installer.InstallError, 'Symlink'):
            self.run_action('install')
        self.assert_original()

    def test_uninstall_refuses_user_modified_targets_without_partial_restore(self):
        self.run_action('install')
        changed = b'user work after install'
        (self.target / 'features/director.ts').write_bytes(changed)
        with self.assertRaisesRegex(installer.InstallError, 'modified or differ'):
            self.run_action('uninstall')
        self.assertEqual((self.target / 'existing.ts').read_bytes(), self.modified)
        self.assertEqual((self.target / 'features/director.ts').read_bytes(), changed)

    def test_corrupt_backup_and_other_manifest_are_rejected(self):
        self.run_action('install')
        backup = self.target / installer.BACKUP_NAME
        (backup / 'original/existing.ts').write_bytes(b'corrupted')
        with self.assertRaisesRegex(installer.InstallError, 'Backup is missing or its SHA-256'):
            self.run_action('uninstall')
        self.assert_installed()
        (backup / 'original/existing.ts').write_bytes(self.original)
        state = json.loads((backup / 'state.json').read_text())
        state['manifestSha256'] = '0' * 64
        (backup / 'state.json').write_text(json.dumps(state))
        with self.assertRaisesRegex(installer.InstallError, 'another extension'):
            self.run_action('uninstall')
        self.assert_installed()

    def test_wrong_host_version_and_existing_backup_are_rejected(self):
        (self.target / 'package.json').write_text('{"version":"0.5.9"}')
        with self.assertRaisesRegex(installer.InstallError, 'must be 0.5.8'):
            self.run_action('install')
        (self.target / 'package.json').write_text('{"version":"0.5.8"}')
        backup = self.target / installer.BACKUP_NAME
        backup.mkdir()
        (backup / 'personal.txt').write_text('do not erase')
        with self.assertRaisesRegex(installer.InstallError, 'already exists'):
            self.run_action('install')
        self.assertEqual((backup / 'personal.txt').read_text(), 'do not erase')
        self.assert_original()

    def test_uninstall_preserves_unrelated_files_inside_backup(self):
        self.run_action('install')
        extra = self.target / installer.BACKUP_NAME / 'personal.txt'
        extra.write_text('user data')
        self.run_action('uninstall')
        self.assert_original()
        self.assertEqual(extra.read_text(), 'user data')

    def test_install_write_failure_rolls_back_replaced_files(self):
        real_write = installer.atomic_write
        def fail_one(path, data, mode=0o644):
            if path == self.target / 'features/director.ts':
                raise OSError('simulated disk failure')
            return real_write(path, data, mode)
        with patch.object(installer, 'atomic_write', side_effect=fail_one):
            with self.assertRaisesRegex(installer.InstallError, 'Replaced files were restored'):
                self.run_action('install')
        self.assert_original()
        self.assertTrue((self.target / installer.BACKUP_NAME / 'original/existing.ts').exists())

    def test_uninstall_write_failure_restores_installed_state(self):
        self.run_action('install')
        real_write = installer.atomic_write
        def fail_one(path, data, mode=0o644):
            if path == self.target / 'existing.ts' and data == self.original:
                raise OSError('simulated disk failure')
            return real_write(path, data, mode)
        with patch.object(installer, 'atomic_write', side_effect=fail_one):
            with self.assertRaisesRegex(installer.InstallError, 'Extension files were restored'):
                self.run_action('uninstall')
        self.assert_installed()
        self.run_action('uninstall')
        self.assert_original()


    def test_mid_uninstall_failure_rolls_back_already_restored_original(self):
        self.run_action('install')
        real_unlink = Path.unlink
        def fail_one(path, *args, **kwargs):
            if path == self.target / 'features/director.ts':
                raise OSError('simulated deletion failure after original was restored')
            return real_unlink(path, *args, **kwargs)
        with patch.object(Path, 'unlink', autospec=True, side_effect=fail_one):
            with self.assertRaisesRegex(installer.InstallError, 'Extension files were restored'):
                self.run_action('uninstall')
        self.assert_installed()
        self.run_action('uninstall')
        self.assert_original()

    def test_interrupted_backup_refuses_further_mutations(self):
        self.run_action('install')
        backup = self.target / installer.BACKUP_NAME
        state = json.loads((backup / 'state.json').read_text())
        state['phase'] = 'installing'
        (backup / 'state.json').write_text(json.dumps(state))
        for action in ('check', 'install', 'uninstall'):
            with self.subTest(action=action), self.assertRaisesRegex(installer.InstallError, 'interrupted operation'):
                self.run_action(action)
        self.assert_installed()
        self.assertEqual((backup / 'original/existing.ts').read_bytes(), self.original)

    def test_symlinked_package_or_backup_original_is_never_followed(self):
        outside = self.root / 'outside.json'
        outside.write_text('{"version":"0.5.8"}')
        package = self.target / 'package.json'
        package.unlink()
        package.symlink_to(outside)
        with self.assertRaisesRegex(installer.InstallError, 'Symlink'):
            self.run_action('install')
        package.unlink()
        package.write_text('{"version":"0.5.8"}')
        self.run_action('install')
        original = self.target / installer.BACKUP_NAME / 'original/existing.ts'
        alternate = self.root / 'alternate-original.ts'
        alternate.write_bytes(self.original)
        original.unlink()
        original.symlink_to(alternate)
        with self.assertRaisesRegex(installer.InstallError, 'Symlink'):
            self.run_action('uninstall')
        self.assert_installed()
        self.assertEqual(alternate.read_bytes(), self.original)


if __name__ == '__main__':
    unittest.main()
