import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const environment = path.join(root, 'addons/graphify/.venv');
const python = path.join(environment, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
if (!fs.existsSync(python)) execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-m', 'venv', environment], { stdio: 'inherit', windowsHide: true });
execFileSync(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', path.join(root, 'addons/graphify/requirements.txt')], { stdio: 'inherit', windowsHide: true });
execFileSync(python, ['-I', '-c', "import importlib.metadata, graphify; assert importlib.metadata.version('graphifyy') == '0.9.92'; print('Graphify renderer 0.9.92 ready')"], { stdio: 'inherit', windowsHide: true });
