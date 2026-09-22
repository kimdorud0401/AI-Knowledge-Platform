import { createBootstrapAdmin } from './local-auth.js';
import { config } from './config.js';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 16_384) throw new Error('Bootstrap input is too large.');
}

try {
  const parsed = JSON.parse(input) as { email?: unknown; password?: unknown };
  if (typeof parsed.password !== 'string') throw new Error('Bootstrap password is required.');
  await createBootstrapAdmin(typeof parsed.email === 'string' ? parsed.email : config.bootstrapAdminEmail, parsed.password);
  process.stdout.write('Bootstrap administrator created. Change the password at first sign-in.\n');
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : 'Bootstrap failed.'}\n`);
  process.exitCode = 1;
}
