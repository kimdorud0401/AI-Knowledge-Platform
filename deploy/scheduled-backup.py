"""Verified local recovery points; prune only backups created by this scheduler."""
import datetime
import json
import pathlib
import shutil
import subprocess


def managed_backups(root):
    for marker in root.glob('*/.scheduled-backup.json'):
        directory = marker.parent
        if directory.is_symlink() or directory.resolve().parent != root.resolve():
            continue
        try:
            record = json.loads(marker.read_text())
            manifest = json.loads((directory / 'manifest.json').read_text())
            if (record['verified'] is True and record['backupId'] == directory.name
                    and manifest['backup_id'] == directory.name
                    and record['databaseHash'] == manifest['database']['sha256']):
                yield directory, datetime.datetime.fromisoformat(record['createdAt'].replace('Z', '+00:00'))
        except (OSError, ValueError, KeyError):
            continue


def run():
    root = pathlib.Path('/opt/paikp/data/backups')
    root.mkdir(parents=True, exist_ok=True)
    assert root.resolve() == root and not root.is_symlink()
    if shutil.disk_usage(root).free < 2 * 1024 ** 3:
        raise RuntimeError('Backup requires at least 2 GiB free; inspect disk capacity.')
    output = subprocess.check_output(['docker', 'exec', 'paikp-paikp-1', 'node',
                                     'dist-server/server/backup-cli.js'], text=True, timeout=900)
    record = json.loads(output)
    assert record['verified'] is True
    destination = root / record['backupId']
    assert destination.resolve().parent == root and not destination.is_symlink()
    manifest = json.loads((destination / 'manifest.json').read_text())
    assert manifest['backup_id'] == record['backupId']
    assert manifest['database']['sha256'] == record['databaseHash']
    marker = destination / '.scheduled-backup.json'
    with marker.open('x') as stream:
        json.dump(record, stream)
    marker.chmod(0o600)
    cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=14)
    pruned = 0
    for directory, created in managed_backups(root):
        if directory != destination and created < cutoff:
            shutil.rmtree(directory)
            pruned += 1
    print(json.dumps({'verified': True, 'backup_id': record['backupId'],
                      'objects': record['objectCount'], 'pruned': pruned}))


if __name__ == '__main__':
    run()
