import { beforeAll, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { seedIfEmpty } from './seed.js';

const app = createApp();
const token = crypto.randomUUID();
const admin = { 'x-tenant-id': `ops_${token}`, 'x-principal-id': `admin_${token}`, 'x-roles': 'knowledge-admin' };
const reader = { ...admin, 'x-roles': 'employee' };
beforeAll(async () => { await seedIfEmpty(); });

it('requires administrator permissions for backup and audit operations', async () => {
  for (const path of ['/api/v1/backups', '/api/v1/audit', '/api/v1/audit/export']) {
    await request(app).get(path).set(reader).expect(403);
  }
  await request(app).post('/api/v1/backups').set(reader).set('idempotency-key', crypto.randomUUID()).send({}).expect(403);
  await request(app).get('/api/v1/audit').set(admin).expect(200);
  for (const limit of ['-1', 'NaN', '1.5', '501']) await request(app).get(`/api/v1/audit?limit=${limit}`).set(admin).expect(400);
});

it('keeps backup listings within the requesting tenant and omits file manifests', async () => {
  const created = await request(app).post('/api/v1/backups').set(admin)
    .set('idempotency-key', crypto.randomUUID()).send({}).expect(201);
  const own = await request(app).get('/api/v1/backups').set(admin).expect(200);
  expect(own.body.backups).toContainEqual(expect.objectContaining({ backup_id: created.body.backupId }));
  expect(own.body.backups[0]).not.toHaveProperty('objects');
  expect(own.body.backups[0]).not.toHaveProperty('database');
  const other = await request(app).get('/api/v1/backups').set({ ...admin, 'x-tenant-id': `other_${token}` }).expect(200);
  expect(other.body.backups).toEqual([]);
});
