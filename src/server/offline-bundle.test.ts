import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { config } from './config.js';

it('creates a source-independent offline compose with a pinned local image and bundled env file', async () => {
  const moduleUrl = pathToFileURL(path.resolve('scripts/offline-bundle.mjs')).href;
  const { createBundle, verifyBundle } = await import(moduleUrl);
  const root = path.join(config.dataDir, `offline-${crypto.randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  const tar = path.join(root, 'fixture.tar'); fs.writeFileSync(tar, 'fixture image archive');
  const result = createBundle(tar, path.join(root, 'bundle'), undefined, 'paikp:1.1.0');
  expect(result.verified).toBe(true);
  const compose = JSON.parse(fs.readFileSync(path.join(result.output, 'compose.yaml'), 'utf8'));
  expect(compose.services.paikp).toMatchObject({ image: 'paikp:1.1.0', pull_policy: 'never', env_file: ['deploy/offline.env'] });
  expect(compose.services.paikp).not.toHaveProperty('build');
  expect(compose.services.clamav).toMatchObject({image: 'clamav/clamav:1.5.4', pull_policy: 'never', environment: {CLAMAV_NO_FRESHCLAMD: 'true'}});
  expect(compose.services.paikp.depends_on.clamav.condition).toBe('service_healthy');
  expect(fs.existsSync(path.join(result.output, 'deploy/clamd.conf'))).toBe(true);
  expect(fs.existsSync(path.join(result.output, compose.services.paikp.env_file[0]))).toBe(true);
  fs.appendFileSync(path.join(result.output, 'compose.yaml'), 'tampered');
  expect(verifyBundle(result.output).verified).toBe(false);
});
