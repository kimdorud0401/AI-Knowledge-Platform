import express, {type ErrorRequestHandler} from 'express';
import request from 'supertest';
import http from 'node:http';
import {once} from 'node:events';
import {afterEach, expect, it} from 'vitest';
import {config} from './config.js';
import {createUpload} from './uploads.js';

const previous = {maxUploadBytes: config.maxUploadBytes, maxUploadBatchBytes: config.maxUploadBatchBytes, maxConcurrentUploads: config.maxConcurrentUploads};
afterEach(() => Object.assign(config, previous));
function fixture(wait?: () => Promise<void>) {
  config.maxUploadBytes = 4096; config.maxUploadBatchBytes = 1000; config.maxConcurrentUploads = 1;
  const app = express();
  app.post('/upload', createUpload().array('files', 100), async (_req, res) => {await wait?.(); res.json({ok: true});});
  app.use(((error, _req, res, _next) => res.status(error.status || 413).json({code: error.code})) as ErrorRequestHandler);
  return app;
}
it('enforces aggregate streamed bytes and releases capacity after rejection', async () => {
  const app = fixture();
  await request(app).post('/upload').attach('files', Buffer.alloc(600), 'one.txt').attach('files', Buffer.alloc(600), 'two.txt')
    .expect(413).expect(({body}) => expect(body.code).toBe('UPLOAD_BATCH_TOO_LARGE'));
  await request(app).post('/upload').attach('files', Buffer.alloc(900), 'retry.txt').expect(200);
});
it('bounds concurrent uploads through ingestion completion and returns retry guidance', async () => {
  let release!: () => void, started!: () => void;
  const waiting = new Promise<void>(resolve => {release = resolve;}), entered = new Promise<void>(resolve => {started = resolve;});
  const app = fixture(async () => {started(); await waiting;});
  const first = request(app).post('/upload').attach('files', Buffer.alloc(500), 'one.txt').then(result => result);
  await entered;
  try {
    await request(app).post('/upload').attach('files', Buffer.alloc(200), 'two.txt').expect(429).expect('Retry-After', '5');
  } finally {release(); await first;}
  await request(app).post('/upload').attach('files', Buffer.alloc(200), 'retry.txt').expect(200);
});
it('rejects oversized multipart fields without holding an upload slot', async () => {
  const app = fixture();
  await request(app).post('/upload').field('metadata', 'x'.repeat(65537)).expect(413);
  await request(app).post('/upload').attach('files', Buffer.alloc(100), 'retry.txt').expect(200);
});
it.each([false, true])('releases an interrupted multipart transfer (file started: %s)', async fileStarted => {
  let received!: () => void, aborted!: () => void;
  const incoming = new Promise<void>(resolve => {received = resolve;}), disconnected = new Promise<void>(resolve => {aborted = resolve;});
  const app = express();
  app.use((req, _res, next) => {req.once('data', received); req.once('aborted', aborted); next();});
  app.use(fixture());
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const upload = http.request(`http://127.0.0.1:${(server.address() as {port: number}).port}/upload`,
      {method: 'POST', headers: {'content-type': 'multipart/form-data; boundary=abort-test'}});
    upload.on('error', () => {});
    upload.write(fileStarted ? '--abort-test\r\nContent-Disposition: form-data; name="files"; filename="partial.txt"\r\nContent-Type: text/plain\r\n\r\npartial' : '--abort-test\r\n');
    await incoming; upload.destroy(); await disconnected;
    await request(server).post('/upload').attach('files', Buffer.alloc(100), 'retry.txt').expect(200);
  } finally {await new Promise<void>(resolve => server.close(() => resolve()));}
});
