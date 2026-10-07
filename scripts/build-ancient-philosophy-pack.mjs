import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wikiDir = path.join(root, 'docs/wiki/ancient-philosophy');
const packDir = path.join(root, 'packs/ancient-philosophy');
const catalog = JSON.parse(fs.readFileSync(path.join(wikiDir, 'catalog.json'), 'utf8'));
const entries = new Map(catalog.map((entry) => [entry.key, entry]));
if (catalog.length !== 50 || entries.size !== 50) throw new Error('Expected 50 distinct ancient philosophy entries.');
const sourceUrl = (source) => {
  const match = /^(sep|iep):([a-z0-9-]+)$/.exec(source);
  if (!match) throw new Error(`Invalid academic source: ${source}`);
  return match[1] === 'sep' ? `https://plato.stanford.edu/entries/${match[2]}/` : `https://iep.utm.edu/${match[2]}/`;
};
const label = (source) => `${source.startsWith('sep:') ? 'Stanford Encyclopedia of Philosophy' : 'Internet Encyclopedia of Philosophy'}: ${source.split(':')[1]}`;
const fields = [['philosophers', '철학자'], ['schools', '학파'], ['concepts', '주요 개념'], ['works', '대표 문헌'],
  ['tradition', '전통'], ['period', '시대'], ['region', '지역']];
const sourceUses = new Map();
for (const entry of catalog) {
  if (!/^[a-z0-9-]+$/.test(entry.key)) throw new Error(`Invalid key: ${entry.key}`);
  for (const field of ['title', 'tradition', 'period', 'region', 'question', 'summary', 'caution']) {
    if (typeof entry[field] !== 'string' || !entry[field].trim()) throw new Error(`${entry.key}: missing ${field}`);
  }
  for (const field of ['philosophers', 'schools', 'concepts', 'works', 'arguments', 'related', 'sources']) {
    if (!Array.isArray(entry[field]) || entry[field].some((v) => typeof v !== 'string')) throw new Error(`${entry.key}: invalid ${field}`);
  }
  if (!entry.sources.length || entry.arguments.length < 2) throw new Error(`${entry.key}: missing research or arguments`);
  for (const key of entry.related) if (!entries.has(key) || key === entry.key) throw new Error(`${entry.key}: invalid reference ${key}`);
  for (const source of entry.sources) {
    sourceUrl(source);
    sourceUses.set(source, [...(sourceUses.get(source) || []), entry]);
  }
  const keywords = [...new Set([...entry.philosophers, ...entry.schools, ...entry.concepts])];
  const metadata = { title: entry.title, domain: 'ancient_philosophy', ...Object.fromEntries(fields.map(([key]) => [key, entry[key]])), keywords };
  const markdown = `---\n${Object.entries(metadata).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n')}\n---\n\n# ${entry.title}\n\n${fields.map(([key, caption]) => `- **${caption}**: ${Array.isArray(entry[key]) ? entry[key].join(' · ') || '개별 인물·학파 지정 없음' : entry[key]}`).join('\n')}\n\n## 핵심 질문\n\n${entry.question}\n\n## 개요\n\n${entry.summary}\n\n## 주장과 논증\n\n${entry.arguments.map((argument, i) => `${i + 1}. ${argument}`).join('\n')}\n\n## 문헌과 해석의 쟁점\n\n${entry.caution}\n\n## 함께 읽기\n\n${entry.related.map((key) => `[${entries.get(key).title}](./${key}.md)`).join(' · ')}\n\n## 참고 자료\n\n${entry.sources.map((source) => `- [${label(source)}](${sourceUrl(source)})`).join('\n')}\n\n자료 확인: 2026-10-07. 학술 자료를 바탕으로 새로 쓴 한국어 안내문이다. 함께 읽기 링크는 독서 제안이며 역사적 영향 관계를 뜻하지 않는다.\n`;
  fs.writeFileSync(path.join(wikiDir, `${entry.key}.md`), markdown, 'utf8');
}
fs.mkdirSync(packDir, { recursive: true });
const manifest = { format: 'document-pack@1', name: '고대철학 Wiki (50편)', mode: 'import',
  collection_id: 'col_ancient_philosophy', category_id: 'cat_ancient_philosophy', security_label: 'public',
  documents: catalog.map(({ key, title }) => ({ key, title, markdown: fs.readFileSync(path.join(wikiDir, `${key}.md`), 'utf8') })) };
const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
if (Buffer.byteLength(serialized) > 8_000_000) throw new Error('Document pack exceeds import limit.');
fs.writeFileSync(path.join(packDir, 'document-pack.json'), serialized, 'utf8');
const traditions = [...new Set(catalog.map((entry) => entry.tradition))];
fs.writeFileSync(path.join(wikiDir, 'README.md'), `# 고대철학 Wiki\n\n그리스·로마, 중국, 인도와 비교 길잡이 **50편**. 질문·개요·논증·해석의 쟁점·학술 출처를 갖추고 내부 링크로 연결한다. 고대의 범위는 지역마다 구분하며 고대 후기와 고전 학파의 초기 체계화까지 일부 포함한다.\n\n${traditions.map((tradition) => `## ${tradition}\n\n${catalog.filter((entry) => entry.tradition === tradition).map((entry) => `- [${entry.title}](./${entry.key}.md)`).join('\n')}`).join('\n\n')}\n\n## 편집과 자동 구성\n\n출처는 Stanford Encyclopedia of Philosophy와 Internet Encyclopedia of Philosophy의 전문 항목을 사용했다. 원문을 복제하거나 번역하지 않고 한국어로 요약했으며, 저자·연대·편찬의 불확실성을 문서마다 표시한다. 비교와 함께 읽기는 편집상의 안내이며 직접 영향 관계의 증거가 아니다.\n\n- 조사일: 2026-10-07\n- [항목별 출처 목록](./SOURCES.md)\n- 생성: \`npm run pack:ancient-philosophy\`\n- 등록·재구성: \`npm run knowledge:sync\` 또는 애플리케이션 시작\n- 컬렉션: \`col_ancient_philosophy\`; Wiki 분류: \`cat_ancient_philosophy\`\n\n추가 문서의 \`domain: ancient_philosophy\`와 \`philosophers\`, \`schools\`, \`concepts\`, \`works\`, \`tradition\`, \`period\`, \`region\` 메타데이터를 읽어 같은 지식팩과 온톨로지를 자동 갱신한다. 관계는 문서에 명시된 항목을 연결하며 새로운 학설이나 영향 관계를 추정하지 않는다. 검수된 묶음은 공개 Wiki로 등록하고, 일반 업로드 문서는 기존 Wiki 검수 절차를 따른다.\n`, 'utf8');
fs.writeFileSync(path.join(wikiDir, 'SOURCES.md'), `# 고대철학 조사 출처\n\n확인일: 2026-10-07. 전문 학술 백과사전의 설명을 참고해 한국어 요약을 작성했다. 생몰년·문헌 귀속·편찬 시기는 확실성이 낮은 경우 범위와 쟁점을 표시했다. 아래는 출처와 이를 사용하는 문서의 연결이다.\n\n${[...sourceUses].sort(([a], [b]) => a.localeCompare(b)).map(([source, pages]) => `- [${label(source)}](${sourceUrl(source)}) — ${pages.map((entry) => `[${entry.title}](./${entry.key}.md)`).join(' · ')}`).join('\n')}\n`, 'utf8');
console.log(JSON.stringify({ documents: catalog.length, sources: sourceUses.size, traditions: traditions.length, packBytes: Buffer.byteLength(serialized) }));
