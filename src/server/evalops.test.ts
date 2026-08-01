import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from './app.js';
import { getDb } from './db.js';
import {
  assignExperimentArm,
  checkExperimentGuardrails,
  evaluateJudgeGate,
  isJudgeGateEligible,
  recordExperimentExposures,
  recordOnlineEvalSample,
  weeklyEvaluationReport,
} from './evalops.js';
import { seedIfEmpty } from './seed.js';
import type { AnswerResponse, SecurityLabel } from '../shared/types.js';

type Headers = Record<string, string>;
type JsonRecord = Record<string, any>;

const app = createApp();
const token = crypto.randomUUID().replaceAll('-', '').slice(0, 16);
const tenantId = `ten_eval_${token}`;

function principal(
  principalId: string,
  roles = 'employee,knowledge-curator',
  clearance: SecurityLabel = 'restricted',
): Headers {
  return {
    'x-tenant-id': tenantId,
    'x-principal-id': principalId,
    'x-clearance': clearance,
    'x-collections': `col_eval_${token}`,
    'x-projects': `prj_eval_${token}`,
    'x-roles': roles,
    'x-locale': 'en-US',
  };
}

function bodyResource(body: JsonRecord, key: string): JsonRecord {
  return (body[key] && typeof body[key] === 'object' ? body[key] : body) as JsonRecord;
}

function restrictedAnswer(correlationId: string): AnswerResponse {
  return {
    answerStatus: 'supported',
    summary: 'Restricted evidence supports the answer.',
    sentences: [{ text: 'Restricted evidence supports the answer.', evidenceIds: ['ev_restricted'] }],
    evidence: [{
      evidenceId: 'ev_restricted',
      documentId: 'doc_restricted',
      documentTitle: 'Restricted test evidence',
      fragmentId: 'frag_restricted',
      quote: 'Restricted evaluation fixture.',
      location: 'p.1',
      resourceUri: 'pkp://document/doc_restricted',
      confidence: 0.99,
      securityLabel: 'restricted',
    }],
    related: [],
    plan: {
      intent: 'lookup',
      locale: 'en-US',
      normalizedQuery: 'restricted evaluation fixture',
      expandedTerms: [],
      entityIds: [],
      routes: ['keyword'],
      filters: {},
    },
    stages: [],
    correlationId,
  };
}

async function createExperiment(name: string, guardrailLatencyMs = 10_000): Promise<JsonRecord> {
  const response = await request(app)
    .post('/api/v1/eval/experiments')
    .set(principal(`admin_${token}`, 'employee,knowledge-admin'))
    .send({
      name,
      config_parameter: 'rrf_weight',
      arm_a_value: 0.8,
      arm_b_value: 1.2,
      traffic_percentage: 100,
      arm_b_percentage: 50,
      guardrail_latency_ms: guardrailLatencyMs,
    })
    .expect(201);
  return bodyResource(response.body, 'experiment');
}

async function startExperiment(experimentId: string): Promise<JsonRecord> {
  const response = await request(app)
    .post(`/api/v1/eval/experiments/${experimentId}/start`)
    .set(principal(`admin_${token}`, 'employee,knowledge-admin'))
    .send({})
    .expect(200);
  return bodyResource(response.body, 'experiment');
}

beforeAll(async () => { await seedIfEmpty(); });

describe('Evaluation operations', () => {
  it('ADM-014 samples ask traffic by query stratum, anonymizes principals, enforces reviewer clearance, and reports online/offline drift', async () => {
    const askerId = `user_sample_${token}`;
    const curatorId = `user_curator_${token}`;
    const asked = await request(app)
      .post('/api/v1/ask')
      .set(principal(askerId, 'employee'))
      .send({ question: 'How does the evaluation queue work?', locale: 'en-US' })
      .expect(200);

    const sampled = getDb().prepare(`SELECT * FROM eval_samples
      WHERE tenant_id = ? AND correlation_id = ?`).get(tenantId, asked.body.correlationId) as JsonRecord;
    expect(sampled).toBeTruthy();
    expect(sampled).toMatchObject({
      query_language: 'en',
      query_type: expect.any(String),
      stratum: expect.stringMatching(/^en:/),
      status: 'pending',
      restricted_evidence: 0,
    });
    expect(sampled.principal_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(sampled.principal_hash).not.toBe(askerId);

    const restricted = recordOnlineEvalSample({
      tenantId,
      principalId: `user_restricted_${token}`,
      question: 'Show the restricted evaluation fixture.',
      answer: restrictedAnswer(`trc_restricted_${token}`),
      sampleRate: 1,
    });
    expect(restricted).toMatchObject({ restricted_evidence: true, status: 'pending' });

    await request(app)
      .get('/api/v1/eval/samples')
      .set(principal(`user_non_curator_${token}`, 'employee'))
      .expect(403);

    const confidentialQueue = await request(app)
      .get('/api/v1/eval/samples')
      .set(principal(curatorId, 'employee,knowledge-curator', 'confidential'))
      .expect(200);
    const confidentialSamples = (confidentialQueue.body.samples || []) as JsonRecord[];
    expect(confidentialSamples.map((sample) => sample.id)).toContain(sampled.id);
    expect(confidentialSamples.map((sample) => sample.id)).not.toContain(restricted?.id);

    const restrictedQueue = await request(app)
      .get('/api/v1/eval/samples')
      .set(principal(curatorId, 'employee,knowledge-curator', 'restricted'))
      .expect(200);
    expect((restrictedQueue.body.samples as JsonRecord[]).map((sample) => sample.id)).toContain(restricted?.id);

    const verdictResponse = await request(app)
      .post(`/api/v1/eval/samples/${sampled.id}/verdict`)
      .set(principal(curatorId, 'employee,knowledge-curator', 'restricted'))
      .send({ verdict: 'agree', notes: 'The answer and cited evidence agree.' })
      .expect(200);
    const verdict = bodyResource(verdictResponse.body, 'sample');
    expect(verdict).toMatchObject({ id: sampled.id, status: 'reviewed', verdict: 'agree' });
    expect(verdict.reviewer_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(verdict.reviewer_hash).not.toBe(curatorId);

    const report = weeklyEvaluationReport({ tenantId, offlineGoldenAgreement: 0.75 });
    expect(report).toMatchObject({
      sampled: 2,
      reviewed: 1,
      pending: 1,
      online_agreement: 1,
      offline_golden_agreement: 0.75,
      drift: 0.25,
      absolute_drift: 0.25,
    });
    expect(report.strata).toEqual(expect.arrayContaining([
      expect.objectContaining({ stratum: expect.stringMatching(/^en:/), sampled: expect.any(Number) }),
    ]));
  });

  it('ADM-015 assigns a stable A/B arm within a tenant, logs every exposure, and returns comparable arm metrics without applying guardrails as variables', async () => {
    const experiment = await createExperiment(`rrf-stability-${token}`);
    expect(experiment).toMatchObject({
      id: expect.stringMatching(/^exp_/),
      config_parameter: 'rrf_weight',
      arm_a_value: 0.8,
      arm_b_value: 1.2,
      status: 'draft',
    });
    expect(await startExperiment(String(experiment.id))).toMatchObject({ status: 'running' });

    const stablePrincipal = `user_ab_stable_${token}`;
    const firstAssignment = assignExperimentArm({ tenantId, experimentId: experiment.id, principalId: stablePrincipal });
    const secondAssignment = assignExperimentArm({ tenantId, experimentId: experiment.id, principalId: stablePrincipal });
    expect(firstAssignment).toMatchObject({ arm: expect.stringMatching(/^[AB]$/), principal_hash: expect.any(String) });
    expect(secondAssignment).toEqual(firstAssignment);
    expect(firstAssignment?.principal_hash).not.toBe(stablePrincipal);

    const principalsByArm = new Map<string, string>();
    for (let index = 0; index < 200 && principalsByArm.size < 2; index += 1) {
      const principalId = `user_ab_${index}_${token}`;
      const assignment = assignExperimentArm({ tenantId, experimentId: experiment.id, principalId });
      if (assignment) principalsByArm.set(assignment.arm, principalId);
    }
    expect([...principalsByArm.keys()].sort()).toEqual(['A', 'B']);

    for (const [arm, principalId] of principalsByArm) {
      const exposures = recordExperimentExposures({
        tenantId,
        experimentId: experiment.id,
        principalId,
        correlationId: `trc_${arm}_${token}`,
        query: `evaluation experiment arm ${arm}`,
        outcomeMetric: arm === 'A' ? 0.5 : 1,
        stageLatencyMs: 20,
      });
      expect(exposures).toHaveLength(1);
      expect(exposures[0]).toMatchObject({ arm, experiment_id: experiment.id });
      expect(exposures[0].query_hash).toMatch(/^[a-f0-9]{64}$/);
    }

    const resultsResponse = await request(app)
      .get(`/api/v1/eval/experiments/${experiment.id}/results`)
      .set(principal(`admin_${token}`, 'employee,knowledge-admin'))
      .expect(200);
    const results = bodyResource(resultsResponse.body, 'results');
    expect(results.arms).toMatchObject({
      A: { exposures: 1, average_metric: 0.5 },
      B: { exposures: 1, average_metric: 1 },
    });
    expect(results.comparison).toMatchObject({ metric_delta_b_minus_a: 0.5 });

    const stoppedResponse = await request(app)
      .post(`/api/v1/eval/experiments/${experiment.id}/stop`)
      .set(principal(`admin_${token}`, 'employee,knowledge-admin'))
      .send({ reason: 'Enough exposure for comparison.' })
      .expect(200);
    expect(bodyResource(stoppedResponse.body, 'experiment')).toMatchObject({
      status: 'stopped',
      stopped_reason: 'Enough exposure for comparison.',
    });

    const forbidden = await request(app)
      .post('/api/v1/eval/experiments')
      .set(principal(`admin_${token}`, 'employee,knowledge-admin'))
      .send({
        name: `invalid-guardrail-variable-${token}`,
        config_parameter: 'acl_leak_indicator',
        arm_a_value: 0,
        arm_b_value: 1,
        traffic_percentage: 100,
      })
      .expect(400);
    expect(forbidden.body.code).toBe('EXPERIMENT_GUARDRAIL_VARIABLE_FORBIDDEN');
  });

  it('ADM-015 auto-stops a running experiment and records breaches when ACL or latency guardrails fail', async () => {
    const experiment = await createExperiment(`rrf-guardrail-${token}`, 100);
    await startExperiment(String(experiment.id));

    const check = checkExperimentGuardrails({
      tenantId,
      experimentId: experiment.id,
      principalId: `guardrail_monitor_${token}`,
      correlationId: `trc_guardrail_${token}`,
      aclLeakIndicator: 1,
      stageLatencyMs: 101,
    });
    expect(check).toMatchObject({ breached: true, stopped: true });
    expect(check.reasons).toHaveLength(2);

    const persisted = getDb().prepare(`SELECT status, stopped_reason FROM experiments
      WHERE tenant_id = ? AND id = ?`).get(tenantId, experiment.id) as JsonRecord;
    expect(persisted.status).toBe('stopped');
    expect(persisted.stopped_reason).toMatch(/ACL leak/i);
    expect(persisted.stopped_reason).toMatch(/latency/i);

    const resultsResponse = await request(app)
      .get(`/api/v1/eval/experiments/${experiment.id}/results`)
      .set(principal(`admin_${token}`, 'employee,knowledge-admin'))
      .expect(200);
    const results = bodyResource(resultsResponse.body, 'results');
    expect(results.guardrails).toMatchObject({
      breach_count: 2,
      acl_leak_breaches: 1,
      stage_latency_breaches: 1,
    });
  });

  it('ADM-016 calibrates rubric/model-versioned judges at the 0.8 threshold and skips excluded judges in gates', async () => {
    const admin = principal(`judge_admin_${token}`, 'employee,knowledge-admin');
    const weakResponse = await request(app)
      .post('/api/v1/judges')
      .set(admin)
      .send({ name: `weak-judge-${token}`, rubric_version: 'rubric-2', model_version: 'model-7' })
      .expect(201);
    const weakJudge = bodyResource(weakResponse.body, 'judge');
    expect(weakJudge).toMatchObject({
      id: expect.stringMatching(/^jdg_/),
      rubric_version: 'rubric-2',
      model_version: 'model-7',
      excluded_from_gates: false,
    });

    const weakCalibrationResponse = await request(app)
      .post(`/api/v1/judges/${weakJudge.id}/calibrate`)
      .set(admin)
      .send({
        human_labels: ['pass', 'pass', 'fail', 'pass', 'fail'],
        judge_labels: ['pass', 'fail', 'fail', 'fail', 'pass'],
      })
      .expect(200);
    const weakCalibration = bodyResource(weakCalibrationResponse.body, 'calibration');
    expect(weakCalibration).toMatchObject({
      agreement_count: 2,
      sample_count: 5,
      agreement_rate: 0.4,
      threshold: 0.8,
      excluded_from_gates: true,
    });
    expect(isJudgeGateEligible(tenantId, weakJudge.id)).toBe(false);

    const strongResponse = await request(app)
      .post('/api/v1/judges')
      .set(admin)
      .send({ name: `strong-judge-${token}`, rubric_version: 'rubric-2', model_version: 'model-8' })
      .expect(201);
    const strongJudge = bodyResource(strongResponse.body, 'judge');
    const strongCalibrationResponse = await request(app)
      .post(`/api/v1/judges/${strongJudge.id}/calibrate`)
      .set(admin)
      .send({ human_labels: ['pass', 'fail', 'pass', 'fail', 'pass'], judge_labels: ['pass', 'fail', 'pass', 'fail', 'pass'] })
      .expect(200);
    expect(bodyResource(strongCalibrationResponse.body, 'calibration')).toMatchObject({
      agreement_rate: 1,
      excluded_from_gates: false,
    });
    expect(isJudgeGateEligible(tenantId, strongJudge.id)).toBe(true);

    const gate = evaluateJudgeGate({
      tenantId,
      assessments: [
        { judgeId: weakJudge.id, passed: false },
        { judgeId: strongJudge.id, passed: true },
      ],
    });
    expect(gate).toMatchObject({
      passed: true,
      eligible_assessment_count: 1,
      considered_judge_ids: [strongJudge.id],
      skipped_judge_ids: [weakJudge.id],
    });
  });
});
