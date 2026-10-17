export interface KnowledgePackNode {
  id: string;
  name: string;
  description: string;
  version: string;
  collection_id: string | null;
  document_count: number;
}

export interface KnowledgePackConnection {
  id: string;
  source: string;
  target: string;
  type: 'document_reference' | 'shared_concept';
  count: number;
  examples: Array<{
    label: string;
    source_document_id: string;
    source_document_title: string;
    target_document_id: string;
    target_document_title: string;
  }>;
}

export interface KnowledgePackGraph {
  packs: KnowledgePackNode[];
  connections: KnowledgePackConnection[];
}
