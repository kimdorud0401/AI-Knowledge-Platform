import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import request from 'supertest';
import {createLocalSession} from './local-auth.js';
import {createApp} from './app.js';
import {getDb} from './db.js';
import {config} from './config.js';
import {id, nowIso, sha256} from './id.js';
import {AuthorizationService} from './authz.js';
import {ingestDocument} from './ingest.js';
import {createOntologyPack, proposeOntologyExtension, updateOntologyPack} from './ontology.js';
import {getSourceProvenance, reviewSourceProvenance} from './source-provenance.js';
import {saveGroundingRule} from './structured-knowledge.js';
import {relationVisible} from './knowledge-visibility.js';
import {reconcileDocumentOntologyRelations} from './ontology-relations.js';
import {automaticRelationContextReasons, listAutomaticRelationCandidates, recoverAutomaticRelationVerifications} from './ontology-auto-verification.js';
import {cancelTask, retryTask} from './task-runtime.js';
import {rollbackKnowledgeChange} from './knowledge-changes.js';
import {appendAudit} from './audit.js';
import {searchKnowledge} from './search.js';
import {getGraph,analyzeImpact} from './graph.js';
import {callTool} from './mcp.js';
import type {Principal} from '../shared/types.js';

type Row = Record<string, any>;
const app = createApp();
const oldMode = config.authMode;
beforeAll(() => {config.authMode = 'local';});
afterAll(() => {config.authMode = oldMode;});
async function fixture(sentence = 'Server uses Storage.', korean = false, title = '검증 원문', tenantId = id('auto_tenant'), projectIds:string[] = []) {
  const db = getDb(), userId = id('reviewer'), collectionId = id('auto_collection'), at = nowIso();
  db.prepare('INSERT OR IGNORE INTO tenants(id,name,created_at,updated_at) VALUES(?,?,?,?)').run(tenantId,tenantId,at,at);
  db.prepare('INSERT INTO collections(id,tenant_id,name,updated_at) VALUES(?,?,?,?)').run(collectionId,tenantId,collectionId,at);
  const principal: Principal = {tenantId,principalId:userId,displayName:'검수자',roles:['employee','knowledge-curator','knowledge-admin'],
    collectionIds:[collectionId],projectIds,clearance:'confidential',locale:'ko-KR'};
  db.prepare(`INSERT INTO local_users(id,tenant_id,username,email,display_name,password_hash,roles_json,collection_ids_json,project_ids_json,clearance,status,created_at,updated_at)
    VALUES(?,?,?,?,'검수자','test-only',?,?,?,'confidential','active',?,?)`)
    .run(userId,tenantId,userId,`${userId}@example.test`,JSON.stringify(principal.roles),JSON.stringify(principal.collectionIds),JSON.stringify(projectIds),at,at);
  const scope = AuthorizationService.resolveScope(principal);
  const pack = createOntologyPack(tenantId,principal,{name:'검증 관계',collection_id:collectionId,status:'active'},id('trc'));
  proposeOntologyExtension(tenantId,principal,{scope_type:'package',package_id:pack.id,description:'수집 관계의 명시적 어휘',change_kind:'addition',
    classes:[{name:'AutoServer',label:korean ? '서버' : 'Server'}, {name:'AutoStorage',label:korean ? '스토리지' : 'Storage'}],
    relation_types:[{name:'AUTO_USES',label:'uses',aliases:['사용한다'],domain:['AutoServer'],range:['AutoStorage']}]},id('trc'));
  const rule = saveGroundingRule(principal,scope,{target_type:'relation',predicate:'AUTO_USES',package_id:pack.id,
    template:korean ? '{subject}는 {object}를 사용한다.' : '{subject} uses {object}.',cardinality:'many',reason:'문장의 주어와 목적어가 사용 관계를 나타냅니다.'});
  const input = {tenantId,principalId:userId,collectionId,title,filename:'source.md',mimeType:'text/markdown',
    actingPrincipal:principal,accessScope:scope,securityLabel:'internal' as const};
  const source = await ingestDocument({...input,buffer:Buffer.from(sentence)});
  const candidate = () => db.prepare('SELECT * FROM ontology_relation_candidates WHERE tenant_id=? AND document_id=?').get(tenantId,source.documentId) as Row;
  const relation = () => db.prepare('SELECT * FROM relations WHERE id=?').get(candidate().relation_id) as Row;
  const review = (edits:Row = {}) => reviewSourceProvenance(principal,scope,source.documentId,{revision:getSourceProvenance(scope,source.documentId)!.revision,
    reason:'원문과 직접 관측한 기록을 확인했습니다.',trust_level:'verified',source_class:'primary',content_origin:'human',...edits});
  return {db,tenantId,principal,scope,source,candidate,relation,review,rule,input,pack};
}
async function settle(f: Awaited<ReturnType<typeof fixture>>) {
  await expect.poll(() => {
    recoverAutomaticRelationVerifications(100);
    return f.candidate().state;
  }, {timeout:8000,interval:100}).not.toBe('verifying');
  return f.candidate();
}

describe('automatic ontology relation fact gate', () => {
  it.each([false,true])('applies matching labels independently in separate collections (first already verified=%s)', async firstVerified => {
    const first = await fixture();
    first.review();
    const read = (f: typeof first) => listAutomaticRelationCandidates(f.scope).items;
    const applied = (f: typeof first) => [{document_id:f.source.documentId,state:'applied',reasons:[]}];
    if (firstVerified) await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return read(first);
    }).toMatchObject(applied(first));
    // Distinct source bytes avoid tenant-level document deduplication.
    const second = await fixture('Server uses Storage.\n',false,'원문',first.tenantId);
    second.review();
    await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return [read(first),read(second)];
    }).toMatchObject([applied(first),applied(second)]);
  });

  it('keeps project-specific concepts distinct from shared concepts in the same collection', async () => {
    const projectId = id('project');
    const f = await fixture('Server uses Storage.',false,'원문',undefined,[projectId]);
    const second = await ingestDocument({...f.input,projectId,title:'검증 원문',buffer:Buffer.from('Server uses Storage.\n')});
    f.review();
    reviewSourceProvenance(f.principal,f.scope,second.documentId,{revision:getSourceProvenance(f.scope,second.documentId)!.revision,
      reason:'원문과 직접 관측한 기록을 확인했습니다.',trust_level:'verified',source_class:'primary',content_origin:'human'});
    await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return listAutomaticRelationCandidates(f.scope).items.map(item => item.state);
    }).toEqual(['applied','applied']);
  });

  it('withdraws an existing proof when a homonym appears in its own collection and restores it after a rename', async () => {
    const f = await fixture();
    f.review();
    const read = () => listAutomaticRelationCandidates(f.scope).items[0];
    await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return read().state;
    }).toBe('applied');
    const homonym = await ingestDocument({...f.input,title:'Ｓｅｒｖｅｒ',buffer:Buffer.from('Inventory record.')});
    expect(read()).toMatchObject({state:'held',reasons:['STRUCTURED_ENTITY_CHANGED']});
    await ingestDocument({...f.input,documentId:homonym.documentId,title:'Inventory',buffer:Buffer.from('Inventory record.')});
    expect(read()).toMatchObject({state:'applied',reasons:[]});
  });

  it('limits a saved ambiguity reason to readers of the matching entity and retries after it changes', async () => {
    const f = await fixture();
    const extra = { ...f.input, title:'Storage', securityLabel:'confidential' as const, buffer:Buffer.from('Capacity record.') };
    const other = await ingestDocument(extra);
    f.review();
    const reader = AuthorizationService.resolveScope({...f.principal,clearance:'internal'});
    const read = () => {
      recoverAutomaticRelationVerifications(100);
      return listAutomaticRelationCandidates(f.scope).items[0];
    };
    await expect.poll(read).toMatchObject({state:'held',reasons:['STRUCTURED_ENTITY_AMBIGUOUS']});
    expect(listAutomaticRelationCandidates(reader).items[0]).toMatchObject({state:'held',reasons:['STRUCTURED_ENTITY_UNAVAILABLE']});
    await ingestDocument({...extra,documentId:other.documentId,title:'Inventory'});
    await expect.poll(read).toMatchObject({state:'applied',reasons:[]});
  });

  it('keeps search cursors across unchanged candidate checks but invalidates changed proof inputs',async()=>{
    const f=await fixture('Server never uses Storage.');
    await ingestDocument({...f.input,title:'Other server',filename:'other.md',buffer:Buffer.from('Server maintenance remains scheduled.')});
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate().state).toBe('held');
    const revision=()=>f.db.prepare('SELECT revision FROM graph_search_revisions WHERE tenant_id=?').get(f.tenantId)!.revision;
    const before=revision(),options={type:'fragment' as const,limit:1};
    const first=searchKnowledge('Server',f.scope,options);
    expect(first.cursor).toBeTruthy();
    recoverAutomaticRelationVerifications(100);
    expect(revision()).toBe(before);
    expect(searchKnowledge('Server',f.scope,{...options,cursor:first.cursor}).results.length).toBeGreaterThan(0);
    f.db.prepare("UPDATE ontology_relation_candidates SET extractor_version='ontology-auto@0' WHERE relation_id=?").run(f.candidate().relation_id);
    expect(revision()).not.toBe(before);
    expect(()=>searchKnowledge('Server',f.scope,{...options,cursor:first.cursor})).toThrow('커서');
  });

  it('keeps named endpoints of a negated candidate available for review but out of graph and search',async()=>{
    const f=await fixture('Server A never uses Storage X.');
    recoverAutomaticRelationVerifications(100);
    expect(listAutomaticRelationCandidates(f.scope).items).toMatchObject([{state:'held',reasons:['RELATION_NEGATION']}]);
    const cookie = `paikp_session=${createLocalSession(f.principal.principalId).token}`;
    const review = (await request(app).get('/api/v1/relation-management').set('Cookie',cookie).expect(200)).body;
    const endpoints = review.entities.filter((entity:Row)=>['AutoServer','AutoStorage'].includes(entity.type));
    expect(endpoints).toHaveLength(2);
    for (const {id:rootId,name} of endpoints) {
      expect(getGraph(f.scope,{rootId}).nodes).toEqual([]);
      const search=searchKnowledge(name,f.scope,{collectionId:f.input.collectionId});
      expect(search.plan.entityIds).not.toContain(rootId);
      expect(search.results.map(item=>item.id)).not.toContain(rootId);
    }
  });

  it('publishes concepts only while a verified relation supports them',async()=>{
    const f=await fixture();
    const graph=()=>getGraph(f.scope,{nodeTypes:['AutoServer','AutoStorage']});
    const search=()=>searchKnowledge('Server',f.scope,{collectionId:f.input.collectionId});
    expect(graph().nodes).toEqual([]);
    const pending=search();
    f.review();
    expect(await settle(f)).toMatchObject({state:'applied'});
    const {nodes,edges}=graph();
    expect(nodes.map(node=>node.label).sort()).toEqual(['Server','Storage']);
    expect(edges).toHaveLength(1);
    const root=nodes.find(node=>node.label==='Server')!;
    expect(root.identityKind).toBe('concept');
    expect(analyzeImpact(f.scope,root.id,4,{mode:'dependency'})).toMatchObject({eligibilityReason:'REGISTERED_INSTANCE_REQUIRED'});
    const mcp=await callTool('entity.get',{entity_id:root.id},f.principal,f.scope);
    expect(mcp.data).toMatchObject({entity:{identity_kind:'concept',name:'Server'}});
    const cookie = `paikp_session=${createLocalSession(f.principal.principalId).token}`;
    const response=await request(app).get('/api/v1/entities/'+root.id).set('Cookie',cookie).expect(200);
    expect(response.body.identity_kind).toBe('concept');
    expect(pending.plan.entityIds).not.toContain(root.id);
    await ingestDocument({...f.input,filename:'unreviewed.md',buffer:Buffer.from('Server uses Storage X.')});
    recoverAutomaticRelationVerifications(100);
    expect(listAutomaticRelationCandidates(f.scope).items.map(item=>item.state).sort()).toEqual(['applied','held']);
    expect(graph().nodes.map(node=>node.label).sort()).toEqual(['Server','Storage']);
    expect(search().plan.entityIds).toContain(root.id);
    f.review({trust_level:'disputed'});
    expect(graph().nodes).toEqual([]);
    expect(search().plan.entityIds).not.toContain(root.id);
  });

  it('hides old verified automatic bindings until identity reconciliation and preserves a valid generic proof',async()=>{
    const f=await fixture();f.review();expect(await settle(f)).toMatchObject({state:'applied'});
    const relationId=f.relation().id,taskId=f.candidate().task_id;
    f.db.prepare("UPDATE ontology_relation_candidates SET extractor_version='ontology-auto@3.3.0' WHERE relation_id=?").run(relationId);
    expect(relationVisible(f.scope,f.relation())).toBe(false);
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'applied',extractor_version:'ontology-auto@3.4.0',task_id:taskId});
    expect(f.relation().id).toBe(relationId);expect(relationVisible(f.scope,f.relation())).toBe(true);
  });

  it('preserves a human edit with an older candidate baseline during identity migration',async()=>{
    const f=await fixture();const relationId=f.relation().id;
    f.db.prepare("UPDATE ontology_relation_candidates SET extractor_version='ontology-auto@3.3.0' WHERE relation_id=?").run(relationId);
    f.db.prepare("UPDATE relations SET label='Human reviewed relation',status='approved' WHERE id=?").run(relationId);
    recoverAutomaticRelationVerifications(100);
    expect(f.relation()).toMatchObject({label:'Human reviewed relation',status:'approved',extractor_version:'manual@1.2'});
    expect(f.candidate()).toMatchObject({state:'retired',reasons_json:'["TARGET_CHANGED"]'});
  });

  it.each([false,true])('automatically applies a verified positive source with a reviewed grammar (Korean=%s)', async korean => {
    const f = await fixture(korean ? '서버는 스토리지를 사용한다.' : 'Server uses Storage.',korean);
    expect(f.relation()).toMatchObject({status:'draft',confidence:0});
    expect(relationVisible(f.scope,f.relation())).toBe(false);
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'held',reasons_json:'["SOURCE_UNREVIEWED"]'});
    f.review();
    const completed = await settle(f);
    expect(completed,completed.reasons_json).toMatchObject({state:'applied'});
    expect(f.relation()).toMatchObject({status:'published',extractor_version:'structured-fact@1.0.0'});
    expect(relationVisible(f.scope,f.relation())).toBe(true);
    const before = f.relation(), taskId = f.candidate().task_id;
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    recoverAutomaticRelationVerifications(100);
    expect(f.relation()).toEqual(before);
    expect(f.candidate().task_id).toBe(taskId);
    expect(f.db.prepare('SELECT count(*) AS n FROM knowledge_changes WHERE tenant_id=?').get(f.tenantId)!.n).toBe(1);
  });

  it.each([
    ['If enabled, Server uses Storage.','RELATION_CONDITIONAL'],
    ['Server never uses Storage.','RELATION_NEGATION'],
    ['Does Server uses Storage?','RELATION_QUESTION'],
    ['The operator says Server uses Storage.','RELATION_ATTRIBUTION'],
    ['Previously Server uses Storage.','RELATION_HISTORICAL'],
    ['서버는 스토리지를 사용한다는 주장은 사실이 아니다.','RELATION_NEGATION'],
  ])('keeps the entire context and holds %s', async (sentence,reason) => {
    const f = await fixture(sentence,sentence.startsWith('서버'));
    f.review(); recoverAutomaticRelationVerifications(100);
    expect(f.candidate().sentence).toBe(sentence);
    expect(JSON.parse(f.candidate().reasons_json)).toContain(reason);
    expect(f.candidate()).toMatchObject({state:'held',task_id:null});
    expect(relationVisible(f.scope,f.relation())).toBe(false);
  });

  it('does not silently republish a user-edited candidate', async () => {
    const f = await fixture(); f.review();
    f.db.prepare("UPDATE relations SET label='Human correction' WHERE id=?").run(f.candidate().relation_id);
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'held',reasons_json:'["TARGET_CHANGED"]',task_id:null});
    expect(f.relation().label).toBe('Human correction');
  });

  it('holds cancellation, follows an explicit task retry and still commits only once', async () => {
    const f = await fixture(); f.review(); recoverAutomaticRelationVerifications(100);
    const initial = f.candidate().task_id;
    cancelTask(f.principal,f.scope,initial);
    recoverAutomaticRelationVerifications(100);
    expect(JSON.parse(f.candidate().reasons_json)).toContain('TASK_CANCELLED');
    const retry = retryTask(f.principal,f.scope,initial,id('retry'));
    expect(await settle(f)).toMatchObject({state:'applied',task_id:retry.task_id});
    expect(f.db.prepare("SELECT count(*) AS n FROM knowledge_changes WHERE tenant_id=? AND status='applied'").get(f.tenantId)!.n).toBe(1);
  });

  it('hides legacy unverified approval immediately and migrates it to a held candidate', async () => {
    const f = await fixture('Server never uses Storage.');
    f.db.prepare("UPDATE relations SET status='approved',confidence=0.92,extractor_version='ontology-auto@1.0.0' WHERE id=?").run(f.candidate().relation_id);
    const legacy = f.relation();
    f.db.prepare('DELETE FROM ontology_relation_candidates WHERE tenant_id=?').run(f.tenantId);
    expect(relationVisible(f.scope,legacy)).toBe(false);
    recoverAutomaticRelationVerifications(100);
    expect(f.relation()).toMatchObject({status:'draft',extractor_version:'ontology-auto@3.4.0'});
    expect(f.candidate().state).toBe('held');
  });

  it('identifies Korean condition and negation without treating ordinary positive prose as attribution', () => {
    expect(automaticRelationContextReasons('서버는 스토리지를 사용한다.')).toEqual([]);
    expect(automaticRelationContextReasons('만약 서버가 스토리지를 사용한다면 정상이다.')).toContain('RELATION_CONDITIONAL');
  });

  it('removes a stale proof immediately and revalidates automatically after source trust is restored', async () => {
    const f = await fixture(); f.review();
    expect(await settle(f)).toMatchObject({state:'applied'});
    const firstTask = f.candidate().task_id;
    f.review({trust_level:'disputed'});
    expect(relationVisible(f.scope,f.relation())).toBe(false);
    expect(listAutomaticRelationCandidates(f.scope).items[0]).toMatchObject({state:'held',reasons:['SOURCE_TRUST_CHANGED']});
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'held',reasons_json:'["SOURCE_UNREVIEWED"]'});
    f.review();
    const result = await settle(f);
    expect(result,result.reasons_json).toMatchObject({state:'applied'});
    expect(result.task_id).not.toBe(firstTask);
    expect(relationVisible(f.scope,f.relation())).toBe(true);
  });

  it('never undoes a deliberate rollback during automatic reconciliation', async () => {
    const f = await fixture(); f.review(); await settle(f);
    const change = f.db.prepare("SELECT id FROM knowledge_changes WHERE tenant_id=? AND status='applied'").get(f.tenantId)!;
    await rollbackKnowledgeChange(f.principal,f.scope,String(change.id));
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'held',reasons_json:'["USER_ROLLBACK"]'});
    expect(relationVisible(f.scope,f.relation())).toBe(false);
  });

  it('holds a missing grammar and resumes when the human-reviewed rule becomes available', async () => {
    const f = await fixture(); f.review();
    const fields = {target_type:f.rule.target_type,predicate:f.rule.predicate,template:f.rule.template,package_id:f.rule.package_id,cardinality:f.rule.cardinality};
    const off = saveGroundingRule(f.principal,f.scope,{...fields,revision:f.rule.revision,enabled:false,reason:'문장 대응 규칙을 다시 검토합니다.'},f.rule.id);
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'held',reasons_json:'["GROUNDING_RULE_UNAVAILABLE"]',task_id:null});
    saveGroundingRule(f.principal,f.scope,{...fields,revision:off.revision,enabled:true,reason:'주어와 목적어의 대응을 재확인했습니다.'},off.id);
    expect(await settle(f)).toMatchObject({state:'applied'});
  });

  it('reviews and publishes a named document using its existing graph node', async () => {
    const sentence = 'Document Atlas depends on Document Beacon.';
    const f = await fixture('Original text.');
    await ingestDocument({...f.input, title:'Document Atlas', filename:'atlas.md', buffer:Buffer.from('Atlas reference.')});
    await ingestDocument({...f.input, title:'Document Beacon', filename:'beacon.md', buffer:Buffer.from('A separate document.')});
    await ingestDocument({...f.input, documentId:f.source.documentId, expectedVersion:1, buffer:Buffer.from(sentence)});
    const candidates = () => listAutomaticRelationCandidates(f.scope).items;
    const cookie = `paikp_session=${createLocalSession(f.principal.principalId).token}`;
    const graph = async () => (await request(app).get('/api/v1/graph').query({relation_types:'DEPENDS_ON'}).set('Cookie',cookie).expect(200)).body;
    const before = await graph();
    const documentId = (label: string) => before.nodes.find((node:Row) => node.type === 'Document' && node.label === label).id;
    const source = documentId('Document Atlas'), target = documentId('Document Beacon');
    expect(candidates()).toMatchObject([{document_id:f.source.documentId, sentence, state:'pending'}]);
    recoverAutomaticRelationVerifications(100);
    expect(candidates()).toMatchObject([{state:'held', reasons:['SOURCE_UNREVIEWED']}]);
    expect(before.edges).toEqual([]);
    f.review();
    await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return candidates();
    }, {timeout:8000,interval:100}).toMatchObject([{state:'applied', reasons:[]}]);
    expect((await graph()).edges).toMatchObject([{id:candidates()[0].relation_id, source, target, status:'published'}]);
  });

  it('skips generic, missing and ambiguous document names without creating the opposite endpoint', async () => {
    const f = await fixture('Reference A.', false, 'Document Atlas');
    await ingestDocument({...f.input, filename:'other.md', buffer:Buffer.from('Reference B.')});
    const sentences = ['Document depends on System.', 'System uses Document Missing.', 'Document Atlas depends on System.'];
    await ingestDocument({...f.input, title:'Inventory', filename:'inventory.md', buffer:Buffer.from(sentences.join('\n'))});
    expect(listAutomaticRelationCandidates(f.scope).items).toEqual([]);
    const cookie = `paikp_session=${createLocalSession(f.principal.principalId).token}`;
    const list = await request(app).get('/api/v1/relation-management').set('Cookie',cookie).expect(200);
    expect(list.body.entities.filter((row:Row) => row.type === 'Document')).toHaveLength(3);
    expect(list.body.entities.map((row:Row) => row.type)).not.toContain('System');
  });

  it('rejects manual edits to automatic relations before and after verification', async () => {
    const f = await fixture();
    const url = '/api/v1/relation-management';
    const cookie = `paikp_session=${createLocalSession(f.principal.principalId).token}`;
    const candidate = () => listAutomaticRelationCandidates(f.scope).items[0];
    const read = async () => {
      const list = await request(app).get(url).set('Cookie', cookie).expect(200);
      return list.body.relations.find((row: Row) => row.id === candidate().relation_id);
    };
    const rejectEdit = async (row: Row) => {
      const result = await request(app).patch(`${url}/${row.id}`).set('Cookie',cookie).set('Origin','http://127.0.0.1')
        .set('idempotency-key',crypto.randomUUID()).send({revision:row.revision, status:'approved', label:'Manual', extractor_version:'manual@1.2'});
      expect(result.status, JSON.stringify(result.body)).toBe(409);
      expect(result.body.detail).toContain('자동 관계 검증');
      expect(row.read_only_reason).toBe(result.body.detail);
      expect(await read()).toEqual(row);
    };
    const draft = await read();
    expect(draft.status).toBe('draft');
    await rejectEdit(draft);
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    recoverAutomaticRelationVerifications(100);
    expect(candidate()).toMatchObject({state:'held', reasons:['SOURCE_UNREVIEWED']});
    f.review();
    await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return candidate();
    }, {timeout:8000,interval:100}).toMatchObject({state:'applied', reasons:[]});
    const published = await read();
    expect(published.status).toBe('published');
    await rejectEdit(published);
    const graph = await request(app).get('/api/v1/graph').set('Cookie',cookie).expect(200);
    expect(graph.body.edges.map((row:Row) => row.id)).toContain(published.id);
  });

  it('paginates candidates without duplicates and rejects replay after the reading scope changes', async () => {
    const f = await fixture('Server uses Storage.\nServer never uses Storage.\nIf active, Server uses Storage.');
    const ids:string[] = []; let cursor:string|null|undefined;
    do {
      const page = listAutomaticRelationCandidates(f.scope,{limit:1,cursor:cursor || undefined});
      ids.push(...page.items.map(row => row.relation_id));cursor = page.cursor;
      expect(ids.length).toBeLessThanOrEqual(3);
    } while (cursor);
    expect(new Set(ids).size).toBe(3);
    const page = listAutomaticRelationCandidates(f.scope,{limit:1});
    const denied = AuthorizationService.resolveScope({...f.principal,collectionIds:[id('other_collection')]});
    expect(() => listAutomaticRelationCandidates(denied,{cursor:page.cursor!})).toThrow(/조회 범위/u);
    expect(listAutomaticRelationCandidates(denied).items).toEqual([]);
  });

  it('enforces local authentication and validates the candidate REST pagination contract', async () => {
    const f = await fixture();
    const cookie = `paikp_session=${createLocalSession(f.principal.principalId).token}`;
    await request(app).get('/api/v1/ontology/relation-candidates').expect(401);
    const page = (await request(app).get('/api/v1/ontology/relation-candidates').set('Cookie',cookie).query({limit:1}).expect(200)).body;
    expect(page.items).toHaveLength(1);expect(page.can_manage).toBe(true);
    expect(page.items[0]).toMatchObject({document_id:f.source.documentId,state:'pending'});
    await request(app).get('/api/v1/ontology/relation-candidates').set('Cookie',cookie).query({limit:101}).expect(400);
    await request(app).get('/api/v1/ontology/relation-candidates').set('Cookie',cookie).query({cursor:'bad'}).expect(400);
    await request(app).get('/api/v1/ontology/relation-candidates').set('Cookie',cookie).query({unknown:'x'}).expect(400);
  });

  it('does not create background work after the source reviewer loses their role',async () => {
    const f = await fixture();f.review();
    f.db.prepare("UPDATE local_users SET roles_json='[\"employee\"]' WHERE id=?").run(f.principal.principalId);
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate()).toMatchObject({state:'held',task_id:null,reasons_json:'["SOURCE_REVIEWER_UNAVAILABLE"]'});
  });

  it('revalidates an unchanged automatic fact when its paused ontology pack resumes',async () => {
    const f = await fixture();f.review();await settle(f);
    const originalTask = f.candidate().task_id;
    updateOntologyPack(f.tenantId,String(f.pack.id),{status:'paused'},f.principal.principalId,id('trc'));
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    expect(f.candidate().state).toBe('retired');expect(relationVisible(f.scope,f.relation())).toBe(false);
    updateOntologyPack(f.tenantId,String(f.pack.id),{status:'active'},f.principal.principalId,id('trc'));
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    const result = await settle(f);
    expect(result,result.reasons_json).toMatchObject({state:'applied'});
    expect(result.task_id).not.toBe(originalTask);expect(relationVisible(f.scope,f.relation())).toBe(true);
  });

  it.each([
    ['<title>Rejected claims</title><blockquote><del>Server uses Storage.</del></blockquote>', []],
    ['<title>Rejected claims</title><p>Server uses Storage.</p>', ['held']],
    ['<blockquote>Server uses Storage.</blockquote>', ['held']],
    ['<p>Server uses Storage.</p>', ['applied']],
  ] as const)('respects source context after review of %s', async (html, expected) => {
    const f = await fixture('Original document.');
    await ingestDocument({...f.input, documentId:f.source.documentId, expectedVersion:1,
      filename:'source.html', mimeType:'text/html', buffer:Buffer.from(html)});
    f.review();
    await expect.poll(() => {
      recoverAutomaticRelationVerifications(100);
      return listAutomaticRelationCandidates(f.scope).items.map(item => item.state);
    }, {timeout:8000,interval:100}).toEqual(expected);
  });

  it.each([
    'Common myths about our infrastructure',
    'Decommissioned 2019 architecture',
    'Wishlist for next year',
    '흔한 오해 모음',
    'source discontinued_1234567890abcdef1234',
    'Wishlist application dependency',
    'Shared endpoint in retirement',
  ])('holds an exact assertion pending semantic review of the source title %s',async title => {
    const f = await fixture('Server uses Storage.',false,title);
    f.review();
    await settle(f);
    expect(listAutomaticRelationCandidates(f.scope).items[0]).toMatchObject({
      state:'held',reasons:expect.arrayContaining(['SEMANTIC_REVIEW_REQUIRED']),
    });
    expect(relationVisible(f.scope,f.relation())).toBe(false);
  });

  it('accepts a source title repeating the same assertion with normalized spacing and punctuation',async () => {
    const f = await fixture('Server uses Storage.',false,'Server   uses Storage');
    f.review();
    expect(await settle(f)).toMatchObject({state:'applied'});
    expect(relationVisible(f.scope,f.relation())).toBe(true);
  });

  it.each(['relation-context@1.0.0','relation-context@1.1.0'])('hides a previously published proof with an unchecked title before recovery runs (%s)',async policy => {
    const f = await fixture();
    f.review();
    expect(await settle(f)).toMatchObject({state:'applied'});
    // Model the stored source and matching proof issued under the previous policy.
    const title = 'Common myths about our infrastructure';
    const row = f.relation(), proof = JSON.parse(row.verification_json);
    proof.context_policy = policy;
    proof.sources[0].title_hash = sha256(title);
    f.db.prepare('UPDATE documents SET title=? WHERE id=?').run(title,f.source.documentId);
    f.db.prepare('UPDATE relations SET verification_json=? WHERE id=?').run(JSON.stringify(proof),row.id);
    expect(relationVisible(f.scope,f.relation())).toBe(false);
  });

  it('keeps a denial before a paragraph from being omitted by a positive candidate sentence',async () => {
    const f = await fixture('The following is false:\nServer uses Storage.');f.review();
    recoverAutomaticRelationVerifications(100);
    expect(f.candidate().sentence).toBe('Server uses Storage.');
    expect(f.candidate()).toMatchObject({state:'held',task_id:null});
    expect(JSON.parse(f.candidate().reasons_json)).toContain('RELATION_NEGATION');
  });

  it('preserves audited human edits to legacy extracted relations instead of resetting their content',async () => {
    const f = await fixture(), relationId = f.candidate().relation_id;
    f.db.prepare("UPDATE relations SET label='Reviewed wording',status='approved',extractor_version='ontology-auto@1.0.0' WHERE id=?").run(relationId);
    f.db.prepare('DELETE FROM ontology_relation_candidates WHERE tenant_id=?').run(f.tenantId);
    appendAudit({tenantId:f.tenantId,principalId:f.principal.principalId,action:'relation.edit',resourceType:'relation',resourceId:relationId,correlationId:id('trc'),details:{}});
    reconcileDocumentOntologyRelations({tenantId:f.tenantId,documentId:f.source.documentId});
    expect(f.db.prepare('SELECT label,status,extractor_version FROM relations WHERE id=?').get(relationId))
      .toEqual({label:'Reviewed wording',status:'approved',extractor_version:'manual@1.2'});
    expect(f.candidate()).toBeUndefined();
  });
});
