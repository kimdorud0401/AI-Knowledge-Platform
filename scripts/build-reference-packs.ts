import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { referenceCollectionId, referenceOntologyState, referencePacks } from '../src/shared/reference-packs.js';

interface Source { title: string; url: string; section: string }
interface Entry { key: string; title: string; summary: string; arguments: string[]; example: string;
  caution: string; concepts: string[]; related: string[]; sources: string[];
  readingPath?: Array<{ pack: string; key: string; note: string }> }
interface Catalog { researchedAt?: string; sourceNote?: string; sources: Record<string, Source>; entries: Entry[] }
const root = process.cwd();
const selected = process.argv[2];
assert.ok(!selected || referencePacks.some(pack => pack.key === selected), 'Unknown reference pack');
for (const pack of referencePacks.filter(pack => !selected || pack.key === selected)) {
  const wikiDir = path.join(root, 'docs/wiki', pack.key), packDir = path.join(root, 'packs', pack.key);
  const catalog: Catalog = JSON.parse(fs.readFileSync(path.join(wikiDir, 'catalog.json'), 'utf8'));
  const researchedAt = catalog.researchedAt || '2026-10-10';
  const sourceNote = catalog.sourceNote ? ` ${catalog.sourceNote}` : '';
  assert.match(researchedAt, /^\d{4}-\d{2}-\d{2}$/);
  const entries = new Map(catalog.entries.map(entry => [entry.key, entry]));
  assert.equal(catalog.entries.length, pack.count, `${pack.key}: unexpected count`);
  assert.equal(entries.size, pack.count, `${pack.key}: duplicate keys`);
  const documents = catalog.entries.map(entry => {
    assert.match(entry.key, /^[a-z0-9-]+$/);
    for (const value of [entry.title, entry.summary, entry.example, entry.caution, ...entry.arguments, ...entry.concepts]) {
      assert.equal(typeof value, 'string'); assert.ok(value.trim());
    }
    assert.ok(entry.arguments.length >= 2 && entry.concepts.length && entry.sources.length && entry.related.length);
    for (const key of entry.related) assert.ok(entries.has(key) && key !== entry.key, `${entry.key}: broken related link ${key}`);
    const readingPath = (entry.readingPath || []).map(step => {
      assert.ok(referencePacks.some(item => item.key === step.pack), 'Unknown reading pack');
      assert.match(step.key, /^[a-z0-9-]+$/); assert.ok(step.note.trim());
      const target: Catalog = JSON.parse(fs.readFileSync(path.join(root, 'docs/wiki', step.pack, 'catalog.json'), 'utf8'));
      const page = target.entries.find(item => item.key === step.key);
      assert.ok(page, `${entry.key}: unknown reading target ${step.pack}/${step.key}`);
      return `[${page.title}](../${step.pack}/${step.key}.md) — ${step.note}`;
    });
    const sources = entry.sources.map(key => {
      const source = catalog.sources[key]; assert.ok(source, `${entry.key}: unknown source ${key}`);
      assert.ok(source.title && source.section); assert.equal(new URL(source.url).protocol, 'https:');
      return source;
    });
    const metadata = { title: entry.title, domain: pack.key.replaceAll('-', '_'), concepts: entry.concepts,
      keywords: [...new Set([entry.title, ...entry.concepts])], sources: sources.map(source => source.title) };
    const markdown = `---\n${Object.entries(metadata).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n# ${entry.title}\n\n## 개요\n\n${entry.summary}\n\n## 핵심 설명\n\n${entry.arguments.map(argument => `- ${argument}`).join('\n')}\n\n## 예시와 적용\n\n${entry.example}\n\n## 적용 조건과 쟁점\n\n${entry.caution}\n\n## 주요 개념\n\n${entry.concepts.join(' · ')}\n\n## 함께 읽기\n\n${entry.related.map(key => `[${entries.get(key)!.title}](./${key}.md)`).join(' · ')}\n\n## 참고 자료\n\n${sources.map(source => `- [${source.title}](${source.url}) — ${source.section}`).join('\n')}\n\n조사일: ${researchedAt}. 공개 자료의 사실·개념을 바탕으로 새로 작성한 한국어 기초 안내다. 예시는 별도 표시가 없는 한 설명용 가상 사례다. 참고 링크는 해당 논의의 출처이며, 독립 사실 검증 완료를 뜻하지 않는다. 함께 읽기는 편집상 연결이며 영향·인과 관계를 주장하지 않는다.\n`;
    const content = readingPath.length ? markdown.replace('## 함께 읽기',
      `## 추천 읽기 순서\n\n편집자가 제안한 순서다. 필수 선수 관계나 인과 관계를 뜻하지 않는다. 자료의 조사일과 현재 적용 조건은 각 문서의 참고 자료에서 확인한다.\n\n${readingPath.map((step, index) => `${index + 1}. ${step}`).join('\n')}\n\n## 함께 읽기`) : markdown;
    fs.writeFileSync(path.join(wikiDir, `${entry.key}.md`), content, 'utf8');
    return { key: entry.key, title: entry.title, markdown: content };
  });
  fs.mkdirSync(packDir, { recursive: true });
  const manifest = { format: 'document-pack@1', name: `${pack.name} Wiki (${pack.count}편)`, mode: 'import',
    collection_id: referenceCollectionId(pack.key), category_id: `cat_${pack.key.replaceAll('-', '_')}`,
    security_label: 'public', documents };
  const serialized = JSON.stringify(manifest, null, 2) + '\n';
  assert.ok(Buffer.byteLength(serialized) < 8_000_000);
  fs.writeFileSync(path.join(packDir, 'document-pack.json'), serialized);
  fs.writeFileSync(path.join(packDir, 'ontology-pack.json'), JSON.stringify({ format: 'ontology-definition-pack@1',
    name: `${pack.name} 온톨로지`, collection_id: referenceCollectionId(pack.key), status: 'active', version: '1.1.0',
    description: '주제·개념·참고 출처와 개념 간 세부 관계를 정의한다. 실제 연결은 원문 근거와 검증을 거친다.', state: referenceOntologyState(pack) }, null, 2) + '\n');
  fs.writeFileSync(path.join(wikiDir, 'SOURCES.md'), `# ${pack.name} 출처 색인\n\n조사일: ${researchedAt}. 기관·표준 문서 또는 전문 학술 개설의 해당 논의를 확인했다. 원문 전문·도표·문제는 재배포하지 않는다.${sourceNote}\n\n${Object.entries(catalog.sources).map(([key, source]) => `- [${source.title}](${source.url}) — ${source.section}\n  사용 문서: ${catalog.entries.filter(entry => entry.sources.includes(key)).map(entry => `[${entry.title}](./${entry.key}.md)`).join(' · ')}`).join('\n')}\n`);
  fs.writeFileSync(path.join(wikiDir, 'README.md'), `# ${pack.name} Wiki\n\n${pack.count}편의 한국어 기초 안내. 각 페이지에 개요·핵심 설명·가상 예시·적용 조건·출처·관련 문서를 포함한다.\n\n${catalog.entries.map(entry => `- [${entry.title}](./${entry.key}.md)`).join('\n')}\n\n[출처 색인](./SOURCES.md) · [전체 팩 안내](../REFERENCE_PACKS.md)\n\n- 원본: catalog.json\n- 재생성: npm run pack:references\n- 반영: npm run knowledge:sync 또는 앱 시작\n- 컬렉션: ${referenceCollectionId(pack.key)}\n- 기본 등록은 기존 팩 이력 관리와 사용자 수정·삭제 보존 규칙을 따른다.\n- 온톨로지는 명시된 개념·참고 문헌을 연결한다. 문헌의 인용을 독립적인 사실 검증 결과로 사용하지 않는다.\n`);
  console.log(JSON.stringify({ pack: pack.key, documents: documents.length, sources: Object.keys(catalog.sources).length }));
}
