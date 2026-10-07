import { seedBundledWiki } from './bundled-wiki-seed.js';
import { ANCIENT_PHILOSOPHY_COLLECTION_ID } from './philosophy-ontology.js';

export async function seedAncientPhilosophy(): Promise<void> {
  await seedBundledWiki({ key: 'ancient-philosophy', collectionId: ANCIENT_PHILOSOPHY_COLLECTION_ID,
    collectionName: '고대철학', categoryId: 'cat_ancient_philosophy', domain: 'Ancient Philosophy',
    description: '그리스·로마, 중국, 인도의 철학자·학파·개념·문헌을 학술 출처와 연결한 고대철학 Wiki',
    author: 'PAIKP 철학 자료 편집팀' });
}
