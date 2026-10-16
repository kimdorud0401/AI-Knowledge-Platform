import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');

function sha256(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

function filesBelow(root) {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(root, entry.name);
    return entry.isDirectory() ? filesBelow(absolute) : [absolute];
  });
}

export function createBundle(imageTar, outputDir, modelsDir, imageReference = 'paikp:1.1.0') {
  const image = path.resolve(imageTar);
  const output = path.resolve(outputDir);
  if (!fs.existsSync(image) || !fs.statSync(image).isFile()) throw new Error(`Docker image tar not found: ${image}`);
  if (fs.existsSync(output)) throw new Error(`Refusing to overwrite existing bundle: ${output}`);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(imageReference)) throw new Error('Invalid image reference');
  fs.mkdirSync(path.join(output, 'deploy'), { recursive: true });
  fs.mkdirSync(path.join(output, 'contracts'), { recursive: true });
  fs.copyFileSync(image, path.join(output, 'paikp-image.tar'));
  const scannerImage = 'clamav/clamav:1.5.4';
  fs.writeFileSync(path.join(output, 'compose.yaml'), JSON.stringify({ services: {
    paikp: { image: imageReference, pull_policy: 'never', ports: ['4310:4310'], env_file: ['deploy/offline.env'], volumes: ['paikp-data:/var/lib/paikp'], restart: 'unless-stopped', depends_on: {clamav: {condition: 'service_healthy'}} },
    clamav: {image: scannerImage, pull_policy: 'never', environment: {CLAMAV_NO_FRESHCLAMD: 'true'},
      volumes: ['./deploy/clamd.conf:/etc/clamav/clamd.conf:ro'], mem_limit: '2g', cpus: 1,
      healthcheck: {test: ['CMD', 'clamdscan', '--ping=1:1'], interval: '30s', timeout: '5s', start_period: '120s', retries: 3}, restart: 'unless-stopped'},
  }, volumes: { 'paikp-data': {} } }, null, 2));
  fs.copyFileSync(path.join(projectRoot, 'deploy', 'clamd.conf'), path.join(output, 'deploy', 'clamd.conf'));
  fs.copyFileSync(path.join(projectRoot, 'deploy', 'offline.env.example'), path.join(output, 'deploy', 'offline.env'));
  for (const name of ['context_pack.schema.json', 'workflow_definition.schema.json', 'mcp_tool_catalog_84.json', 'paikp_openapi_3.1.1.json']) {
    fs.copyFileSync(path.join(projectRoot, 'spec', 'v1.1', name), path.join(output, 'contracts', name));
  }
  if (modelsDir) {
    const models = path.resolve(modelsDir);
    if (!fs.existsSync(models) || !fs.statSync(models).isDirectory()) throw new Error(`Models directory not found: ${models}`);
    fs.cpSync(models, path.join(output, 'models'), { recursive: true, errorOnExist: true });
  }
  const packageJson = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
  const files = filesBelow(output).map((file) => ({
    path: path.relative(output, file).replaceAll('\\', '/'), bytes: fs.statSync(file).size, sha256: sha256(file),
  })).sort((left, right) => left.path.localeCompare(right.path));
  const manifest = {
    schema_version: '1.0.0', kind: 'paikp.offline-update-bundle', app_version: packageJson.version,
    created_at: new Date().toISOString(), image_reference: imageReference, scanner_image_reference: scannerImage, files,
    apply: ['sha256 manifest 검증', 'docker load -i paikp-image.tar (애플리케이션과 clamav/clamav:1.5.4 두 이미지 필요)', 'deploy/offline.env의 OIDC·경로 설정', 'docker compose --env-file deploy/offline.env up -d', 'GET /healthz 및 restore smoke'],
  };
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx' });
  return { output, manifest, verified: verifyBundle(output).verified };
}

export function verifyBundle(bundleDir) {
  const root = path.resolve(bundleDir);
  const manifestFile = path.join(root, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw new Error(`Bundle manifest not found: ${manifestFile}`);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const failures = manifest.files.flatMap((entry) => {
    const file = path.resolve(root, ...String(entry.path).split('/'));
    if (!file.startsWith(`${root}${path.sep}`) || !fs.existsSync(file)) return [`missing:${entry.path}`];
    if (fs.statSync(file).size !== entry.bytes) return [`size:${entry.path}`];
    return sha256(file) === entry.sha256 ? [] : [`hash:${entry.path}`];
  });
  return { bundle: root, schema_version: manifest.schema_version, app_version: manifest.app_version, files: manifest.files.length, failures, verified: failures.length === 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
const [mode, first, second, third, fourth] = process.argv.slice(2);
if (mode === 'create') {
  if (!first || !second) throw new Error('Usage: npm run bundle:offline -- <paikp-image.tar> <output-dir> [models-dir] [image-reference; default paikp:1.1.0]');
  console.log(JSON.stringify(createBundle(first, second, third || undefined, fourth), null, 2));
} else if (mode === 'verify') {
  if (!first) throw new Error('Usage: npm run bundle:verify -- <bundle-dir>');
  const result = verifyBundle(first);
  console.log(JSON.stringify(result, null, 2));
  if (!result.verified) process.exitCode = 1;
} else {
  throw new Error('Mode must be create or verify');
}

}
