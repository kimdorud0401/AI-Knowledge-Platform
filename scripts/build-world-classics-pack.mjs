import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = path.join(root, 'docs/wiki/world-classics/catalog.json');
const wikiDir = path.join(root, 'docs/wiki/world-classics');
const packDir = path.join(root, 'packs/world-classics');
const catalog = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
if (!Array.isArray(catalog) || catalog.length < 50) throw new Error('세계 고전 목록이 너무 짧습니다.');
const keys = new Set();
for (const work of catalog) {
  if (!/^[a-z0-9-]+$/.test(work.key) || keys.has(work.key)) throw new Error(`작품 key 오류: ${work.key}`);
  keys.add(work.key);
  for (const field of ['title', 'original_title', 'author', 'tradition', 'period', 'genre', 'summary', 'characters', 'themes']) {
    if (typeof work[field] !== 'string' || !work[field].trim()) throw new Error(`${work.key}: ${field} 값이 필요합니다.`);
  }
}

const esc = (value) => String(value).replaceAll('|', '\\|');
const pgSearch = (work) => `https://www.gutenberg.org/ebooks/search/?query=${encodeURIComponent(work.original_title)}`;
const locSearch = (work) => `https://catalog.loc.gov/vwebv/search?searchArg=${encodeURIComponent(work.original_title)}`;
const relatedFor = (work) => catalog.filter((other) => other.key !== work.key && other.tradition === work.tradition)
  .slice(0, 4).map((other) => `[${other.title}](./${other.key}.md)`);

for (const work of catalog) {
  const sources = work.gutenberg_id
    ? `[Project Gutenberg 원문·서지](https://www.gutenberg.org/ebooks/${work.gutenberg_id})`
    : `[Project Gutenberg 서지 검색](${pgSearch(work)}) · [미국 의회도서관 카탈로그](${locSearch(work)})`;
  const related = relatedFor(work);
  const markdown = `---\ntitle: "${work.title.replaceAll('"', '\\"')}"\nauthor: "${work.author.replaceAll('"', '\\"')}"\ntradition: "${work.tradition}"\nperiod: "${work.period}"\ngenre: "${work.genre}"\n---\n\n# ${work.title}\n\n- **저자**: ${work.author}\n- **원제**: ${work.original_title}\n- **전통·지역**: ${work.tradition}\n- **시대**: ${work.period}\n- **형식**: ${work.genre}\n\n## 줄거리\n\n${work.summary}\n\n## 주요 인물·개념\n\n${work.characters}\n\n## 주요 주제\n\n${work.themes}\n\n## 함께 읽기\n\n${related.length ? related.join(' · ') : '이 전통의 작품은 목록을 참고하세요.'}\n\n## 참고 자료\n\n${sources}\n\n줄거리는 작품의 핵심 전개를 한국어로 새로 요약한 안내문이며 원문 번역이나 인용이 아닙니다. 판본·번역에 따라 고유명사 표기와 세부 해석이 달라질 수 있습니다.\n`;
  fs.writeFileSync(path.join(wikiDir, `${work.key}.md`), markdown, 'utf8');
}

const entries = catalog.map((work) => ({
  key: work.key,
  title: work.title,
  markdown: fs.readFileSync(path.join(wikiDir, `${work.key}.md`), 'utf8'),
}));
const manifest = {
  format: 'document-pack@1',
  name: `세계 고전 문학 Wiki (${catalog.length}편)`,
  mode: 'import',
  collection_id: 'col_world_classics',
  category_id: 'cat_world_classics',
  security_label: 'public',
  documents: entries,
};
if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > 8_000_000) throw new Error('세계 고전 문서 팩이 8MB 제한을 넘었습니다.');
fs.mkdirSync(packDir, { recursive: true });
fs.writeFileSync(path.join(packDir, 'document-pack.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

const byTradition = new Map();
for (const work of catalog) {
  const group = byTradition.get(work.tradition) || [];
  group.push(work);
  byTradition.set(work.tradition, group);
}
const index = `# 세계 고전 문학 Wiki\n\n세계 여러 문학 전통의 작품 **${catalog.length}편**을 저자·시대·형식·줄거리·인물·주제별로 정리했습니다. 각 작품 문서는 새로 작성한 요약과 참고 카탈로그 링크를 포함합니다.\n\n> 이 자료는 읽기와 검색을 위한 개요입니다. 이 문서 묶음은 작품 원문을 배포하지 않으며 저작권 만료 여부는 관할 지역과 판본에 따라 다를 수 있습니다. 작품별 출판 연도는 판본 문제로 확실히 확인할 수 없는 경우 임의로 고정하지 않았습니다.\n\n${[...byTradition].map(([tradition, works]) => `## ${tradition}\n\n${works.map((work) => `- [${work.title}](./${work.key}.md) — ${work.author}`).join('\n')}`).join('\n\n')}\n\n## 자료 선정과 출처\n\n작품·저자 표기는 Project Gutenberg의 고전문학 서가와 개별 서지 검색을 우선 참고했습니다. 동아시아 고전 등 해당 서가에서 원문을 찾기 어려운 작품은 미국 의회도서관 카탈로그도 함께 연결했습니다. 카탈로그 검색은 판본과 번역본을 식별하기 위한 출발점이며, 고대 작품의 저자 귀속과 연대는 학계 합의로 단정하지 않습니다.\n\n- [Project Gutenberg: Classics of Literature](https://www.gutenberg.org/ebooks/bookshelf/649)\n- [Project Gutenberg: 기계 판독형 서지 목록 안내](https://www.gutenberg.org/ebooks/offline_catalogs.html)\n- [Library of Congress: 문학 자료 검색 안내](https://guides.loc.gov/literary-research/online-catalog)\n`;
fs.writeFileSync(path.join(wikiDir, 'README.md'), index, 'utf8');
console.log(JSON.stringify({ works: catalog.length, markdownFiles: catalog.length + 1,
  packBytes: Buffer.byteLength(JSON.stringify(manifest), 'utf8'), traditions: byTradition.size }));
