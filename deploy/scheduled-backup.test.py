import datetime
import importlib.util
import json
import pathlib
import tempfile

spec = importlib.util.spec_from_file_location('scheduled', pathlib.Path(__file__).with_name('scheduled-backup.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
with tempfile.TemporaryDirectory(prefix='paikp-backup-test-') as temporary:
    root = pathlib.Path(temporary)
    for name in ['managed', 'manual', 'invalid', 'mismatch']:
        directory = root / name
        directory.mkdir()
        (directory / 'manifest.json').write_text(json.dumps({'backup_id': name, 'database': {'sha256': 'abc'}}))
        if name != 'manual':
            (directory / '.scheduled-backup.json').write_text(json.dumps({
                'verified': name != 'invalid', 'backupId': name, 'databaseHash': 'wrong' if name == 'mismatch' else 'abc',
                'createdAt': '2026-01-01T00:00:00Z'}))
    selected = list(module.managed_backups(root))
    assert len(selected) == 1 and selected[0][0].name == 'managed'
    assert selected[0][1].tzinfo == datetime.timezone.utc
    assert (root / 'manual').is_dir()
print('Scheduled backup ownership and integrity guards passed.')
