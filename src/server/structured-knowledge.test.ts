import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import request from 'supertest';
import {createApp} from './app.js';
import {getDb} from './db.js';
import {config} from './config.js';
import {id, nowIso,sha256} from './id.js';
import {canonicalJson} from './supplychain.js';
import {AuthorizationService} from './authz.js';
import {createLocalSession} from './local-auth.js';
import {authenticateAgentToken, createAgentConnection} from './agent-auth.js';
import {ingestDocument, deleteDocumentCascade} from './ingest.js';
import {getSourceProvenance, reviewSourceProvenance} from './source-provenance.js';
import {getEffectiveOntology, proposeOntologyExtension, validateOntologyPayload} from './ontology.js';
import {factVerifier, verifyProposedClaims} from './fact-verifier.js';
import {getKnowledgeChange, getKnowledgeChangeTarget, rollbackKnowledgeChange, submitKnowledgeChange} from './knowledge-changes.js';
import {getGroundingRule, saveGroundingRule, structuredState, structuredVisibilityRevision} from './structured-knowledge.js';
import {listStatements} from './knowledge.js';
import {getGraph} from './graph.js';
import {relationVisible, statementVisible} from './knowledge-visibility.js';
import {validateStructuredPackage, importedStructuredFact} from './structured-package.js';
import {exportKnowledgePackage, importKnowledgePackage, verifyKnowledgePackage} from './packages.js';
import {referencedResourcesVisible} from './task-runtime.js';
import type {Principal} from '../shared/types.js';

type Row = Record<string, any>;
const app = createApp(), oldMode = config.authMode;
beforeAll(() => {config.authMode = 'local';});
afterAll(() => {config.authMode = oldMode;});
async function fixture(tenantId = 'acme') {
  if (tenantId !== 'acme') getDb().prepare('INSERT INTO tenants(id,name,created_at,updated_at) VALUES (?,?,?,?)').run(tenantId,tenantId,nowIso(),nowIso());
  const userId = id('structured_user'), collectionId = id('structured_collection');
  const principal: Principal = {tenantId, principalId: userId, displayName: '검수자', roles: ['employee','knowledge-curator'],
    collectionIds: [collectionId], projectIds: [], clearance: 'confidential', locale: 'ko-KR'};
  const scope = AuthorizationService.resolveScope(principal), db = getDb();
  db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES(?,?,?,?,'검수자','test-only',?,?,'[]','confidential','active',?,?)`)
    .run(userId,tenantId,userId,`${userId}@example.test`,JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),nowIso(),nowIso());
  const cookie = `paikp_session=${createLocalSession(userId).token}`;
  const names = [`System_${id('alpha')}`,`System_${id('beta')}`], entityIds = [id('ent'),id('ent')];
  for (let index = 0; index < 2; index++) db.prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,created_at,updated_at)
    VALUES(?,?,'System',?,'published','internal',?,?)`).run(entityIds[index],tenantId,names[index],nowIso(),nowIso());
  const relationText = `${names[0]} uses ${names[1]}.`, statementText = `${names[0]} inspection interval is 7 days.`;
  const input = {tenantId, principalId: userId, collectionId, title: `운영 원문 ${userId}`, filename: 'operations.md', mimeType: 'text/markdown',
    actingPrincipal: principal, accessScope: scope, securityLabel: 'internal' as const};
  // Builtin relation verification requires an independent assertion; unrelated prose needs semantic review.
  const source = await ingestDocument({...input, buffer: Buffer.from(relationText)});
  const statementSource = await ingestDocument({...input, title: input.title+' statement', buffer: Buffer.from(statementText)});
  const proof = db.prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(source.documentId)!;
  const anchor = {evidence_id: proof.id,document_version: 1,content_hash: source.contentHash,quote: proof.content};
  const statementProof = db.prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(statementSource.documentId)!;
  const statementAnchor = {evidence_id:statementProof.id,document_version:1,content_hash:statementSource.contentHash,quote:statementProof.content};
  const review = (edits: Row = {}) => [source,statementSource].forEach(item => reviewSourceProvenance(principal,scope,item.documentId,{revision: getSourceProvenance(scope,item.documentId)!.revision,
    reason: '원문 내용과 직접 관측 기록을 대조했습니다.',trust_level: 'verified',source_class: 'primary',content_origin: 'human',...edits}));
  review();
  if (!getEffectiveOntology(tenantId).properties.includes('inspection_interval')) proposeOntologyExtension(tenantId,principal,
    {scope_type:'tenant',description:'점검 간격 속성',properties:['inspection_interval'],change_kind:'addition'},id('trc'));
  const statementRule = saveGroundingRule(principal,scope,{target_type:'statement',predicate:'inspection_interval',template:'{subject} inspection interval is {object}.',
    cardinality:'one',reason:'주어는 대상 시스템이며 값은 원문에 명시된 점검 간격입니다.'});
  const relationRule = getGroundingRule(tenantId,'core:USES:1')!;
  const propose = (type: 'relation'|'statement' = 'relation', edits: Row = {}): Row => ({target_type:type,request_key:id('proposal'),
    grounding_rule_id:(type === 'relation' ? relationRule : statementRule).id,grounding_rule_revision:(type === 'relation' ? relationRule : statementRule).revision,
    claims:[{id:'fact',text:type === 'relation' ? relationText : statementText,evidence:[type === 'relation' ? anchor : statementAnchor]}],
    ...(type === 'relation' ? {relation:{source_id:entityIds[0],target_id:entityIds[1],type:'USES'}} : {statement:{subject_id:entityIds[0],predicate:'inspection_interval',object_text:'7 days'}}),...edits});
  const agent = () => {
    const credentials = createAgentConnection(principal,{name:'원격 사실 검증',scopes:['knowledge:read','knowledge:propose']});
    const remote = authenticateAgentToken(credentials.access_token);
    return {...credentials,principal:remote,scope:AuthorizationService.resolveScope(remote)};
  };
  return {principal,scope,cookie,input,source,statementSource,anchor,review,names,entityIds,relationText,statementText,propose,statementRule,relationRule,agent};
}
const stored = (type: string, targetId: string) => getDb().prepare(`SELECT * FROM ${type === 'relation' ? 'relations' : 'statements'} WHERE id=?`).get(targetId) as Row;

describe('grounded structured knowledge', () => {
  it('holds a direct relation proposal when its exact quote leaves surrounding context unresolved',async()=>{
    const f=await fixture(),source=await ingestDocument({...f.input,title:'Contextual record',buffer:Buffer.from(`The next statement is incorrect.\n${f.relationText}`)});
    reviewSourceProvenance(f.principal,f.scope,source.documentId,{revision:getSourceProvenance(f.scope,source.documentId)!.revision,
      trust_level:'verified',source_class:'primary',content_origin:'human',reason:'Reviewed synthetic record.'});
    const evidence=getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(source.documentId)!;
    const proposal=f.propose();proposal.claims[0].evidence=[{evidence_id:evidence.id,document_version:1,content_hash:source.contentHash,quote:evidence.content}];
    const change=await submitKnowledgeChange(f.principal,f.scope,proposal);
    expect(change.status).toBe('held');expect(change.verification.claims[0].reasons).toContain('SEMANTIC_REVIEW_REQUIRED');
    expect(change.target_id).toBeNull();
  });

  it('preserves pre-properties entity bindings while invalidating genuinely changed properties',async()=>{
    const f=await fixture(),change=await submitKnowledgeChange(f.principal,f.scope,f.propose());
    expect(change.status).toBe('applied');
    const row=stored('relation',String(change.target_id)),proof=JSON.parse(row.verification_json);
    for(const binding of proof.bindings) {
      const entity=getDb().prepare('SELECT * FROM entities WHERE id=?').get(binding.id) as Row;
      delete entity.properties_json;
      binding.revision=sha256(canonicalJson(entity));
    }
    getDb().prepare('UPDATE relations SET verification_json=? WHERE id=?').run(JSON.stringify(proof),row.id);
    expect(relationVisible(f.scope,stored('relation',row.id))).toBe(true);
    getDb().prepare('UPDATE entities SET properties_json=? WHERE id=?').run('{"capacity":300}',f.entityIds[0]);
    expect(relationVisible(f.scope,stored('relation',row.id))).toBe(false);
  });
  it('shares remote REST/MCP rules, automatically publishes a supported relation, and retries without duplicates', async () => {
    const f = await fixture(), remote = f.agent(), auth = `Bearer ${remote.access_token}`, proposal = f.propose();
    const rules = (await request(app).get('/api/v1/knowledge-grounding-rules').set('Authorization',auth).expect(200)).body;
    const rpc = async (name: string, args: Row) => (await request(app).post('/mcp').set('Authorization',auth)
      .send({jsonrpc:'2.0',id:id('rpc'),method:'tools/call',params:{name,arguments:args}}).expect(200)).body;
    expect((await rpc('knowledge.get_grounding_rules',{})).result.structuredContent.data).toEqual(rules);
    const change = (await request(app).post('/api/v1/knowledge-changes').set('Authorization',auth).send(proposal).expect(201)).body;
    expect(change).toMatchObject({status:'applied',after:{source_id:f.entityIds[0],target_id:f.entityIds[1],type:'USES',status:'published'}});
    expect(change.verification.grounding.rendered).toBe(f.relationText);
    const retry = await rpc('knowledge.propose_change',proposal);
    expect(retry.result.structuredContent.data.id).toBe(change.id);
    const target = (await request(app).get(`/api/v1/knowledge-change-targets/relation/${change.target_id}`).set('Authorization',auth).expect(200)).body;
    expect(target.revision).toBe(change.applied_revision);
    expect(getGraph(remote.scope,{rootId:f.entityIds[0]}).edges.some(edge=>edge.id===change.target_id)).toBe(true);
    expect(getDb().prepare("SELECT count(*) AS n FROM audit_log WHERE resource_id=? AND action='knowledge.change.auto_apply'").get(change.id)!.n).toBe(1);
    await request(app).post('/api/v1/knowledge-grounding-rules').set('Authorization',auth).send({}).expect(403);
  });

  it('holds a reversed edge even though the quoted source and claim both pass the source fact gate', async () => {
    const f = await fixture(), proposal = f.propose('relation',{relation:{source_id:f.entityIds[1],target_id:f.entityIds[0],type:'USES'}});
    expect(verifyProposedClaims(f.scope,proposal.claims).passed).toBe(true);
    const result = await submitKnowledgeChange(f.principal,f.scope,proposal);
    expect(result.status).toBe('held'); expect(result.verification.hold_reasons).toContain('STRUCTURED_MEANING_MISMATCH');
    expect(result.target_id).toBeNull();
  });

  it('automatically applies a statement and rejects both tuple-only and quoted-claim numeric distortions', async () => {
    const f = await fixture();
    const change = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement'));
    expect(change.status).toBe('applied');
    expect(listStatements(f.scope,{subjectId:f.entityIds[0]})).toEqual(expect.arrayContaining([expect.objectContaining({id:change.target_id,object_text:'7 days',knowledge_status:'published'})]));
    for (const distortText of [false,true]) {
      const proposal = f.propose('statement',{statement:{subject_id:f.entityIds[0],predicate:'inspection_interval',object_text:'70 days'}});
      if (distortText) proposal.claims[0].text = proposal.claims[0].text.replace('7 days','70 days');
      const held = await submitKnowledgeChange(f.principal,f.scope,proposal);
      expect(held.status).toBe('held');
      expect(distortText ? held.verification.claims[0].reasons : held.verification.hold_reasons).toContain(distortText ? 'NUMBER_DATE_OR_UNIT_MISMATCH' : 'STRUCTURED_MEANING_MISMATCH');
    }
    expect(stored('statement',change.target_id).object_text).toBe('7 days');
  });

  it('does not allow Agent-controlled grammars, undeclared properties, or stale rule revisions to confer support', async () => {
    const f = await fixture(), remote = f.agent();
    expect(()=>saveGroundingRule(remote.principal,remote.scope,{target_type:'statement'})).toThrow(/관리자/u);
    const ruleInput = {target_type:'statement',predicate:'unknown_property',template:'{subject} means {object}.',cardinality:'one',reason:'수집된 문장의 의미를 확인했습니다.'};
    expect(()=>saveGroundingRule(f.principal,f.scope,ruleInput)).toThrow(/온톨로지/u);
    for (const edits of [{grounding_rule_revision:'0'.repeat(64)}, {grounding_rule_id:'invented-rule'}, {grounding_rule_id:f.statementRule.id,grounding_rule_revision:f.statementRule.revision}]) {
      const change = await submitKnowledgeChange(f.principal,f.scope,f.propose('relation',edits));
      expect(change.status).toBe('held'); expect(change.verification.hold_reasons).toContain('GROUNDING_RULE_UNAVAILABLE');
    }
    await request(app).post('/api/v1/knowledge-changes').set('Cookie',f.cookie).send(f.propose('relation',{statement:{subject_id:f.entityIds[0],predicate:'inspection_interval',object_text:'7 days'}})).expect(400);
  });

  it('rechecks subject identity, ontology, grammar and account authorization after asynchronous verification', async () => {
    for (const kind of ['entity','ontology','rule','account']) {
      const f = await fixture();
      const spy = vi.spyOn(factVerifier,'verify').mockImplementationOnce(async (scope,claims,asOf,options) => {
        const result = verifyProposedClaims(scope,claims,asOf,options);
        if (kind === 'entity') getDb().prepare('UPDATE entities SET name=? WHERE id=?').run('Changed system',f.entityIds[0]);
        if (kind === 'ontology') proposeOntologyExtension('acme',f.principal,{scope_type:'tenant',description:'추가 속성',properties:[id('property')],change_kind:'addition'},id('trc'));
        if (kind === 'rule') saveGroundingRule(f.principal,f.scope,{target_type:'statement',predicate:'inspection_interval',template:f.statementRule.template,cardinality:'one',enabled:false,
          revision:f.statementRule.revision,reason:'이 문장 규칙은 사용 중단합니다.'},f.statementRule.id);
        if (kind === 'account') getDb().prepare("UPDATE local_users SET status='disabled' WHERE id=?").run(f.principal.principalId);
        return result;
      });
      try {
        const change = await submitKnowledgeChange(f.principal,f.scope,f.propose(kind === 'rule' ? 'statement' : 'relation'));
        expect(change.status).toBe('held'); expect(change.target_id).toBeNull();
        expect(change.verification.hold_reasons).toContain(kind === 'account' ? 'AUTHORIZATION_CHANGED' : 'STRUCTURED_CONTEXT_CHANGED');
      } finally {spy.mockRestore();}
    }
  });

  it('holds a homonymous entity binding without revealing the other entity', async () => {
    const f = await fixture();
    getDb().prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,created_at,updated_at) VALUES(?,'acme','System',?,'published','restricted',?,?)`)
      .run(id('private_entity'),f.names[0],nowIso(),nowIso());
    const held = await submitKnowledgeChange(f.principal,f.scope,f.propose());
    expect(held).toMatchObject({status:'held',verification:{hold_reasons:['STRUCTURED_ENTITY_UNAVAILABLE']}});
    expect(JSON.stringify(held)).not.toContain('STRUCTURED_ENTITY_AMBIGUOUS');
    expect(JSON.stringify(held)).not.toContain('private_entity');
  });

  it('redacts a recorded ambiguity when the current reader cannot see the other entity', async () => {
    const f = await fixture();
    getDb().prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,created_at,updated_at) VALUES(?,'acme','System',?,'published','confidential',?,?)`)
      .run(id('private_entity'),f.names[0],nowIso(),nowIso());
    const held = await submitKnowledgeChange(f.principal,f.scope,f.propose());
    expect(held.verification.hold_reasons).toContain('STRUCTURED_ENTITY_AMBIGUOUS');
    const reader = {...f.principal,clearance:'internal' as const};
    const review = getKnowledgeChange(reader,AuthorizationService.resolveScope(reader),held.id);
    expect(review.verification.hold_reasons).toEqual(['STRUCTURED_ENTITY_UNAVAILABLE']);
    expect(JSON.stringify(review)).not.toContain('STRUCTURED_ENTITY_AMBIGUOUS');
  });

  it('blocks a stored proposal task and its export after the owner loses access to a homonym', async () => {
    const f = await fixture();
    getDb().prepare(`INSERT INTO entities(id,tenant_id,type,name,status,security_label,created_at,updated_at) VALUES(?,'acme','System',?,'published','confidential',?,?)`)
      .run(id('private_entity'),f.names[0],nowIso(),nowIso());
    const task = await request(app).post('/api/v1/tasks').set('Cookie',f.cookie)
      .send({tool:'knowledge.propose_change',args:f.propose()}).expect(202);
    const path = `/api/v1/tasks/${task.body.task_id}`;
    await vi.waitFor(async () => {
      const status = await request(app).get(path).set('Cookie',f.cookie).expect(200);
      expect(status.body.status).toBe('succeeded');
    }, {timeout:5000});
    const initial = await request(app).get(path+'/result').set('Cookie',f.cookie).expect(200);
    expect(initial.body.result.data.verification.hold_reasons).toContain('STRUCTURED_ENTITY_AMBIGUOUS');
    getDb().prepare("UPDATE local_users SET clearance='internal' WHERE id=?").run(f.principal.principalId);
    for (const suffix of ['/result','/export?format=json','/export']) {
      const response = await request(app).get(path+suffix).set('Cookie',f.cookie).expect(403);
      expect(response.body.code).toBe('TASK_RESULT_SCOPE_CHANGED');
      expect(response.text).not.toContain('STRUCTURED_ENTITY_AMBIGUOUS');
    }
  });

  it('holds existing factual conflicts and concurrent duplicate proposals without replacing the current fact', async () => {
    const f = await fixture();
    getDb().prepare(`INSERT INTO statements(id,tenant_id,subject_id,predicate,object_text,knowledge_type,knowledge_status,confidence,evidence_ids_json,security_label,created_at)
      VALUES(?,'acme',?,'inspection_interval','8 days','Fact','approved',1,?,'internal',?)`)
      .run(id('manual_fact'),f.entityIds[0],JSON.stringify([f.anchor.evidence_id]),nowIso());
    const held = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement'));
    expect(held.status).toBe('held'); expect(held.verification.hold_reasons).toContain('STRUCTURED_FACT_CONFLICT');
    const results = await Promise.all([submitKnowledgeChange(f.principal,f.scope,f.propose()),submitKnowledgeChange(f.principal,f.scope,f.propose())]);
    expect(results.map(result=>result.status).sort()).toEqual(['applied','held']);
    expect(results.find(result=>result.status==='held')!.verification.hold_reasons).toContain('STRUCTURED_FACT_EXISTS');
  });

  it('preserves conflicting user edits even when they invalidate an earlier structured attestation', async () => {
    const f = await fixture(), change = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement'));
    getDb().prepare("UPDATE statements SET object_text='8 days' WHERE id=?").run(change.target_id);
    const target = getKnowledgeChangeTarget(f.principal,f.scope,'statement',change.target_id);
    const held = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement',{target_id:target.target_id,base_revision:target.revision}));
    expect(held.status).toBe('held'); expect(held.verification.hold_reasons).toContain('STRUCTURED_FACT_CONFLICT');
    expect(stored('statement',change.target_id).object_text).toBe('8 days');
  });

  it('rechecks proof expiry at commit for both statement and relation proposals', async () => {
    for (const type of ['statement','relation'] as const) {
      const f = await fixture(), instant = Date.now(); f.review({valid_to:new Date(instant+1000).toISOString()});
      const spy = vi.spyOn(factVerifier,'verify').mockImplementationOnce(async (scope,claims,asOf,options) => {
        const result = verifyProposedClaims(scope,claims,asOf,options); expect(result.passed).toBe(true);
        vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(instant+2000); return result;
      });
      try {
        const held = await submitKnowledgeChange(f.principal,f.scope,f.propose(type));
        expect(held.status).toBe('held'); expect(held.verification.hold_reasons).toContain('SOURCE_CHANGED_DURING_VERIFICATION');
      } finally {spy.mockRestore();vi.useRealTimers();}
    }
  });

  it('updates an outdated statement with a newly verified source and restores an expired old version only as deprecated', async () => {
    const f = await fixture(), initial = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement'));
    const updateSource = await ingestDocument({...f.input,documentId:f.statementSource.documentId,buffer:Buffer.from(f.statementText.replace('7 days','8 days'))});
    f.review();
    const evidence = getDb().prepare(`SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id
      JOIN document_versions v ON v.id=f.version_id WHERE e.document_id=? AND v.version=2`).get(f.statementSource.documentId)!;
    const target = getKnowledgeChangeTarget(f.principal,f.scope,'statement',initial.target_id);
    const proposal = f.propose('statement',{target_id:initial.target_id,base_revision:target.revision,
      statement:{subject_id:f.entityIds[0],predicate:'inspection_interval',object_text:'8 days'},
      claims:[{id:'fact',text:f.statementText.replace('7 days','8 days'),evidence:[{evidence_id:evidence.id,document_version:2,content_hash:updateSource.contentHash,quote:evidence.content}]}]});
    const updated = await submitKnowledgeChange(f.principal,f.scope,proposal);
    expect(updated.status).toBe('applied'); expect(stored('statement',initial.target_id).object_text).toBe('8 days');
    expect((await rollbackKnowledgeChange(f.principal,f.scope,updated.id)).status).toBe('rolled_back');
    expect(stored('statement',initial.target_id)).toMatchObject({object_text:'7 days',knowledge_status:'deprecated',superseded:1});
    expect(listStatements(f.scope,{subjectId:f.entityIds[0]})).toEqual([]);
  });

  it.each(['update','delete'])('keeps every independent proof in access checks and retires a relation after %s of its second source', async (operation) => {
    const f = await fixture(); f.review({source_class:'secondary',origin_group:'first-publisher'});
    const secondCollection = id('second_collection'); f.principal.collectionIds.push(secondCollection);
    getDb().prepare('UPDATE local_users SET collection_ids_json=? WHERE id=?').run(JSON.stringify(f.principal.collectionIds),f.principal.principalId);
    const scope = AuthorizationService.resolveScope(f.principal);
    const second = await ingestDocument({...f.input,collectionId:secondCollection,accessScope:scope,title:'독립된 두 번째 기록',buffer:Buffer.from(`${f.relationText}\n`)});
    reviewSourceProvenance(f.principal,scope,second.documentId,{revision:getSourceProvenance(scope,second.documentId)!.revision,trust_level:'verified',source_class:'secondary',content_origin:'human',origin_group:'second-publisher',reason:'독립적으로 작성된 원문을 직접 대조했습니다.'});
    const evidence = getDb().prepare('SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id WHERE e.document_id=?').get(second.documentId)!;
    const proposal = f.propose(); proposal.claims[0].evidence.push({evidence_id:evidence.id,document_version:1,content_hash:second.contentHash,quote:evidence.content});
    const change = await submitKnowledgeChange(f.principal,scope,proposal);
    expect(change.status).toBe('applied'); expect(relationVisible(scope,stored('relation',change.target_id))).toBe(true);
    const narrow = AuthorizationService.resolveScope({...f.principal,collectionIds:[f.input.collectionId]});
    expect(relationVisible(narrow,stored('relation',change.target_id))).toBe(false);
    expect(getGraph(narrow,{rootId:f.entityIds[0]}).edges.some(edge=>edge.id===change.target_id)).toBe(false);
    expect(referencedResourcesVisible(narrow,change)).toBe(false);
    expect(referencedResourcesVisible(scope,change)).toBe(true);
    expect(()=>getKnowledgeChange(f.principal,narrow,change.id)).toThrow(/찾을/u);
    expect(structuredVisibilityRevision(narrow)).not.toBe(structuredVisibilityRevision(scope));
    if (operation === 'delete') deleteDocumentCascade({tenantId:'acme',documentId:second.documentId,principalId:f.principal.principalId,correlationId:id('trc')});
    else await ingestDocument({...f.input,documentId:second.documentId,collectionId:secondCollection,accessScope:scope,title:'두 번째 기록 갱신',buffer:Buffer.from(`${f.relationText}\n\n독립 관측 기록의 수정 버전.`)});
    expect(stored('relation',change.target_id).status).toBe('deprecated');
    expect(structuredState(stored('relation',change.target_id),'relation')?.stale).toBe(true);
    expect(getKnowledgeChange(f.principal,scope,change.id).after.label).toBe(f.relationText);
  });

  it('withdraws structured facts after provenance, entity, or rule changes and keeps review history', async () => {
    for (const type of ['statement','relation'] as const) {
      const f = await fixture(), change = await submitKnowledgeChange(f.principal,f.scope,f.propose(type));
      expect(change.status).toBe('applied');
      f.review({trust_level:'disputed'});
      const row = stored(type,change.target_id);
      expect(structuredState(row,type)).toMatchObject({stale:true,reason:'SOURCE_TRUST_CHANGED'});
      expect(type === 'statement' ? statementVisible(f.scope,row) : relationVisible(f.scope,row)).toBe(false);
      expect(getKnowledgeChange(f.principal,f.scope,change.id).structured_review).toMatchObject({stale:true,is_current:true});
    }
    const f = await fixture(), change = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement'));
    saveGroundingRule(f.principal,f.scope,{target_type:'statement',predicate:'inspection_interval',template:f.statementRule.template,cardinality:'one',enabled:false,revision:f.statementRule.revision,reason:'검토 후 문장 규칙을 중지합니다.'},f.statementRule.id);
    expect(structuredState(stored('statement',change.target_id),'statement')).toMatchObject({stale:true,reason:'GROUNDING_RULE_CHANGED'});
  });

  it('expires current evidence while preserving explicitly dated facts only in their historical window', async () => {
    const f = await fixture(), instant = Date.now(), past = new Date(instant-60000).toISOString();
    f.review({valid_to:new Date(instant+60000).toISOString()});
    const current = await submitKnowledgeChange(f.principal,f.scope,f.propose('relation'));
    const historical = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement',{as_of:past}));
    expect(current.status).toBe('applied'); expect(historical.status).toBe('applied');
    expect(listStatements(f.scope,{subjectId:f.entityIds[0]}).some(row=>row.id===historical.target_id)).toBe(false);
    vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(instant+120000);
    try {
      expect(relationVisible(f.scope,stored('relation',current.target_id))).toBe(false);
      expect(listStatements(f.scope,{subjectId:f.entityIds[0],asOf:past}).some(row=>row.id===historical.target_id)).toBe(true);
    } finally {vi.useRealTimers();}
  });

  it('accepts exact decimal values but cannot silently widen a historical fact into the present', async () => {
    const f = await fixture(), at = new Date(Date.now()-60000).toISOString();
    const updated = await ingestDocument({...f.input,documentId:f.statementSource.documentId,buffer:Buffer.from(f.statementText.replace('7 days','7.5 days'))}); f.review();
    const evidence = getDb().prepare(`SELECT e.id,f.content FROM evidence e JOIN fragments f ON f.id=e.fragment_id JOIN document_versions v ON v.id=f.version_id
      WHERE e.document_id=? AND v.version=2`).get(f.statementSource.documentId)!;
    const change = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement',{as_of:at,statement:{subject_id:f.entityIds[0],predicate:'inspection_interval',object_text:'7.5 days'},
      claims:[{id:'fact',text:f.statementText.replace('7 days','7.5 days'),evidence:[{evidence_id:evidence.id,document_version:2,content_hash:updated.contentHash,quote:evidence.content}]}]}));
    expect(change.status).toBe('applied');
    expect(listStatements(f.scope,{subjectId:f.entityIds[0],asOf:at}).some(row=>row.id===change.target_id)).toBe(true);
    getDb().prepare('UPDATE statements SET valid_to=NULL WHERE id=?').run(change.target_id);
    expect(structuredState(stored('statement',change.target_id),'statement')).toMatchObject({stale:true,reason:'STRUCTURED_PAYLOAD_CHANGED'});
    expect(listStatements(f.scope,{subjectId:f.entityIds[0]})).toEqual([]);
    expect(getKnowledgeChange(f.principal,f.scope,change.id).structured_review.is_current).toBe(false);
  });

  it('restores a changed version, rejects overwrite races, and rolls back creations without publishing stale facts', async () => {
    for (const type of ['relation','statement'] as const) {
      const f = await fixture(), initial = await submitKnowledgeChange(f.principal,f.scope,f.propose(type));
      const target = getKnowledgeChangeTarget(f.principal,f.scope,type,initial.target_id);
      const update = await submitKnowledgeChange(f.principal,f.scope,f.propose(type,{target_id:target.target_id,base_revision:target.revision}));
      expect(update.status).toBe('applied');
      await expect(submitKnowledgeChange(f.principal,f.scope,f.propose(type,{target_id:target.target_id,base_revision:target.revision}))).rejects.toMatchObject({code:'TARGET_REVISION_CONFLICT'});
      expect((await rollbackKnowledgeChange(f.principal,f.scope,update.id)).status).toBe('rolled_back');
      expect(stored(type,initial.target_id)).toEqual(target.snapshot);
      const remote = f.agent(); await expect(rollbackKnowledgeChange(remote.principal,remote.scope,initial.id)).rejects.toMatchObject({code:'HUMAN_REVIEW_REQUIRED'});
      expect((await rollbackKnowledgeChange(f.principal,f.scope,initial.id)).status).toBe('rolled_back');
      expect(type === 'relation' ? getGraph(f.scope,{rootId:f.entityIds[0]}).edges.some(row=>row.id===initial.target_id) : listStatements(f.scope,{subjectId:f.entityIds[0]}).some(row=>row.id===initial.target_id)).toBe(false);
    }
  });

  it('preserves proof ancestry during transfer and cannot reuse a foreign verification as local authority', async () => {
    const f = await fixture(), change = await submitKnowledgeChange(f.principal,f.scope,f.propose());
    const row = stored('relation',change.target_id), db = getDb();
    const knowledge = {relations:[row],statements:[],entities:f.entityIds.map(entityId=>({id:entityId})),provenance:{
      evidence:db.prepare('SELECT * FROM evidence WHERE document_id=?').all(f.source.documentId),fragments:db.prepare('SELECT * FROM fragments WHERE document_id=?').all(f.source.documentId),
      document_versions:db.prepare('SELECT * FROM document_versions WHERE document_id=?').all(f.source.documentId)}};
    expect(()=>validateStructuredPackage(knowledge,'1.2.0')).not.toThrow();
    expect(()=>validateStructuredPackage(knowledge,'1.1.0')).toThrow(/1.2.0/u);
    expect(()=>validateStructuredPackage({...knowledge,provenance:{...knowledge.provenance,evidence:[]}},'1.2.0',true)).toThrow(/all endpoint/u);
    const imported = importedStructuredFact(row,'relation');
    expect(imported.status).toBe('candidate'); expect(structuredState(imported,'relation')).toMatchObject({stale:true,reason:'IMPORTED_FACT_REQUIRES_VERIFICATION'});
    expect(JSON.parse(imported.verification_json).sources).toEqual(JSON.parse(row.verification_json).sources);
  });

  it('roundtrips real signed packages with all structured proofs and requires a new local verification', async () => {
    const f = await fixture(id('structured_export_tenant'));
    const relation = await submitKnowledgeChange(f.principal,f.scope,f.propose()), statement = await submitKnowledgeChange(f.principal,f.scope,f.propose('statement'));
    expect(relation.status).toBe('applied'); expect(statement.status).toBe('applied');
    const exported = exportKnowledgePackage({tenantId:f.principal.tenantId,principalId:f.principal.principalId,correlationId:id('trc'),scopeType:'tenant'}).package as Row;
    expect(exported.manifest.schema_version).toBe('1.3.0'); expect(verifyKnowledgePackage(exported).valid).toBe(true);
    // A separate workspace can reuse the same UUIDs. Free only this isolated fixture tenant's rows in the temporary test DB.
    for (const table of ['source_imports','source_reviews','source_provenance','verified_source_links','verified_source_versions','deleted_evidence_access',
      'knowledge_changes','materialized_pages','page_revisions','relations','entity_aliases','entities','statements','evidence','fragments','document_versions','documents','collection_policies','collections']) {
      getDb().prepare(`DELETE FROM ${table} WHERE tenant_id=?`).run(f.principal.tenantId);
    }
    const destination = await fixture(id('structured_import_tenant'));
    destination.principal.collectionIds.push(f.input.collectionId);
    destination.principal.roles.push('knowledge-admin');
    getDb().prepare('UPDATE local_users SET collection_ids_json=?,roles_json=? WHERE id=?').run(JSON.stringify(destination.principal.collectionIds),JSON.stringify(destination.principal.roles),destination.principal.principalId);
    const scope = AuthorizationService.resolveScope(destination.principal);
    const imported = importKnowledgePackage({tenantId:destination.principal.tenantId,principal:destination.principal,correlationId:id('trc'),package:exported,mergeStrategy:'skip'});
    expect(imported.status).toBe('imported');
    expect(structuredState(stored('relation',relation.target_id),'relation')).toMatchObject({stale:true,reason:'IMPORTED_FACT_REQUIRES_VERIFICATION'});
    expect(stored('statement',statement.target_id).knowledge_status).toBe('candidate');
    const secondExport = exportKnowledgePackage({tenantId:destination.principal.tenantId,principalId:destination.principal.principalId,correlationId:id('trc'),scopeType:'tenant'}).package as Row;
    expect(verifyKnowledgePackage(secondExport).valid).toBe(true);
    reviewSourceProvenance(destination.principal,scope,f.source.documentId,{revision:getSourceProvenance(scope,f.source.documentId)!.revision,
      trust_level:'verified',source_class:'primary',reason:'이 환경에서 이전 원문을 직접 검토했습니다.'});
    const target = getKnowledgeChangeTarget(destination.principal,scope,'relation',relation.target_id);
    const renewed = await submitKnowledgeChange(destination.principal,scope,f.propose('relation',{target_id:target.target_id,base_revision:target.revision}));
    expect(renewed.status).toBe('applied'); expect(relationVisible(scope,stored('relation',relation.target_id))).toBe(true);
    deleteDocumentCascade({tenantId:destination.principal.tenantId,documentId:f.source.documentId,principalId:destination.principal.principalId,correlationId:id('trc')});
    const archivedStatement = {...stored('statement',statement.target_id),evidence_ids:[f.anchor.evidence_id],knowledge_status:'published'};
    expect(validateOntologyPayload(destination.principal.tenantId,{statement:archivedStatement},undefined,{allowDeletedEvidence:true}).valid).toBe(false);
    expect(validateOntologyPayload(destination.principal.tenantId,{statement:{...archivedStatement,knowledge_status:'candidate'}},undefined,{allowDeletedEvidence:true}).valid).toBe(true);
    const archived = exportKnowledgePackage({tenantId:destination.principal.tenantId,principalId:destination.principal.principalId,correlationId:id('trc'),scopeType:'tenant'}).package as Row;
    expect(verifyKnowledgePackage(archived).valid).toBe(true);
    expect(archived.sections.knowledge.relations).toEqual(expect.arrayContaining([expect.objectContaining({id:relation.target_id,evidence_id:f.anchor.evidence_id})]));
    getDb().prepare('DELETE FROM relations WHERE id=?').run(relation.target_id); getDb().prepare('DELETE FROM statements WHERE id=?').run(statement.target_id);
    expect(importKnowledgePackage({tenantId:destination.principal.tenantId,principal:destination.principal,correlationId:id('trc'),package:archived,mergeStrategy:'skip'}).status).toBe('imported');
    expect(stored('relation',relation.target_id).status).toBe('candidate'); expect(stored('statement',statement.target_id).knowledge_status).toBe('candidate');
    expect(getKnowledgeChangeTarget(destination.principal,scope,'relation',relation.target_id).snapshot.evidence_id).toBe(f.anchor.evidence_id);
    expect(relationVisible(scope,stored('relation',relation.target_id))).toBe(false);
  });
});
