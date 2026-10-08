import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'src/server/ocr-provider.test.ts'], {
  env: { ...process.env, PAIKP_TEST_OCR_REQUIRED: 'true' }, stdio: 'inherit', windowsHide: true,
});
child.on('error', () => { process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
