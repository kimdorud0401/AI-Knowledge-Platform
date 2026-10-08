import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import { recordStatement } from './knowledge.js';
import { seedIfEmpty } from './seed.js';

type JsonRecord = Record<string, any>;

const app = createApp();
const curator = {
  'x-principal-id': 'user_knowledge_lifecycle',
  'x-clearance': 'restricted',
  'x-collections': 'col_policies,col_projects,col_product,col_security',
  'x-projects': 'prj_atlas,prj_portable,prj_nebula',
  'x-roles': 'employee,knowledge-curator',
};

function proposeCandidate(predicate: string, objectText: string): string {
  const evidence = getDb().prepare("SELECT evidence_id AS id FROM entities WHERE tenant_id='acme' AND id='prj_atlas'").get() as { id: string };
  return recordStatement({
    tenantId: 'acme',
    subjectId: 'prj_atlas',
    predicate,
    objectText,
    knowledgeType: 'Claim',
    knowledgeStatus: 'candidate',
    confidence: 0.8,
    evidenceIds: [evidence.id],
    securityLabel: 'internal',
  }).statementId;
}

async function setStatus(statementId: string, status: string) {
  return request(app)
    .patch(`/api/v1/statements/${statementId}/status`)
    .set(curator)
    .send({ status });
}

function expectStatus(responseBody: JsonRecord, statementId: string, status: string): void {
  expect(responseBody.id ?? responseBody.statement_id).toBe(statementId);
  expect(responseBody.knowledge_status ?? responseBody.status).toBe(status);
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Knowledge statement lifecycle', () => {
  it('KNO-016 permits legal status transitions, rejects an illegal skip with an RFC 9457 problem, and audits the transition', async () => {
    const statementId = proposeCandidate(`lifecycle.legal.${crypto.randomUUID()}`, 'A candidate lifecycle claim');

    const illegal = await setStatus(statementId, 'approved');
    expect(illegal.status).toBe(409);
    expect(illegal.body).toMatchObject({
      type: expect.stringMatching(/^https:\/\//),
      title: expect.any(String),
      status: 409,
      code: 'KNOWLEDGE_STATUS_TRANSITION_INVALID',
      detail: expect.any(String),
    });
    expect((getDb().prepare('SELECT knowledge_status FROM statements WHERE tenant_id = ? AND id = ?')
      .get('acme', statementId) as JsonRecord).knowledge_status).toBe('candidate');

    const validated = await setStatus(statementId, 'validated');
    expect(validated.status).toBe(200);
    expectStatus(validated.body, statementId, 'validated');

    const auditRows = getDb().prepare(`SELECT action, decision, details_json FROM audit_log
      WHERE tenant_id = ? AND resource_type = 'statement' AND resource_id = ?`).all('acme', statementId) as JsonRecord[];
    expect(auditRows.some((row) => row.decision === 'allow'
      && String(row.details_json).includes('candidate')
      && String(row.details_json).includes('validated'))).toBe(true);
  });

  it('BR-009 runs propose, validate, approve, publish, deprecate, then regenerates a distinct candidate through the status API lifecycle', async () => {
    const predicate = `lifecycle.regenerate.${crypto.randomUUID()}`;
    const claim = 'A published claim that will later be regenerated';
    const originalId = proposeCandidate(predicate, claim);

    for (const status of ['validated', 'approved', 'published', 'deprecated']) {
      const response = await setStatus(originalId, status);
      expect(response.status).toBe(200);
      expectStatus(response.body, originalId, status);
    }

    const regeneratedId = proposeCandidate(predicate, claim);
    expect(regeneratedId).not.toBe(originalId);

    const rows = getDb().prepare(`SELECT id, knowledge_status FROM statements
      WHERE tenant_id = ? AND id IN (?, ?) ORDER BY id`).all('acme', originalId, regeneratedId) as JsonRecord[];
    expect(rows).toEqual(expect.arrayContaining([
      { id: originalId, knowledge_status: 'deprecated' },
      { id: regeneratedId, knowledge_status: 'candidate' },
    ]));

    const transitionAudits = getDb().prepare(`SELECT decision FROM audit_log
      WHERE tenant_id = ? AND resource_type = 'statement' AND resource_id = ?`).all('acme', originalId) as JsonRecord[];
    expect(transitionAudits.filter((row) => row.decision === 'allow')).toHaveLength(4);
  });
});
