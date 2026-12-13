import { authenticate } from '../authn.js';
import { AuthorizationService } from '../authz.js';
import { analyzeOntology } from '../ontology-reasoning.js';
import { canReviewOntology } from '../ontology-import-access.js';
import type { Express, Request, Response } from 'express';
import { context } from '../http/context.js';
import { getSourceProvenance, reviewSourceProvenance, SourceProvenanceError } from '../source-provenance.js';
import { getKnowledgeChange, getKnowledgeChangeTarget, listKnowledgeChanges, rollbackKnowledgeChange, submitKnowledgeChange } from '../knowledge-changes.js';
import { listGroundingRules, saveGroundingRule } from '../structured-knowledge.js';
import {getFactVerifierSettings, saveFactVerifierSettings} from '../fact-verifier-settings.js';
import {listAutomaticRelationCandidates} from '../ontology-auto-verification.js';
import {diagnoseOntologyEntities} from '../ontology-diagnostics.js';
import { inferRelations } from '../ontology-inference.js';
import { diagnoseConsistency } from '../ontology-consistency.js';
import { readablePackCollection } from '../ontology-neighborhood.js';
import { portableOntologyJsonLd } from '../ontology-portable.js';
import { previewOntologyImport, readOntologyImport, submitOntologyImport } from '../ontology-import.js';
import { ontologyJsonLd } from '../ontology-jsonld.js';
import { getReadOnlyOntology, OntologyError } from '../ontology.js';
import {previewEntityRegistrations,EntityIdentityError} from '../entity-identities.js';

function curatorScope(res: Response) {
  const { principal, scope } = context(res);
  if (!canReviewOntology(principal))
    throw new OntologyError(403, 'CURATOR_REQUIRED', '검수자 권한이 필요합니다.');
  return scope;
}

function neighborhoodQuery(req: Request): [string, string | undefined] {
  const { entity_id, package_id } = req.query;
  if (typeof entity_id !== 'string' || !entity_id.trim()
    || (package_id !== undefined && (typeof package_id !== 'string' || !package_id.trim()))
    || Object.keys(req.query).some(key => !['entity_id', 'package_id'].includes(key)))
    throw new OntologyError(400, 'INVALID_ARGUMENT', '개체와 지식팩 식별자를 확인하세요.');
  return [entity_id, package_id];
}

export function registerKnowledgeChangeRoutes(app: Express,
  syncOntologyRelations: (tenantId: string, packageId: string) => Promise<unknown>): void {
  app.get('/api/v1/entity-registration-sources/:id',(req,res,next)=>{
    try {
      const {principal,scope}=context(res);
      if(principal.agent||!principal.roles.some(role=>['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role)))
        throw new SourceProvenanceError('CURATOR_REQUIRED','개체 등록 준비에는 검수자 권한이 필요합니다.',403);
      if(Object.keys(req.query).length)throw new SourceProvenanceError('INVALID_ARGUMENT','지원하지 않는 조회 조건입니다.');
      res.json(previewEntityRegistrations(scope,String(req.params.id)));
    }catch(error){next(error instanceof EntityIdentityError?new SourceProvenanceError(error.code,'검수된 JSON 원문과 개체 목록·이름 대응을 확인하세요.'):error);}
  });
  app.post('/api/v1/ontology/import/preview', async (req, res) => {
    const scope = curatorScope(res);
    if (Object.keys(req.query).length) throw new OntologyError(400, 'INVALID_ARGUMENT', '지원하지 않는 조회 조건입니다.');
    const input = await readOntologyImport(scope, req.body, false);
    res.set('Cache-Control', 'private, no-store').json(previewOntologyImport(scope, input));
  });
  app.post('/api/v1/ontology/import', async (req, res) => {
    const scope = curatorScope(res);
    if (Object.keys(req.query).length) throw new OntologyError(400, 'INVALID_ARGUMENT', '지원하지 않는 조회 조건입니다.');
    const input = await readOntologyImport(scope, req.body, true);
    const result = submitOntologyImport(context(res), input);
    if (result.approval_id) res.status(202).json(result);
    else res.status(201).json({ ...result, relation_sync: await syncOntologyRelations(scope.tenantId, input.packageId) });
  });
  app.post('/api/v1/ontology/reason', async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    const scope = curatorScope(res);
    const packageId: unknown = req.body?.package_id;
    if (Object.keys(req.query).length || !req.body || typeof req.body !== 'object' || Array.isArray(req.body)
      || Object.keys(req.body).some(key => key !== 'package_id')
      || (packageId !== undefined && (typeof packageId !== 'string' || !packageId.trim() || packageId.length > 200)))
      throw new OntologyError(400, 'INVALID_ARGUMENT', '분석할 지식팩 식별자만 지정하세요.');
    readablePackCollection(scope, packageId);
    const saved = getReadOnlyOntology(scope.tenantId, packageId);
    const analysis = await analyzeOntology(ontologyJsonLd(saved, scope.tenantId, packageId));
    const current = await authenticate(req);
    if (current.tenantId !== scope.tenantId || current.principalId !== scope.principalId || !canReviewOntology(current))
      throw new OntologyError(403, 'CURATOR_REQUIRED', '검수자 권한이 필요합니다.');
    readablePackCollection(AuthorizationService.resolveScope(current), packageId);
    if (getReadOnlyOntology(scope.tenantId, packageId).version !== saved.version)
      throw new OntologyError(409, 'OWL_VERSION_CHANGED', '분석 중 온톨로지가 변경되었습니다. 다시 분석하세요.');
    res.json({ ontology_version: saved.version, ...analysis });
  });
  app.get('/api/v1/ontology/export', (req, res) => {
    const scope = curatorScope(res);
    const packageId = req.query.package_id;
    if (Object.keys(req.query).some(key => !['package_id', 'profile'].includes(key))
      || (req.query.profile !== undefined && req.query.profile !== 'portable')
      || (packageId !== undefined && (typeof packageId !== 'string' || !packageId.trim())))
      throw new OntologyError(400, 'INVALID_ARGUMENT', '지식팩 식별자를 확인하세요.');
    readablePackCollection(scope, packageId);
    const file = req.query.profile === 'portable'
      ? portableOntologyJsonLd(scope.tenantId, packageId)
      : ontologyJsonLd(getReadOnlyOntology(scope.tenantId, packageId), scope.tenantId, packageId);
    res.set({
      'Content-Disposition': 'attachment; filename="ontology.jsonld"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).type('application/ld+json').json(file);
  });
  app.get('/api/v1/ontology/consistency', (req, res) => {
    res.json(diagnoseConsistency(curatorScope(res), ...neighborhoodQuery(req)));
  });
  app.get('/api/v1/ontology/inference', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(inferRelations(context(res).scope, ...neighborhoodQuery(req)));
  });
  app.get('/api/v1/ontology/entity-diagnostics',(req,res,next)=>{
    try {
      const scope = curatorScope(res);
      if(Object.keys(req.query).some(key=>!['package_id','limit','cursor'].includes(key)) || Object.values(req.query).some(value=>typeof value!=='string'))
        throw new OntologyError(400,'INVALID_ARGUMENT','지원하지 않는 진단 조회 조건입니다.');
      res.json(diagnoseOntologyEntities(scope,{packageId:req.query.package_id as string|undefined,limit:req.query.limit===undefined?undefined:Number(req.query.limit),cursor:req.query.cursor as string|undefined}));
    } catch(error) {next(error);}
  });
  app.get('/api/v1/ontology/relation-candidates', (req,res,next) => {
    try {
      if (Object.keys(req.query).some(key => !['limit','cursor'].includes(key)) || Object.values(req.query).some(value => typeof value !== 'string'))
        throw new SourceProvenanceError('INVALID_ARGUMENT','지원하지 않는 조회 조건입니다.');
      const {principal,scope} = context(res);
      res.json({...listAutomaticRelationCandidates(scope,{limit:req.query.limit === undefined ? undefined : Number(req.query.limit),cursor:req.query.cursor as string | undefined}),
        can_manage:!principal.agent && principal.roles.some(role => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role))});
    } catch (error) {next(error);}
  });
  app.get('/api/v1/fact-verifier/settings', (req, res, next) => {
    try {
      if (Object.keys(req.query).length) throw new SourceProvenanceError('INVALID_ARGUMENT', '지원하지 않는 조회 조건입니다.');
      const {principal, scope} = context(res); res.json(getFactVerifierSettings(principal, scope));
    } catch (error) {next(error);}
  });
  app.patch('/api/v1/fact-verifier/settings', (req, res, next) => {
    try {const {principal, scope} = context(res); res.json(saveFactVerifierSettings(principal, scope, req.body));} catch (error) {next(error);}
  });
  app.get('/api/v1/knowledge-grounding-rules', (req, res, next) => {
    try {
      if (Object.keys(req.query).length) throw new SourceProvenanceError('INVALID_ARGUMENT', '지원하지 않는 조회 조건입니다.');
      res.json(listGroundingRules(context(res).scope));
    } catch (error) {next(error);}
  });
  app.post('/api/v1/knowledge-grounding-rules', (req, res, next) => {
    try {const {principal, scope} = context(res); res.status(201).json(saveGroundingRule(principal, scope, req.body));} catch (error) {next(error);}
  });
  app.patch('/api/v1/knowledge-grounding-rules/:id', (req, res, next) => {
    try {const {principal, scope} = context(res); res.json(saveGroundingRule(principal, scope, req.body, String(req.params.id)));} catch (error) {next(error);}
  });
  app.get('/api/v1/knowledge-change-targets/:type/:id', (req, res, next) => {
    try {
      if (Object.keys(req.query).length) throw new SourceProvenanceError('INVALID_ARGUMENT', '지원하지 않는 조회 조건입니다.');
      const {principal, scope} = context(res);
      res.json(getKnowledgeChangeTarget(principal, scope, String(req.params.type), String(req.params.id)));
    } catch (error) { next(error); }
  });
  app.get('/api/v1/knowledge-changes', (req, res, next) => {
    try {
      if (Object.keys(req.query).some((key) => !['limit','cursor','status'].includes(key)) || Object.values(req.query).some((value) => typeof value !== 'string')) {
        throw new SourceProvenanceError('INVALID_ARGUMENT', '지원하지 않는 조회 조건입니다.');
      }
      const { principal, scope } = context(res);
      res.json({ ...listKnowledgeChanges(principal, scope, { limit: req.query.limit === undefined ? undefined : Number(req.query.limit), cursor: req.query.cursor as string | undefined, status: req.query.status as string | undefined }),
        can_manage: !principal.agent && principal.roles.some((role) => ['knowledge-curator','knowledge-admin','admin','platform-admin'].includes(role)) });
    } catch (error) { next(error); }
  });
  app.get('/api/v1/knowledge-changes/:id', (req, res, next) => {
    try { const { principal, scope } = context(res); res.json(getKnowledgeChange(principal, scope, String(req.params.id))); }
    catch (error) { next(error); }
  });
  app.post('/api/v1/knowledge-changes', async (req, res, next) => {
    try {
      const { principal, scope } = context(res);
      const change = await submitKnowledgeChange(principal, scope, req.body);
      res.status(change.status === 'applied' ? 201 : 202).json(change);
    } catch (error) { next(error); }
  });
  app.post('/api/v1/knowledge-changes/:id/rollback', async (req, res, next) => {
    try { const { principal, scope } = context(res); res.json(await rollbackKnowledgeChange(principal, scope, String(req.params.id))); }
    catch (error) { next(error); }
  });
  app.get('/api/v1/documents/:id/source-provenance', (req, res, next) => {
    try {
      const version = req.query.version === undefined ? undefined : Number(req.query.version);
      if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw new SourceProvenanceError('INVALID_ARGUMENT', '문서 버전을 확인하세요.');
      res.json({ source: getSourceProvenance(context(res).scope, String(req.params.id), version) });
    } catch (error) { next(error); }
  });
  app.patch('/api/v1/documents/:id/source-provenance', (req, res, next) => {
    try {
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) throw new SourceProvenanceError('INVALID_ARGUMENT', '출처 검토 정보가 필요합니다.');
      const { principal, scope } = context(res);
      res.json({ source: reviewSourceProvenance(principal, scope, String(req.params.id), req.body) });
    } catch (error) { next(error); }
  });
}
