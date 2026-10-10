import { seedBundledWiki } from './bundled-wiki-seed.js';
import { referenceCollectionId, referencePacks } from '../shared/reference-packs.js';

export async function seedReferenceWiki(): Promise<void> {
  for (const pack of referencePacks) {
    await seedBundledWiki({ key: pack.key, collectionId: referenceCollectionId(pack.key),
      collectionName: pack.name, categoryId: `cat_${pack.key.replaceAll('-', '_')}`,
      description: `${pack.name} ${pack.count}편: 공개 출처·적용 조건·관련 개념을 연결한 한국어 기초 자료`,
      domain: pack.name, author: 'PAIKP 공개 자료 편집' });
  }
}
