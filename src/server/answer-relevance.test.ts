import { expect,it } from 'vitest';
import { ingestDocument } from './ingest.js';
import { getDb } from './db.js';
import { AuthorizationService } from './authz.js';
import { answerQuestion } from './search.js';
import { normalizeText } from './analyzers.js';

it('understands question endings and authorized subject aliases without mixing a different observatory',async()=>{
  const collectionId=`col_language_${crypto.randomUUID()}`;
  const title='달빛연구소 운영 지침';
  const source=await ingestDocument({tenantId:'acme',principalId:'language-test',title,filename:'moon-station-guide.md',mimeType:'text/markdown',collectionId,securityLabel:'public',
    buffer:Buffer.from(`# ${title}\n\n달빛연구소의 기록은 12개월 보관한다.\n\n책임자는 연구 운영팀이다.`)});
  await ingestDocument({tenantId:'acme',principalId:'language-test',title:'바다관측소 운영 지침',filename:'sea-station-guide.md',mimeType:'text/markdown',collectionId,securityLabel:'public',
    buffer:Buffer.from('# 바다관측소 운영 지침\n\n바다관측소의 기록은 50개월 보관한다.')});
  const entity=getDb().prepare("SELECT id FROM entities WHERE tenant_id='acme' AND type='Document' AND external_id=?").get(source.documentId)!;
  getDb().prepare("UPDATE entities SET aliases_json=? WHERE id=?").run(JSON.stringify(['MoonStation','달빛연구소']),entity.id);
  for(const alias of ['MoonStation','달빛연구소'])getDb().prepare('INSERT OR IGNORE INTO entity_aliases VALUES (?,?,?,?)').run('acme',entity.id,alias,normalizeText(alias).replace(/\s+/gu,''));
  const scope=AuthorizationService.resolveScope({tenantId:'acme',principalId:'language-reader',displayName:'Reader',roles:['employee'],collectionIds:[collectionId],projectIds:[],clearance:'public',locale:'ko-KR'});
  for(const query of ['달빛연구소의 기록은 언제 보관하나요?','MoonStation 기록 보관 기간은?']) {
    const answer=answerQuestion(query,scope,{noCache:true});
    expect(answer.answerStatus,query).not.toBe('insufficient');expect(answer.sentences.map(sentence=>sentence.text).join(' ')).toContain('12개월');
    expect(answer.evidence.every(evidence=>evidence.documentId===source.documentId)).toBe(true);
  }
  for(const query of ['명왕성 지사의 기록 보관 기간은?','없는관측소 기록 보관 규정'])expect(answerQuestion(query,scope,{noCache:true}).answerStatus).toBe('insufficient');
});
