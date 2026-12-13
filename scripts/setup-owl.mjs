import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../addons/owl/', import.meta.url));
const windows = process.platform === 'win32';
const python = path.join(cwd, windows ? '.venv/Scripts/python.exe' : '.venv/bin/python');
const options = { cwd, stdio: 'inherit', windowsHide: true };
if (!existsSync(python)) {
  execFileSync(windows ? 'python' : 'python3', ['-m', 'venv', '.venv'], options);
}
execFileSync(python, ['-I', '-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements.txt'], options);
execFileSync(python, ['-I', '-c', "import rdflib, owlrl, defusedxml; print('OWL RL ready')"], options);
