import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const addon = new URL('../addons/owl/', import.meta.url);
const python = process.env.PAIKP_OWL_PYTHON || fileURLToPath(new URL(
  process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python', addon,
));
const result = spawnSync(python, ['-I', fileURLToPath(new URL('ontology.py', addon)), ...process.argv.slice(2)], {
  stdio: 'inherit', windowsHide: true,
});
if (result.error) console.error('OWL RL 실행기를 찾을 수 없습니다. npm run owl:install 을 실행하세요.');
process.exitCode = result.status ?? 1;
