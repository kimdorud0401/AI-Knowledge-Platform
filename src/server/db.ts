import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { config } from './config.js';
import { sha256 } from './id.js';
export const searchReadWorker = Boolean(process.send) && process.env.PAIKP_SEARCH_CHILD === '1';

let database: DatabaseSync | undefined;
const preparedReads=new Map<string,StatementSync>();

const ontologyPackDefinition = `(
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  collection_id TEXT,
  version TEXT NOT NULL DEFAULT '0.0.0',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  state_json TEXT NOT NULL DEFAULT '{"classes":[],"properties":[],"relation_types":[],"constraints":[],"tool_aliases":{}}',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
)`;

const schema = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  settings_json TEXT NOT NULL DEFAULT '{}',
  encryption_key_ref TEXT NOT NULL DEFAULT 'local:default',
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version > 0),
  quota_profile_json TEXT NOT NULL DEFAULT '{"name":"default"}',
  feature_flags_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT '',
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS local_users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  username TEXT NOT NULL COLLATE NOCASE,
  email TEXT NOT NULL COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  roles_json TEXT NOT NULL DEFAULT '["employee"]',
  collection_ids_json TEXT NOT NULL DEFAULT '[]',
  clearance TEXT NOT NULL DEFAULT 'internal' CHECK (clearance IN ('public', 'internal', 'confidential', 'restricted')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'disabled')),
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
  failed_login_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  locked_until TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, username),
  UNIQUE (tenant_id, email)
);

CREATE TABLE IF NOT EXISTS local_auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES local_users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  collection_ids_json TEXT NOT NULL,
  project_ids_json TEXT NOT NULL,
  clearance TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_connections_owner ON agent_connections(tenant_id, owner_id, created_at DESC);
CREATE TABLE IF NOT EXISTS agent_credentials (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL REFERENCES agent_connections(id),
  access_hash TEXT NOT NULL UNIQUE,
  refresh_hash TEXT NOT NULL UNIQUE,
  access_expires_at TEXT NOT NULL,
  refresh_expires_at TEXT NOT NULL,
  rotated_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#3558F0',
  document_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, name)
);

CREATE TABLE IF NOT EXISTS collection_policies (
  tenant_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  source_json TEXT NOT NULL DEFAULT '{}',
  processing_policy_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, collection_id)
);

CREATE TABLE IF NOT EXISTS model_registry (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  credential_ref TEXT,
  credential_key_version INTEGER,
  capabilities_json TEXT NOT NULL,
  cost_json TEXT NOT NULL DEFAULT '{}',
  data_policy TEXT NOT NULL,
  health TEXT NOT NULL DEFAULT 'unknown',
  status TEXT NOT NULL DEFAULT 'active',
  content_sha256 TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, name, kind)
);

CREATE TABLE IF NOT EXISTS model_selections (
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('llm', 'embedding')),
  mode TEXT NOT NULL CHECK (mode IN ('server', 'builtin', 'model')),
  model_id TEXT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, kind),
  CHECK ((mode = 'model' AND model_id IS NOT NULL) OR (mode <> 'model' AND model_id IS NULL))
);

CREATE TABLE IF NOT EXISTS fact_verifier_settings (
  tenant_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('follow_answer', 'model', 'disabled')),
  model_id TEXT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((mode = 'model' AND model_id IS NOT NULL) OR (mode <> 'model' AND model_id IS NULL))
);

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  body TEXT NOT NULL,
  variables_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'retired')),
  evaluation_json TEXT NOT NULL DEFAULT '{}',
  author_id TEXT NOT NULL,
  approval_id TEXT,
  approved_by TEXT,
  content_sha256 TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  approved_at TEXT,
  UNIQUE(tenant_id, name, version)
);

CREATE TABLE IF NOT EXISTS supply_chain_attestations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  attestation_type TEXT NOT NULL CHECK (attestation_type IN ('sbom-lite')),
  source_path TEXT NOT NULL,
  content_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, attestation_type)
);

CREATE TABLE IF NOT EXISTS tool_schema_registry (
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, name, version)
);

CREATE TABLE IF NOT EXISTS feature_flags (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT '*',
  profile TEXT NOT NULL DEFAULT '*',
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  percentage INTEGER CHECK (percentage IS NULL OR (percentage >= 0 AND percentage <= 100)),
  stage TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, profile, name)
);

CREATE TABLE IF NOT EXISTS agent_registry (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  profile TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  credential_key_version INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  default_scope_json TEXT NOT NULL,
  callback_metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, name)
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  project_id TEXT,
  title TEXT NOT NULL,
  source_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published',
  security_label TEXT NOT NULL DEFAULT 'internal',
  author TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL DEFAULT 'ko',
  content_hash TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  summary TEXT NOT NULL DEFAULT '',
  sensitivity_summary TEXT NOT NULL DEFAULT '{}',
  retention_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, content_hash)
);

CREATE TABLE IF NOT EXISTS document_versions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  object_path TEXT NOT NULL,
  parser_id TEXT NOT NULL,
  parser_version TEXT NOT NULL DEFAULT '1.0.0',
  normalized_content TEXT NOT NULL,
  ocr_confidence REAL,
  ocr_regions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  UNIQUE(document_id, version)
);

CREATE TABLE IF NOT EXISTS fragments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  project_id TEXT,
  ordinal INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  token_count INTEGER NOT NULL,
  location TEXT NOT NULL,
  language TEXT NOT NULL,
  security_label TEXT NOT NULL,
  analyzer_id TEXT NOT NULL,
  analyzer_version TEXT NOT NULL,
  vector_json TEXT NOT NULL,
  embedding_version TEXT NOT NULL DEFAULT 'builtin-hash-192@1.0.0',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_provenance (
  version_id TEXT PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  original_hash TEXT NOT NULL,
  original_url TEXT,
  ingested_by TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('human','agent','connector','system')),
  content_origin TEXT NOT NULL CHECK (content_origin IN ('unknown','human','ai_generated')),
  derived_from_json TEXT NOT NULL DEFAULT '[]',
  source_class TEXT NOT NULL CHECK (source_class IN ('unknown','primary','secondary','personal_note')),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('unreviewed','verified','disputed')),
  origin_group TEXT NOT NULL,
  published_at TEXT,
  valid_from TEXT,
  valid_to TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  captured_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_source_provenance_document ON source_provenance(tenant_id,document_id);
CREATE INDEX IF NOT EXISTS idx_source_provenance_published ON source_provenance(tenant_id,published_at);
CREATE INDEX IF NOT EXISTS idx_source_provenance_valid_from ON source_provenance(tenant_id,valid_from);
CREATE INDEX IF NOT EXISTS idx_source_provenance_valid_to ON source_provenance(tenant_id,valid_to);
CREATE TABLE IF NOT EXISTS source_imports (
  tenant_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  source_tenant_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  imported_by TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,version_id,source_tenant_id,package_sha256)
);
CREATE TABLE IF NOT EXISTS source_reviews (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  reviewer_id TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ontology_relation_candidates (
  relation_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  ontology_revision TEXT NOT NULL,
  sentence TEXT NOT NULL,
  baseline_revision TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  reasons_json TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT,
  task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  checked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auto_relation_candidate_scan ON ontology_relation_candidates(checked_at,relation_id);
CREATE INDEX IF NOT EXISTS idx_auto_relation_candidate_document ON ontology_relation_candidates(tenant_id,document_id,version_id);
CREATE INDEX IF NOT EXISTS idx_auto_relation_candidate_page ON ontology_relation_candidates(tenant_id,created_at DESC,relation_id DESC);
CREATE TABLE IF NOT EXISTS ontology_relation_migration_errors (
  tenant_id TEXT NOT NULL, document_id TEXT NOT NULL, code TEXT NOT NULL, retry_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,document_id)
);
CREATE TABLE IF NOT EXISTS knowledge_changes (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  connection_id TEXT,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  base_revision TEXT,
  proposal_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('verifying','held','applied','rejected','rolled_back')),
  verification_json TEXT NOT NULL DEFAULT '{}',
  before_json TEXT,
  after_json TEXT,
  applied_revision TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,requested_by,request_key)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_changes_owner ON knowledge_changes(tenant_id,requested_by,created_at DESC);
CREATE TABLE IF NOT EXISTS entity_identities (
  tenant_id TEXT NOT NULL, entity_id TEXT NOT NULL, namespace TEXT NOT NULL, source_id TEXT NOT NULL,
  collection_id TEXT NOT NULL, project_id TEXT NOT NULL DEFAULT '',
  evidence_id TEXT NOT NULL, proof_json TEXT NOT NULL, payload_revision TEXT NOT NULL,
  PRIMARY KEY(tenant_id,entity_id), UNIQUE(tenant_id,namespace,source_id,collection_id,project_id)
);
CREATE TABLE IF NOT EXISTS entity_mention_bindings (
  tenant_id TEXT NOT NULL, mention_id TEXT NOT NULL, entity_id TEXT NOT NULL,
  document_id TEXT NOT NULL, version_id TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY(tenant_id,mention_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_mention_identity ON entity_mention_bindings(tenant_id,entity_id,document_id,version_id);
CREATE TABLE IF NOT EXISTS knowledge_grounding_rules (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK(target_type IN ('statement','relation')),
  predicate TEXT NOT NULL,
  template TEXT NOT NULL,
  package_id TEXT,
  cardinality TEXT NOT NULL CHECK(cardinality IN ('one','many')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  reviewed_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS verified_source_versions (
  tenant_id TEXT NOT NULL,
  version_id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  change_id TEXT NOT NULL,
  as_of TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT,
  created_at TEXT NOT NULL,
  invalidated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_verified_source_document ON verified_source_versions(tenant_id,document_id);
CREATE TABLE IF NOT EXISTS verified_source_links (
  tenant_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  source_document_id TEXT NOT NULL,
  source_version_id TEXT NOT NULL,
  provenance_revision TEXT NOT NULL,
  PRIMARY KEY(tenant_id,version_id,evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_verified_source_dependencies ON verified_source_links(tenant_id,source_document_id);

CREATE TABLE IF NOT EXISTS sensitivity_findings (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  fragment_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('pii', 'secret', 'regulated')),
  pattern_name TEXT NOT NULL,
  masked_sample TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS fragment_fts_morph USING fts5(
  fragment_id UNINDEXED,
  tenant_id UNINDEXED,
  collection_id UNINDEXED,
  security_label UNINDEXED,
  title,
  heading,
  analyzed
);

CREATE VIRTUAL TABLE IF NOT EXISTS fragment_fts_ngram USING fts5(
  fragment_id UNINDEXED,
  tenant_id UNINDEXED,
  collection_id UNINDEXED,
  security_label UNINDEXED,
  title,
  ngrams
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  fragment_id TEXT NOT NULL,
  quote TEXT NOT NULL,
  location TEXT NOT NULL,
  confidence REAL NOT NULL,
  source_authority TEXT NOT NULL DEFAULT 'internal',
  security_label TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  external_id TEXT,
  status TEXT NOT NULL DEFAULT 'published',
  summary TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  security_label TEXT NOT NULL DEFAULT 'internal',
  evidence_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entity_aliases (
  tenant_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  normalized_alias TEXT NOT NULL,
  UNIQUE(tenant_id, normalized_alias, entity_id)
);

CREATE TABLE IF NOT EXISTS relations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  type TEXT NOT NULL,
  label TEXT NOT NULL,
  confidence REAL NOT NULL,
  status TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  observed_at TEXT,
  superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1)),
  superseded_at TEXT,
  superseded_by TEXT,
  extractor_version TEXT NOT NULL,
  evidence_id TEXT,
  security_label TEXT NOT NULL DEFAULT 'internal',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS statements (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subject_id TEXT,
  predicate TEXT NOT NULL,
  object_text TEXT NOT NULL,
  knowledge_type TEXT NOT NULL,
  knowledge_status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (knowledge_status IN ('candidate', 'validated', 'approved', 'published', 'deprecated', 'rejected')),
  confidence REAL NOT NULL,
  evidence_ids_json TEXT NOT NULL,
  source_run_id TEXT,
  artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  conflict_id TEXT,
  security_label TEXT NOT NULL,
  deprecation_reason TEXT,
  valid_from TEXT,
  valid_to TEXT,
  observed_at TEXT,
  superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1)),
  superseded_at TEXT,
  superseded_by TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ontology_extensions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('tenant', 'package')),
  package_id TEXT,
  description TEXT NOT NULL DEFAULT '',
  classes_json TEXT NOT NULL DEFAULT '[]',
  properties_json TEXT NOT NULL DEFAULT '[]',
  relation_types_json TEXT NOT NULL DEFAULT '[]',
  constraints_json TEXT NOT NULL DEFAULT '[]',
  tool_aliases_json TEXT NOT NULL DEFAULT '{}',
  change_kind TEXT NOT NULL CHECK (change_kind IN ('addition', 'removal', 'description', 'narrowing', 'rollback')),
  risk_classification TEXT NOT NULL CHECK (risk_classification IN ('additive', 'destructive', 'description-only')),
  status TEXT NOT NULL CHECK (status IN ('pending_review', 'applied', 'rejected')),
  approval_id TEXT,
  target_extension_id TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT,
  CHECK ((scope_type = 'tenant' AND package_id IS NULL) OR (scope_type = 'package' AND package_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS ontology_packs ${ontologyPackDefinition};

CREATE TABLE IF NOT EXISTS ontology_pack_versions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  version TEXT NOT NULL,
  compatibility_grade TEXT NOT NULL CHECK (compatibility_grade IN ('major', 'minor', 'patch')),
  change_kind TEXT NOT NULL,
  changelog_json TEXT NOT NULL DEFAULT '[]',
  state_json TEXT NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 0 CHECK (is_current IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, package_id, version)
);

CREATE TABLE IF NOT EXISTS knowledge_packages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_type TEXT NOT NULL CHECK (scope_type IN ('tenant', 'collection')),
  collection_id TEXT,
  package_version TEXT NOT NULL,
  ontology_version TEXT NOT NULL,
  compatibility_grade TEXT NOT NULL CHECK (compatibility_grade IN ('major', 'minor', 'patch')),
  object_store_name TEXT NOT NULL,
  object_key TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  status TEXT NOT NULL DEFAULT 'exported' CHECK (status IN ('exported', 'corrupt')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  verified_at TEXT,
  UNIQUE(tenant_id, object_store_name, object_key),
  CHECK ((scope_type = 'tenant' AND collection_id IS NULL)
    OR (scope_type = 'collection' AND collection_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS knowledge_package_migrations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  source_tenant_id TEXT NOT NULL,
  source_ontology_version TEXT NOT NULL,
  target_ontology_version TEXT NOT NULL,
  merge_strategy TEXT CHECK (merge_strategy IS NULL OR merge_strategy IN ('skip', 'overwrite')),
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'completed', 'rejected', 'failed')),
  conflicts_json TEXT NOT NULL DEFAULT '[]',
  approval_id TEXT,
  package_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  staged_object_store_name TEXT,
  staged_object_key TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT
);

CREATE TABLE IF NOT EXISTS ontology_versions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  version TEXT NOT NULL,
  compatibility_grade TEXT NOT NULL CHECK (compatibility_grade IN ('major', 'minor', 'patch')),
  change_kind TEXT NOT NULL,
  changelog_json TEXT NOT NULL,
  state_json TEXT NOT NULL,
  source_extension_id TEXT,
  rollback_from_version TEXT,
  rollback_to_version TEXT,
  is_current INTEGER NOT NULL DEFAULT 0 CHECK (is_current IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, version)
);

CREATE TABLE IF NOT EXISTS conflicts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  statement_ids_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  summary TEXT NOT NULL,
  resolution_hint TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_vectors (
  tenant_id TEXT NOT NULL, fragment_id TEXT NOT NULL REFERENCES fragments(id) ON DELETE CASCADE,
  provider_key TEXT NOT NULL, content_hash TEXT NOT NULL, vector_json TEXT NOT NULL,
  PRIMARY KEY (tenant_id, fragment_id, provider_key)
);
CREATE INDEX IF NOT EXISTS idx_provider_vectors_binding ON provider_vectors(tenant_id,provider_key,fragment_id);
CREATE TABLE IF NOT EXISTS provider_vector_revisions (tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0);
CREATE TRIGGER IF NOT EXISTS provider_vectors_insert_revision AFTER INSERT ON provider_vectors BEGIN
  INSERT INTO provider_vector_revisions VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS provider_vectors_delete_revision AFTER DELETE ON provider_vectors BEGIN
  INSERT INTO provider_vector_revisions VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER IF NOT EXISTS provider_vectors_update_revision AFTER UPDATE ON provider_vectors BEGIN
  INSERT INTO provider_vector_revisions VALUES(OLD.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;
  INSERT INTO provider_vector_revisions VALUES(NEW.tenant_id,1) ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;
END;

CREATE TABLE IF NOT EXISTS page_revisions (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, page_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_packs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  collection_id TEXT NOT NULL,
  security_label TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  manifest_json TEXT NOT NULL,
  items_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_document_packs_owner ON document_packs(tenant_id, created_by, updated_at DESC);
CREATE TABLE IF NOT EXISTS bundled_seed_entries (
  tenant_id TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  document_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  installed_hash TEXT,
  installed_document_version INTEGER,
  installed_page_hash TEXT,
  available_hash TEXT NOT NULL,
  available_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('installing','installed','update_available','customized','deleted')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, pack_key, entry_key)
);
CREATE TABLE IF NOT EXISTS bundled_pack_installations (
  tenant_id TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY (tenant_id,pack_key)
);
CREATE TABLE IF NOT EXISTS bundled_seed_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  entry_key TEXT,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bundled_seed_events ON bundled_seed_events(tenant_id,pack_key,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS bundled_wiki_changes (
  change_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  before_json TEXT NOT NULL,
  applied_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bundled_wiki_reviews (
  change_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  security_label TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deleted_evidence_access (
  tenant_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  evidence_label TEXT NOT NULL,
  fragment_label TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  version_id TEXT,
  PRIMARY KEY(tenant_id,evidence_id)
);
CREATE TABLE IF NOT EXISTS bundled_entry_operations (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,principal_id,request_key)
);
CREATE TABLE IF NOT EXISTS bundled_pack_batches (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,principal_id,request_key)
);
CREATE INDEX IF NOT EXISTS idx_bundled_batches_owner ON bundled_pack_batches(tenant_id,principal_id,pack_key,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_evidence_fragment_anchor ON evidence(tenant_id, fragment_id, created_at, id);

CREATE TABLE IF NOT EXISTS wiki_categories (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, name_key)
);

CREATE TABLE IF NOT EXISTS materialized_pages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  page_type TEXT NOT NULL,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  body_json TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL,
  generator_version TEXT NOT NULL,
  source_snapshot TEXT NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  security_label TEXT NOT NULL,
  category_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, page_type, slug)
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  request_type TEXT NOT NULL CHECK (request_type IN ('tool_call', 'manual', 'page_publish')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'executed')),
  risk_level TEXT NOT NULL,
  summary TEXT NOT NULL,
  action_json TEXT NOT NULL,
  diff_json TEXT NOT NULL DEFAULT 'null',
  preview_json TEXT NOT NULL DEFAULT 'null',
  binding_hash TEXT NOT NULL DEFAULT '',
  renotify_count INTEGER NOT NULL DEFAULT 0 CHECK (renotify_count >= 0),
  last_notified_at TEXT,
  requested_by TEXT NOT NULL,
  requester_type TEXT NOT NULL CHECK (requester_type IN ('user', 'agent')),
  decided_by TEXT,
  decision_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  decided_at TEXT,
  executed_at TEXT
);

CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  risk TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published',
  created_at TEXT NOT NULL,
  created_by TEXT,
  revision TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_versions (
  tenant_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  version TEXT NOT NULL,
  revision TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  created_by TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL,
  request_key TEXT,
  request_hash TEXT,
  PRIMARY KEY (tenant_id,workflow_id,version)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_author_request ON workflow_versions(tenant_id,created_by,request_key) WHERE request_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  reference_name TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  key_version INTEGER NOT NULL CHECK (key_version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, reference_name)
);

CREATE TABLE IF NOT EXISTS workflow_plans (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_version TEXT NOT NULL,
  inputs_json TEXT NOT NULL DEFAULT '{}',
  plan_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_role_policies (
  tenant_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL,
  selection TEXT NOT NULL CHECK(selection IN ('fixed','unique_role')),
  principal_id TEXT,
  required_role TEXT NOT NULL,
  exclude_requester INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,id)
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_version TEXT NOT NULL,
  plan_id TEXT,
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK (status IN ('planned', 'running', 'verifying', 'completed', 'failed', 'compensated', 'cancelled')),
  inputs_json TEXT NOT NULL DEFAULT '{}',
  step_state_json TEXT NOT NULL DEFAULT '[]',
  outputs_json TEXT NOT NULL DEFAULT '{}',
  verification_json TEXT NOT NULL DEFAULT '{}',
  execution_snapshot_json TEXT NOT NULL DEFAULT '{}',
  request_key TEXT,
  request_hash TEXT,
  artifact_hash TEXT NOT NULL DEFAULT '',
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  current_step_id TEXT,
  error TEXT,
  recovery_json TEXT NOT NULL DEFAULT '{}',
  escalation_approval_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  verified_at TEXT,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_signals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('input','event')),
  event_type TEXT NOT NULL DEFAULT '',
  correlation_key TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  actor_acl TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  received_at TEXT NOT NULL,
  consumed_at TEXT,
  UNIQUE(tenant_id,run_id,step_id,request_key)
);
CREATE INDEX IF NOT EXISTS idx_workflow_signal_pending ON workflow_signals(tenant_id,run_id,step_id,kind,consumed_at,received_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_signal_consumed ON workflow_signals(run_id,step_id) WHERE consumed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS workflow_failure_decisions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  failure_id TEXT NOT NULL,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id,run_id,step_id,request_key),
  UNIQUE(tenant_id,run_id,step_id,failure_id)
);

CREATE TABLE IF NOT EXISTS workflow_snapshots (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  workspace_path TEXT NOT NULL,
  existed INTEGER NOT NULL CHECK (existed IN (0, 1)),
  content BLOB,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, run_id, workspace_path)
);

CREATE TABLE IF NOT EXISTS deployments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  workflow_version TEXT NOT NULL,
  run_id TEXT,
  approval_id TEXT NOT NULL UNIQUE,
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  environment TEXT NOT NULL,
  artifact_hash TEXT NOT NULL,
  rollback_plan_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'approval_required'
    CHECK (status IN ('approval_required', 'running', 'verifying', 'completed', 'failed', 'compensated')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deployed_at TEXT
);

CREATE TABLE IF NOT EXISTS previews (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  approval_id TEXT,
  target TEXT NOT NULL,
  before_hash TEXT NOT NULL,
  after_hash TEXT NOT NULL,
  diff_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_artifacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  preview_id TEXT,
  workspace_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_handoffs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  handoff_json TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  job_type TEXT NOT NULL,
  lane TEXT NOT NULL DEFAULT 'interactive' CHECK (lane IN ('interactive', 'batch')),
  resource_id TEXT,
  status TEXT NOT NULL,
  stage TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  checkpoint_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  connector_type TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  credential_ref TEXT,
  credential_key_version INTEGER,
  schedule_expression TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quarantined IN (0, 1)),
  quarantine_reason TEXT,
  quarantined_at TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connector_state (
  tenant_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  cursor TEXT,
  last_sync_at TEXT,
  last_job_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, connector_id)
);

CREATE TABLE IF NOT EXISTS connector_items (
  tenant_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  source_item_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  source_revision TEXT,
  permission_managed INTEGER NOT NULL DEFAULT 0 CHECK (permission_managed IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, connector_id, source_item_id)
);

CREATE TABLE IF NOT EXISTS package_document_access (
  tenant_id TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_tenant_id TEXT NOT NULL,
  package_id TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  source_access_json TEXT NOT NULL,
  identity_mappings_json TEXT NOT NULL,
  principals_json TEXT NOT NULL,
  identity_realm TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, document_id)
);

CREATE TABLE IF NOT EXISTS connector_principal_map (
  tenant_id TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  source_account TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  managed_by_connector INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_connector IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, connector_id, source_account)
);

CREATE TABLE IF NOT EXISTS resource_acl (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  source_account TEXT NOT NULL,
  connector_id TEXT NOT NULL,
  permission TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, resource_type, resource_id, connector_id, source_account, permission)
);

CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('answer', 'evidence', 'entity', 'relation')),
  target_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('wrong-answer', 'wrong-evidence', 'wrong-entity', 'wrong-relation', 'outdated')),
  comment TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'triaged', 'resolved')),
  correction_statement_id TEXT,
  security_label TEXT NOT NULL DEFAULT 'internal',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version > 0),
  dataset_type TEXT NOT NULL CHECK (dataset_type IN ('golden', 'red-team')),
  owner TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  approval_id TEXT,
  approval_history_ref TEXT,
  requirement_ids_json TEXT NOT NULL DEFAULT '[]',
  test_ids_json TEXT NOT NULL DEFAULT '[]',
  content_json TEXT NOT NULL DEFAULT '[]',
  diff_summary_json TEXT NOT NULL DEFAULT '{}',
  privacy_review TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  approved_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  activated_at TEXT,
  UNIQUE(tenant_id, name, version)
);

CREATE TABLE IF NOT EXISTS eval_samples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  principal_hash TEXT NOT NULL,
  question TEXT NOT NULL,
  answer_json TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  query_language TEXT NOT NULL,
  query_type TEXT NOT NULL,
  stratum TEXT NOT NULL,
  answer_status TEXT NOT NULL,
  restricted_evidence INTEGER NOT NULL DEFAULT 0 CHECK (restricted_evidence IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'reviewed')),
  verdict TEXT,
  review_notes TEXT,
  reviewer_hash TEXT,
  reviewed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, correlation_id)
);

CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  config_parameter TEXT NOT NULL,
  arm_a_value_json TEXT NOT NULL,
  arm_b_value_json TEXT NOT NULL,
  traffic_percentage REAL NOT NULL CHECK (traffic_percentage >= 0 AND traffic_percentage <= 100),
  arm_b_percentage REAL NOT NULL DEFAULT 50 CHECK (arm_b_percentage >= 0 AND arm_b_percentage <= 100),
  guardrail_latency_ms REAL NOT NULL CHECK (guardrail_latency_ms > 0),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'stopped')),
  stopped_reason TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  stopped_at TEXT,
  UNIQUE(tenant_id, name)
);

CREATE TABLE IF NOT EXISTS experiment_exposures (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  principal_hash TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  arm TEXT NOT NULL CHECK (arm IN ('A', 'B')),
  parameter_value_json TEXT NOT NULL,
  outcome_metric REAL NOT NULL,
  acl_leak_indicator INTEGER NOT NULL DEFAULT 0 CHECK (acl_leak_indicator >= 0),
  stage_latency_ms REAL NOT NULL DEFAULT 0 CHECK (stage_latency_ms >= 0),
  created_at TEXT NOT NULL,
  UNIQUE(experiment_id, correlation_id)
);

CREATE TABLE IF NOT EXISTS experiment_guardrail_breaches (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  exposure_id TEXT,
  guardrail TEXT NOT NULL CHECK (guardrail IN ('acl_leak', 'stage_latency')),
  observed_value REAL NOT NULL,
  threshold_value REAL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS judges (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  model_version TEXT NOT NULL,
  excluded_from_gates INTEGER NOT NULL DEFAULT 0 CHECK (excluded_from_gates IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, name, rubric_version, model_version)
);

CREATE TABLE IF NOT EXISTS judge_calibration_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  judge_id TEXT NOT NULL,
  rubric_version TEXT NOT NULL,
  model_version TEXT NOT NULL,
  sample_count INTEGER NOT NULL CHECK (sample_count > 0),
  agreement_count INTEGER NOT NULL CHECK (agreement_count >= 0),
  agreement_rate REAL NOT NULL CHECK (agreement_rate >= 0 AND agreement_rate <= 1),
  threshold REAL NOT NULL CHECK (threshold >= 0 AND threshold <= 1),
  human_labels_json TEXT NOT NULL,
  judge_labels_json TEXT NOT NULL,
  calibrated_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_candidates (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  dataset_name TEXT NOT NULL,
  dataset_id TEXT,
  feedback_id TEXT NOT NULL,
  attached_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, dataset_name, feedback_id)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('document', 'entity', 'topic')),
  target_id TEXT,
  keyword TEXT,
  normalized_keyword TEXT,
  created_at TEXT NOT NULL,
  CHECK (
    (target_type IN ('document', 'entity') AND target_id IS NOT NULL AND keyword IS NULL AND normalized_keyword IS NULL)
    OR (target_type = 'topic' AND target_id IS NULL AND keyword IS NOT NULL AND normalized_keyword IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  change_type TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  reference_type TEXT NOT NULL,
  reference_id TEXT NOT NULL,
  reference_link TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  read_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(subscription_id, change_type, reference_type, reference_id)
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  published_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, event_type, aggregate_id, created_at)
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  endpoint_url TEXT NOT NULL,
  secret_ref TEXT NOT NULL,
  secret_key_version INTEGER,
  event_types_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  webhook_id TEXT NOT NULL,
  outbox_id TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_attempt_at TEXT,
  delivered_at TEXT,
  last_error TEXT,
  response_status INTEGER,
  PRIMARY KEY(webhook_id, outbox_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  decision TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  previous_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS revoked_credentials (
  tenant_id TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  credential_key_version INTEGER,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('model', 'connector')),
  resource_id TEXT,
  reason TEXT NOT NULL,
  revoked_by TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, credential_ref)
);

CREATE TABLE IF NOT EXISTS legal_holds (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('document', 'conversation', 'audit_range')),
  target_id TEXT,
  range_start TEXT,
  range_end TEXT,
  reason TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_by TEXT,
  released_at TEXT,
  CHECK (
    (target_type IN ('document', 'conversation') AND target_id IS NOT NULL AND range_start IS NULL AND range_end IS NULL)
    OR (target_type = 'audit_range' AND target_id IS NULL AND range_start IS NOT NULL AND range_end IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS audit_retention_checkpoints (
  tenant_id TEXT PRIMARY KEY,
  last_deleted_seq INTEGER NOT NULL,
  last_deleted_hash TEXT NOT NULL,
  deleted_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS incident_evidence_bundles (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  audit_ids_json TEXT NOT NULL,
  audit_entries_json TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_incident_evidence_bundles_immutable_update
BEFORE UPDATE ON incident_evidence_bundles
BEGIN
  SELECT RAISE(ABORT, 'incident evidence bundles are immutable');
END;

CREATE TRIGGER IF NOT EXISTS trg_incident_evidence_bundles_immutable_delete
BEFORE DELETE ON incident_evidence_bundles
BEGIN
  SELECT RAISE(ABORT, 'incident evidence bundles are immutable');
END;

CREATE TABLE IF NOT EXISTS knowledge_gaps (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  question TEXT NOT NULL,
  missing TEXT NOT NULL,
  suggested_sources_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS review_resolutions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('feedback','gap','stale','change')),
  item_id TEXT NOT NULL,
  item_revision TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('open','triaged','resolved')),
  reason TEXT NOT NULL,
  replacement_id TEXT,
  principal_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_review_resolutions_item ON review_resolutions(tenant_id,item_type,item_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS knowledge_change_rechecks (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  change_id TEXT NOT NULL,
  task_id TEXT NOT NULL UNIQUE,
  principal_id TEXT NOT NULL,
  request_key TEXT,
  review_revision TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id,principal_id,request_key)
);
CREATE INDEX IF NOT EXISTS idx_change_rechecks_item ON knowledge_change_rechecks(tenant_id,change_id,sequence DESC);

CREATE TABLE IF NOT EXISTS research_spaces (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  selection_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,principal_id,request_key)
);
CREATE INDEX IF NOT EXISTS idx_research_spaces_owner ON research_spaces(tenant_id,principal_id,status,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS research_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note','bookmark','question','task')),
  body_json TEXT NOT NULL,
  task_id TEXT,
  parent_id TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  request_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id,space_id,request_key),
  FOREIGN KEY (space_id) REFERENCES research_spaces(id)
);
CREATE INDEX IF NOT EXISTS idx_research_items_space ON research_items(tenant_id,space_id,deleted,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  objective TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  profile TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  context_pack_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  cancelled_at TEXT,
  cancelled_by TEXT
);

CREATE TABLE IF NOT EXISTS session_messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS context_packs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT,
  principal_id TEXT NOT NULL,
  acl_fingerprint TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  session_id TEXT,
  objective TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed')),
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT,
  session_id TEXT,
  run_id TEXT,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_tool_tasks (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  binding_hash TEXT NOT NULL,
  arguments_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_tool_tasks_run ON workflow_tool_tasks(tenant_id, run_id, step_id);

CREATE TABLE IF NOT EXISTS agent_executors (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  connection_id TEXT NOT NULL UNIQUE,
  profile TEXT NOT NULL,
  modes_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision TEXT NOT NULL,
  last_seen_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_executor_owner ON agent_executors(tenant_id, owner_id, profile);
CREATE TABLE IF NOT EXISTS agent_delegations (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  executor_id TEXT NOT NULL,
  executor_revision TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('analysis', 'external_action')),
  worker_acl TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  claim_hash TEXT,
  lease_expires_at TEXT,
  completion_hash TEXT,
  completed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delegation_claim ON agent_delegations(executor_id, claim_hash) WHERE claim_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_delegation_executor ON agent_delegations(executor_id, task_id);

CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  principal_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL,
  arguments_hash TEXT NOT NULL,
  policy_decision TEXT NOT NULL,
  risk_level TEXT,
  profile TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, principal_id, key)
);

CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  metric_value REAL NOT NULL,
  labels_json TEXT NOT NULL DEFAULT '{}',
  recorded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quota_limits (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  dimension TEXT NOT NULL CHECK (dimension IN ('principal', 'tenant', 'tool', 'model', 'connector', 'storage')),
  dimension_id TEXT NOT NULL,
  metric TEXT NOT NULL CHECK (metric IN ('calls', 'bytes')),
  limit_value INTEGER NOT NULL CHECK (limit_value >= 0),
  window_seconds INTEGER CHECK (window_seconds IS NULL OR window_seconds > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, dimension, dimension_id, metric)
);

CREATE TABLE IF NOT EXISTS usage_counters (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  dimension TEXT NOT NULL CHECK (dimension IN ('principal', 'tenant', 'tool', 'model', 'connector')),
  dimension_id TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_seconds INTEGER NOT NULL CHECK (window_seconds > 0),
  call_count INTEGER NOT NULL DEFAULT 0 CHECK (call_count >= 0),
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, dimension, dimension_id, window_start, window_seconds)
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  tool_name TEXT,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('model', 'embedding', 'rerank', 'connector')),
  model_id TEXT,
  connector_id TEXT,
  characters INTEGER NOT NULL DEFAULT 0 CHECK (characters >= 0),
  tokens INTEGER NOT NULL DEFAULT 0 CHECK (tokens >= 0),
  calls INTEGER NOT NULL DEFAULT 1 CHECK (calls >= 0),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budgets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  model_id TEXT,
  metric TEXT NOT NULL CHECK (metric IN ('tokens', 'calls')),
  limit_value INTEGER NOT NULL CHECK (limit_value >= 0),
  period_seconds INTEGER NOT NULL CHECK (period_seconds > 0),
  window_start TEXT NOT NULL,
  notified_window_start TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS storage_reservations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_scope ON documents(tenant_id, collection_id, security_label, status);
CREATE INDEX IF NOT EXISTS idx_documents_recent ON documents(tenant_id,updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_documents_collection_recent ON documents(tenant_id,collection_id,updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_fragments_scope ON fragments(tenant_id, collection_id, security_label);
CREATE INDEX IF NOT EXISTS idx_fragments_tenant_recent ON fragments(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fragments_tenant_id ON fragments(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_fragments_project_recent ON fragments(tenant_id, project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fragments_document ON fragments(tenant_id, document_id);
CREATE INDEX IF NOT EXISTS idx_fragments_version ON fragments(tenant_id, version_id, security_label);
CREATE INDEX IF NOT EXISTS idx_evidence_fragment ON evidence(tenant_id, fragment_id);
CREATE INDEX IF NOT EXISTS idx_evidence_document ON evidence(tenant_id, document_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_tenant_identity ON evidence(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_fragments_scope_recent ON fragments(tenant_id, collection_id, security_label, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sensitivity_findings_document ON sensitivity_findings(tenant_id, document_id);
CREATE INDEX IF NOT EXISTS idx_sensitivity_findings_fragment ON sensitivity_findings(fragment_id);
CREATE INDEX IF NOT EXISTS idx_entities_scope ON entities(tenant_id, type, security_label);
CREATE INDEX IF NOT EXISTS idx_entities_evidence ON entities(tenant_id, evidence_id);
CREATE INDEX IF NOT EXISTS idx_entities_metadata ON entities(tenant_id, type, name, project_id, id)
  WHERE external_id GLOB 'document-knowledge:*';
CREATE INDEX IF NOT EXISTS idx_entity_aliases_entity ON entity_aliases(tenant_id, entity_id);
CREATE INDEX IF NOT EXISTS idx_relations_source ON relations(tenant_id, source_id);
CREATE INDEX IF NOT EXISTS idx_relations_target ON relations(tenant_id, target_id);
CREATE INDEX IF NOT EXISTS idx_relations_evidence ON relations(tenant_id, evidence_id);
CREATE INDEX IF NOT EXISTS idx_relations_valid_from ON relations(tenant_id,valid_from) WHERE valid_from IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_relations_valid_to ON relations(tenant_id,valid_to) WHERE valid_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ontology_extensions_tenant_status ON ontology_extensions(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ontology_extensions_package ON ontology_extensions(tenant_id, package_id, status);
CREATE INDEX IF NOT EXISTS idx_ontology_packs_tenant_status ON ontology_packs(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ontology_packs_collection ON ontology_packs(tenant_id, collection_id, status);
CREATE INDEX IF NOT EXISTS idx_ontology_pack_versions_history ON ontology_pack_versions(tenant_id, package_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ontology_pack_versions_current ON ontology_pack_versions(tenant_id, package_id) WHERE is_current = 1;
CREATE INDEX IF NOT EXISTS idx_ontology_versions_tenant_created ON ontology_versions(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_packages_tenant_created ON knowledge_packages(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_package_migrations_tenant_created ON knowledge_package_migrations(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_package_migrations_approval ON knowledge_package_migrations(tenant_id, approval_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ontology_versions_current ON ontology_versions(tenant_id) WHERE is_current = 1;
CREATE INDEX IF NOT EXISTS idx_audit_tenant_seq ON audit_log(tenant_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_revoked_credentials_resource ON revoked_credentials(tenant_id, resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_incident_evidence_tenant_created ON incident_evidence_bundles(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_incident_evidence_incident ON incident_evidence_bundles(tenant_id, incident_id, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_tenant_created ON jobs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_connectors_tenant_type ON connectors(tenant_id, connector_type, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_connectors_tenant_enabled ON connectors(tenant_id, enabled, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_connector_state_last_job ON connector_state(tenant_id, last_job_id);
CREATE INDEX IF NOT EXISTS idx_connector_items_document ON connector_items(tenant_id, document_id);
CREATE INDEX IF NOT EXISTS idx_connector_items_connector_updated ON connector_items(tenant_id, connector_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_connector_principal_map_principal ON connector_principal_map(tenant_id, connector_id, principal_id);
CREATE INDEX IF NOT EXISTS idx_resource_acl_resource ON resource_acl(tenant_id, resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_resource_acl_principal ON resource_acl(tenant_id, principal_id, resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_resource_acl_connector ON resource_acl(tenant_id, connector_id, resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_feedback_tenant_status ON feedback(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_principal_created ON feedback(tenant_id, principal_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_principal_target ON subscriptions(
  tenant_id, principal_id, target_type, COALESCE(target_id, ''), COALESCE(normalized_keyword, '')
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_target ON subscriptions(tenant_id, target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_notifications_principal_created ON notifications(tenant_id, principal_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_subscription ON notifications(subscription_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_messages ON session_messages(tenant_id, session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tool_calls_running ON tool_calls(tenant_id, session_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_tenant_status ON tasks(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_tenant_run ON tasks(tenant_id, run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_tenant_principal ON agent_runs(tenant_id, principal_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_approvals_tenant_status ON approvals(tenant_id, status, expires_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prompts_tenant_name_version ON prompts(tenant_id, name, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_prompts_one_approved ON prompts(tenant_id, name) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_supply_chain_attestations_tenant ON supply_chain_attestations(tenant_id, attestation_type);
CREATE INDEX IF NOT EXISTS idx_tool_schema_registry_tenant ON tool_schema_registry(tenant_id, name);
CREATE INDEX IF NOT EXISTS idx_local_users_tenant_status ON local_users(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_local_auth_sessions_user_expiry ON local_auth_sessions(user_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_feature_flags_lookup ON feature_flags(tenant_id, name, environment, profile);
CREATE INDEX IF NOT EXISTS idx_datasets_tenant_name_version ON datasets(tenant_id, name, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_datasets_one_active ON datasets(tenant_id, name) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_dataset_candidates_name ON dataset_candidates(tenant_id, dataset_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_samples_queue ON eval_samples(tenant_id, status, restricted_evidence, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_samples_stratum ON eval_samples(tenant_id, stratum, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiments_tenant_status ON experiments(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiment_exposures_arm ON experiment_exposures(tenant_id, experiment_id, arm, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_experiment_guardrail_breaches ON experiment_guardrail_breaches(tenant_id, experiment_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_judges_tenant_versions ON judges(tenant_id, rubric_version, model_version);
CREATE INDEX IF NOT EXISTS idx_judge_calibration_runs ON judge_calibration_runs(tenant_id, judge_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbox_delivery ON outbox(tenant_id, published_at, created_at);
CREATE INDEX IF NOT EXISTS idx_webhooks_tenant_enabled ON webhooks(tenant_id, enabled, created_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending ON webhook_deliveries(webhook_id, delivered_at, last_attempt_at);
CREATE INDEX IF NOT EXISTS idx_workflows_tenant_status ON workflows(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_secrets_reference ON secrets(reference_name, tenant_id);
CREATE INDEX IF NOT EXISTS idx_workflow_plans_tenant_workflow ON workflow_plans(tenant_id, workflow_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant_status ON workflow_runs(tenant_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant_workflow ON workflow_runs(tenant_id, workflow_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_snapshots_tenant_run ON workflow_snapshots(tenant_id, run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deployments_tenant_status ON deployments(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_previews_tenant_run ON previews(tenant_id, run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_previews_tenant_approval ON previews(tenant_id, approval_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_artifacts_tenant_run ON workflow_artifacts(tenant_id, run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_handoffs_tenant_run ON workflow_handoffs(tenant_id, run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_quota_limits_lookup ON quota_limits(tenant_id, dimension, dimension_id, metric);
CREATE INDEX IF NOT EXISTS idx_usage_counters_window ON usage_counters(tenant_id, dimension, dimension_id, window_start);
CREATE INDEX IF NOT EXISTS idx_usage_events_tenant_created ON usage_events(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_events_model_created ON usage_events(tenant_id, model_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_budgets_unique_scope ON budgets(tenant_id, COALESCE(model_id, ''), metric);
CREATE INDEX IF NOT EXISTS idx_storage_reservations_tenant_expiry ON storage_reservations(tenant_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_legal_holds_active_target ON legal_holds(tenant_id, active, target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_legal_holds_active_range ON legal_holds(tenant_id, active, target_type, range_start, range_end);
`;

export function migrateWorkflowRunsForRecovery(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(workflow_runs)').all() as Array<{ name: string }>)
    .map((column) => column.name));
  if (!columns.has('recovery_json')) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN recovery_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!columns.has('escalation_approval_id')) {
    db.exec('ALTER TABLE workflow_runs ADD COLUMN escalation_approval_id TEXT');
  }
  if (!columns.has('execution_snapshot_json')) {
    db.exec("ALTER TABLE workflow_runs ADD COLUMN execution_snapshot_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!columns.has('request_key')) db.exec('ALTER TABLE workflow_runs ADD COLUMN request_key TEXT');
  if (!columns.has('request_hash')) db.exec('ALTER TABLE workflow_runs ADD COLUMN request_hash TEXT');
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='workflow_runs'").get() as { sql: string };
  if (!table.sql.includes("'cancelled'")) {
    // Preserve all columns and children, including pending signals. DROP with FK
    // enforcement enabled would cascade-delete those signals during migration.
    const definition = table.sql.replace(/CREATE TABLE\s+(?:"workflow_runs"|workflow_runs)/i, 'CREATE TABLE workflow_runs_status_migration')
      .replace(/CHECK\s*\(\s*status\s+IN\s*\([^)]*\)\s*\)/i,
        "CHECK (status IN ('planned','running','verifying','completed','failed','compensated','cancelled'))");
    const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='workflow_runs' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as {sql:string}[];
    const foreignKeys = Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys);
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      db.exec(definition);
      db.exec('INSERT INTO workflow_runs_status_migration SELECT * FROM workflow_runs');
      db.exec('DROP TABLE workflow_runs');
      db.exec('ALTER TABLE workflow_runs_status_migration RENAME TO workflow_runs');
      for (const object of objects) db.exec(object.sql);
      if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Workflow migration would break foreign keys');
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    finally { db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`); }
  }
  const requestIndex = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_workflow_run_request'").get();
  if (requestIndex && !String(requestIndex.sql).includes('requester_id')) db.exec('DROP INDEX idx_workflow_run_request');
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_run_request ON workflow_runs(tenant_id,COALESCE(json_extract(execution_snapshot_json,'$.requester_id'),json_extract(execution_snapshot_json,'$.principal_id')),request_key) WHERE request_key IS NOT NULL");
  db.exec('CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant_status ON workflow_runs(tenant_id, status, updated_at DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant_workflow ON workflow_runs(tenant_id, workflow_id, created_at DESC)');
}

export function migrateWorkflowVersionActors(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(workflow_versions)').all() as {name:string}[];
  if (!columns.some(column => column.name === 'actor_id')) db.exec('ALTER TABLE workflow_versions ADD COLUMN actor_id TEXT');
  const index = db.prepare("SELECT sql FROM sqlite_master WHERE name='idx_workflow_author_request'").get();
  if (index && !String(index.sql).includes('actor_id')) db.exec('DROP INDEX idx_workflow_author_request');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_author_request ON workflow_versions(tenant_id,COALESCE(actor_id,created_by),request_key) WHERE request_key IS NOT NULL');
}

export function migrateReviewResolutionKinds(db: DatabaseSync): void {
  const table = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='review_resolutions'").get() as {sql: string};
  if (table.sql.includes("'change'")) return;
  const definition = table.sql.replace(/CREATE TABLE\s+(?:"review_resolutions"|review_resolutions)/i, 'CREATE TABLE review_resolutions_kind_migration')
    .replace(/CHECK\s*\(\s*item_type\s+IN\s*\([^)]*\)\s*\)/i, "CHECK (item_type IN ('feedback','gap','stale','change'))");
  const objects = db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='review_resolutions' AND type IN ('index','trigger') AND sql IS NOT NULL").all() as {sql: string}[];
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(definition);
    db.exec('INSERT INTO review_resolutions_kind_migration SELECT * FROM review_resolutions');
    db.exec('DROP TABLE review_resolutions');
    db.exec('ALTER TABLE review_resolutions_kind_migration RENAME TO review_resolutions');
    for (const object of objects) db.exec(object.sql);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function migrateOntologyPackIds(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(ontology_packs)').all();
  if (columns.some(column => column.name === 'tenant_id' && column.pk)) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const objects = db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name = 'ontology_packs'
      AND type IN ('index', 'trigger') AND sql IS NOT NULL`).all();
    db.exec(`CREATE TABLE ontology_packs_migration ${ontologyPackDefinition};
      INSERT INTO ontology_packs_migration SELECT * FROM ontology_packs;
      DROP TABLE ontology_packs;
      ALTER TABLE ontology_packs_migration RENAME TO ontology_packs;`);
    for (const object of objects) db.exec(String(object.sql));
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function applyDefensiveMigrations(db: DatabaseSync): void {
  migrateOntologyPackIds(db);
  if (!db.prepare('PRAGMA table_info(agent_connections)').all().some(column => column.name === 'access_lifetime_seconds')) {
    db.exec('ALTER TABLE agent_connections ADD COLUMN access_lifetime_seconds INTEGER NOT NULL DEFAULT 3600');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_agent_current_credential ON agent_credentials(connection_id) WHERE rotated_at IS NULL');
  const entityPropertyColumns=new Set((db.prepare('PRAGMA table_info(entities)').all() as Array<{name:string}>).map(row=>row.name));
  if(!entityPropertyColumns.has('properties_json')) db.exec("ALTER TABLE entities ADD COLUMN properties_json TEXT NOT NULL DEFAULT '{}'");
  migrateReviewResolutionKinds(db);
  const workflowColumns = new Set((db.prepare('PRAGMA table_info(workflows)').all() as {name:string}[]).map(column => column.name));
  for (const name of ['created_by', 'revision', 'updated_at']) {
    if (!workflowColumns.has(name)) db.exec(`ALTER TABLE workflows ADD COLUMN ${name} TEXT`);
  }
  for (const row of db.prepare('SELECT id,definition_json,created_at FROM workflows WHERE revision IS NULL').all()) {
    db.prepare('UPDATE workflows SET revision=?,updated_at=COALESCE(updated_at,created_at) WHERE id=?')
      .run(sha256(String(row.definition_json)),row.id);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_workflow_owner_page ON workflows(tenant_id,created_by,created_at DESC,id DESC)');
  migrateWorkflowVersionActors(db);
  const deletedEvidenceColumns = new Set((db.prepare('PRAGMA table_info(deleted_evidence_access)').all() as Array<{name: string}>).map(column => column.name));
  if (!deletedEvidenceColumns.has('version_id')) db.exec('ALTER TABLE deleted_evidence_access ADD COLUMN version_id TEXT');
  const taskColumns = new Set((db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map((column) => column.name));
  for (const [name, type] of Object.entries({ principal_snapshot_json: 'TEXT', replay_policy: "TEXT NOT NULL DEFAULT 'manual'", request_key: 'TEXT', request_hash: 'TEXT', retry_of: 'TEXT',
    stage: "TEXT NOT NULL DEFAULT 'queued'", attempts: 'INTEGER NOT NULL DEFAULT 0', execution_token: 'TEXT' })) {
    if (!taskColumns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_task_request_key ON tasks(tenant_id,principal_id,request_key) WHERE request_key IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_owner_created ON tasks(tenant_id,principal_id,created_at DESC,id DESC)');
  const changeColumns = new Set((db.prepare('PRAGMA table_info(knowledge_changes)').all() as Array<{ name: string }>).map((column) => column.name));
  const bundledColumns = new Set((db.prepare('PRAGMA table_info(bundled_seed_entries)').all() as Array<{name:string}>).map(column=>column.name));
  if (!bundledColumns.has('reviewed_hash')) db.exec('ALTER TABLE bundled_seed_entries ADD COLUMN reviewed_hash TEXT');
  if (!bundledColumns.has('source_baseline_json')) db.exec('ALTER TABLE bundled_seed_entries ADD COLUMN source_baseline_json TEXT');
  for(const name of ['wiki_available_json','wiki_available_hash','wiki_baseline_json','wiki_baseline_hash','wiki_baseline_access_json','wiki_last_change_id']) {
    if(!bundledColumns.has(name))db.exec(`ALTER TABLE bundled_seed_entries ADD COLUMN ${name} TEXT`);
  }
  const installationColumns=new Set((db.prepare('PRAGMA table_info(bundled_pack_installations)').all() as Array<{name:string}>).map(column=>column.name));
  if(!installationColumns.has('collection_id'))db.exec('ALTER TABLE bundled_pack_installations ADD COLUMN collection_id TEXT');
  if (!changeColumns.has('task_id')) db.exec('ALTER TABLE knowledge_changes ADD COLUMN task_id TEXT');
  for (const table of ['statements', 'relations']) {
    const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map(column => column.name));
    if (!columns.has('verification_json')) db.exec(`ALTER TABLE ${table} ADD COLUMN verification_json TEXT`);
  }
  // Legacy originals keep their immutable hash, but receive no inferred trust or authorship.
  db.exec(`INSERT OR IGNORE INTO source_provenance
    (version_id,tenant_id,document_id,original_hash,ingested_by,actor_kind,content_origin,source_class,trust_level,origin_group,captured_at,updated_at)
    SELECT id,tenant_id,document_id,content_hash,'legacy:unknown','system','unknown','unknown','unreviewed','content:' || content_hash,created_at,created_at
    FROM document_versions`);
  const userColumns = db.prepare('PRAGMA table_info(local_users)').all() as Array<{ name: string }>;
  if (!userColumns.some((column) => column.name === 'project_ids_json')) {
    db.exec("ALTER TABLE local_users ADD COLUMN project_ids_json TEXT NOT NULL DEFAULT '[]'");
  }
  migrateWorkflowRunsForRecovery(db);
  const pageColumns = new Set((db.prepare('PRAGMA table_info(materialized_pages)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!pageColumns.has('category_id')) {
    db.exec('ALTER TABLE materialized_pages ADD COLUMN category_id TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_materialized_pages_category ON materialized_pages(tenant_id, category_id, page_type, status, updated_at DESC)');
  const ontologyExtensionColumns = new Set((db.prepare('PRAGMA table_info(ontology_extensions)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!ontologyExtensionColumns.has('tool_aliases_json')) {
    db.exec("ALTER TABLE ontology_extensions ADD COLUMN tool_aliases_json TEXT NOT NULL DEFAULT '{}'");
  }
  const tenantColumns = new Set((db.prepare('PRAGMA table_info(tenants)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!tenantColumns.has('settings_json')) {
    db.exec("ALTER TABLE tenants ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!tenantColumns.has('encryption_key_ref')) {
    db.exec("ALTER TABLE tenants ADD COLUMN encryption_key_ref TEXT NOT NULL DEFAULT 'local:default'");
  }
  if (!tenantColumns.has('key_version')) {
    db.exec('ALTER TABLE tenants ADD COLUMN key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version > 0)');
  }
  if (!tenantColumns.has('quota_profile_json')) {
    db.exec("ALTER TABLE tenants ADD COLUMN quota_profile_json TEXT NOT NULL DEFAULT '{\"name\":\"default\"}'");
  }
  if (!tenantColumns.has('feature_flags_json')) {
    db.exec("ALTER TABLE tenants ADD COLUMN feature_flags_json TEXT NOT NULL DEFAULT '{}'");
  }
  if (!tenantColumns.has('status')) {
    db.exec("ALTER TABLE tenants ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted'))");
  }
  if (!tenantColumns.has('updated_at')) {
    db.exec("ALTER TABLE tenants ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
  }
  if (!tenantColumns.has('deleted_at')) {
    db.exec('ALTER TABLE tenants ADD COLUMN deleted_at TEXT');
  }
  db.exec("UPDATE tenants SET updated_at = created_at WHERE updated_at = ''");

  if (!(db.prepare('PRAGMA table_info(fact_verifier_settings)').all() as Array<{name: string}>).some(column => column.name === 'fallback_model_id')) {
    db.exec('ALTER TABLE fact_verifier_settings ADD COLUMN fallback_model_id TEXT');
  }

  const modelColumns = new Set((db.prepare('PRAGMA table_info(model_registry)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!modelColumns.has('credential_ref')) {
    db.exec('ALTER TABLE model_registry ADD COLUMN credential_ref TEXT');
  }
  if (!modelColumns.has('credential_key_version')) {
    db.exec('ALTER TABLE model_registry ADD COLUMN credential_key_version INTEGER');
  }
  if (!modelColumns.has('content_sha256')) {
    db.exec("ALTER TABLE model_registry ADD COLUMN content_sha256 TEXT NOT NULL DEFAULT ''");
  }

  const promptColumns = new Set((db.prepare('PRAGMA table_info(prompts)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!promptColumns.has('content_sha256')) {
    db.exec("ALTER TABLE prompts ADD COLUMN content_sha256 TEXT NOT NULL DEFAULT ''");
  }
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_model_registry_content_sha256
    AFTER INSERT ON model_registry WHEN NEW.content_sha256 = ''
    BEGIN
      UPDATE model_registry SET content_sha256 = supply_chain_sha256(
        NEW.name, NEW.kind, NEW.endpoint, NEW.capabilities_json, NEW.cost_json, NEW.data_policy
      ) WHERE id = NEW.id;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_prompts_content_sha256
    AFTER INSERT ON prompts WHEN NEW.content_sha256 = ''
    BEGIN
      UPDATE prompts SET content_sha256 = supply_chain_sha256(
        NEW.name, NEW.version, NEW.body, NEW.variables_json, NEW.evaluation_json
      ) WHERE id = NEW.id;
    END`);
  db.exec(`UPDATE model_registry SET content_sha256 = supply_chain_sha256(
      name, kind, endpoint, capabilities_json, cost_json, data_policy
    ) WHERE content_sha256 = ''`);
  db.exec(`UPDATE prompts SET content_sha256 = supply_chain_sha256(
      name, version, body, variables_json, evaluation_json
    ) WHERE content_sha256 = ''`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_model_registry_content_sha256_immutable
    BEFORE UPDATE OF content_sha256 ON model_registry
    WHEN OLD.content_sha256 <> '' AND NEW.content_sha256 <> OLD.content_sha256
    BEGIN SELECT RAISE(ABORT, 'model_registry content_sha256 is immutable'); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_prompts_content_sha256_immutable
    BEFORE UPDATE OF content_sha256 ON prompts
    WHEN OLD.content_sha256 <> '' AND NEW.content_sha256 <> OLD.content_sha256
    BEGIN SELECT RAISE(ABORT, 'prompts content_sha256 is immutable'); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_tool_schema_content_sha256
    AFTER INSERT ON tool_schema_registry WHEN NEW.content_sha256 = ''
    BEGIN
      UPDATE tool_schema_registry SET content_sha256 = supply_chain_sha256(NEW.name, NEW.version, NEW.schema_json)
      WHERE tenant_id = NEW.tenant_id AND name = NEW.name AND version = NEW.version;
    END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_tool_schema_content_sha256_immutable
    BEFORE UPDATE OF content_sha256 ON tool_schema_registry
    WHEN OLD.content_sha256 <> '' AND NEW.content_sha256 <> OLD.content_sha256
    BEGIN SELECT RAISE(ABORT, 'tool schema content_sha256 is immutable'); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_sbom_attestation_immutable
    BEFORE UPDATE OF source_path, content_json, content_sha256 ON supply_chain_attestations
    BEGIN SELECT RAISE(ABORT, 'supply-chain attestations are immutable'); END`);

  const agentColumns = new Set((db.prepare('PRAGMA table_info(agent_registry)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!agentColumns.has('enabled')) {
    db.exec('ALTER TABLE agent_registry ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))');
  }
  if (!agentColumns.has('credential_key_version')) {
    db.exec('ALTER TABLE agent_registry ADD COLUMN credential_key_version INTEGER');
  }

  const outboxColumns = new Set((db.prepare('PRAGMA table_info(outbox)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!outboxColumns.has('attempt_count')) {
    db.exec('ALTER TABLE outbox ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0)');
  }
  if (!outboxColumns.has('last_attempt_at')) {
    db.exec('ALTER TABLE outbox ADD COLUMN last_attempt_at TEXT');
  }
  if (!outboxColumns.has('last_error')) {
    db.exec('ALTER TABLE outbox ADD COLUMN last_error TEXT');
  }

  const feedbackColumns = new Set((db.prepare('PRAGMA table_info(feedback)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!feedbackColumns.has('security_label')) {
    db.exec("ALTER TABLE feedback ADD COLUMN security_label TEXT NOT NULL DEFAULT 'internal'");
  }

  const documentColumns = new Set((db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!documentColumns.has('sensitivity_summary')) {
    db.exec("ALTER TABLE documents ADD COLUMN sensitivity_summary TEXT NOT NULL DEFAULT '{}'");
  }
  if (!documentColumns.has('retention_until')) {
    db.exec('ALTER TABLE documents ADD COLUMN retention_until TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_documents_retention ON documents(tenant_id, status, retention_until)');

  const versionColumns = new Set((db.prepare('PRAGMA table_info(document_versions)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!versionColumns.has('parser_version')) {
    db.exec("ALTER TABLE document_versions ADD COLUMN parser_version TEXT NOT NULL DEFAULT '1.0.0'");
  }
  if (!versionColumns.has('ocr_confidence')) {
    db.exec('ALTER TABLE document_versions ADD COLUMN ocr_confidence REAL');
  }
  if (!versionColumns.has('ocr_regions')) {
    db.exec("ALTER TABLE document_versions ADD COLUMN ocr_regions TEXT NOT NULL DEFAULT '[]'");
  }

  const fragmentColumns = new Set((db.prepare('PRAGMA table_info(fragments)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!fragmentColumns.has('embedding_version')) {
    db.exec("ALTER TABLE fragments ADD COLUMN embedding_version TEXT NOT NULL DEFAULT 'builtin-hash-192@1.0.0'");
  }

  const relationColumns = new Set((db.prepare('PRAGMA table_info(relations)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!relationColumns.has('valid_from')) {
    db.exec('ALTER TABLE relations ADD COLUMN valid_from TEXT');
  }
  if (!relationColumns.has('valid_to')) {
    db.exec('ALTER TABLE relations ADD COLUMN valid_to TEXT');
  }
  if (!relationColumns.has('observed_at')) {
    db.exec('ALTER TABLE relations ADD COLUMN observed_at TEXT');
  }
  if (!relationColumns.has('superseded')) {
    db.exec('ALTER TABLE relations ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1))');
  }
  if (!relationColumns.has('superseded_at')) {
    db.exec('ALTER TABLE relations ADD COLUMN superseded_at TEXT');
  }
  if (!relationColumns.has('superseded_by')) {
    db.exec('ALTER TABLE relations ADD COLUMN superseded_by TEXT');
  }
  db.exec('UPDATE relations SET observed_at = created_at WHERE observed_at IS NULL');
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_relations_default_observed_at
    AFTER INSERT ON relations WHEN NEW.observed_at IS NULL
    BEGIN UPDATE relations SET observed_at = NEW.created_at WHERE id = NEW.id; END`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_relations_temporal ON relations(tenant_id, source_id, target_id, valid_from, valid_to, superseded)');

  const statementColumns = new Set((db.prepare('PRAGMA table_info(statements)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!statementColumns.has('knowledge_status')) {
    db.exec(`ALTER TABLE statements ADD COLUMN knowledge_status TEXT NOT NULL DEFAULT 'candidate'
      CHECK (knowledge_status IN ('candidate', 'validated', 'approved', 'published', 'deprecated', 'rejected'))`);
  }
  if (!statementColumns.has('source_run_id')) {
    db.exec('ALTER TABLE statements ADD COLUMN source_run_id TEXT');
  }
  if (!statementColumns.has('artifact_ids_json')) {
    db.exec("ALTER TABLE statements ADD COLUMN artifact_ids_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!statementColumns.has('deprecation_reason')) {
    db.exec('ALTER TABLE statements ADD COLUMN deprecation_reason TEXT');
  }
  if (!statementColumns.has('valid_from')) {
    db.exec('ALTER TABLE statements ADD COLUMN valid_from TEXT');
  }
  if (!statementColumns.has('valid_to')) {
    db.exec('ALTER TABLE statements ADD COLUMN valid_to TEXT');
  }
  if (!statementColumns.has('observed_at')) {
    db.exec('ALTER TABLE statements ADD COLUMN observed_at TEXT');
  }
  if (!statementColumns.has('superseded')) {
    db.exec('ALTER TABLE statements ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1))');
  }
  if (!statementColumns.has('superseded_at')) {
    db.exec('ALTER TABLE statements ADD COLUMN superseded_at TEXT');
  }
  if (!statementColumns.has('superseded_by')) {
    db.exec('ALTER TABLE statements ADD COLUMN superseded_by TEXT');
  }
  db.exec('UPDATE statements SET observed_at = created_at WHERE observed_at IS NULL');
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_statements_default_observed_at
    AFTER INSERT ON statements WHEN NEW.observed_at IS NULL
    BEGIN UPDATE statements SET observed_at = NEW.created_at WHERE id = NEW.id; END`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_statements_temporal ON statements(tenant_id, subject_id, predicate, valid_from, valid_to, superseded)');

  const approvalColumns = new Set((db.prepare('PRAGMA table_info(approvals)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!approvalColumns.has('binding_hash')) {
    db.exec("ALTER TABLE approvals ADD COLUMN binding_hash TEXT NOT NULL DEFAULT ''");
  }
  if (!approvalColumns.has('renotify_count')) {
    db.exec('ALTER TABLE approvals ADD COLUMN renotify_count INTEGER NOT NULL DEFAULT 0 CHECK (renotify_count >= 0)');
  }
  if (!approvalColumns.has('last_notified_at')) {
    db.exec('ALTER TABLE approvals ADD COLUMN last_notified_at TEXT');
  }

  const toolCallColumns = new Set((db.prepare('PRAGMA table_info(tool_calls)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!toolCallColumns.has('run_id')) {
    db.exec('ALTER TABLE tool_calls ADD COLUMN run_id TEXT');
  }
  if (!toolCallColumns.has('risk_level')) {
    db.exec('ALTER TABLE tool_calls ADD COLUMN risk_level TEXT');
  }
  if (!toolCallColumns.has('profile')) {
    db.exec('ALTER TABLE tool_calls ADD COLUMN profile TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_tool_calls_tenant_run ON tool_calls(tenant_id, run_id, created_at DESC)');

  const sessionColumns = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!sessionColumns.has('cancelled_at')) {
    db.exec('ALTER TABLE sessions ADD COLUMN cancelled_at TEXT');
  }
  if (!sessionColumns.has('cancelled_by')) {
    db.exec('ALTER TABLE sessions ADD COLUMN cancelled_by TEXT');
  }

  const connectorColumns = new Set((db.prepare('PRAGMA table_info(connectors)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!connectorColumns.has('quarantined')) {
    db.exec('ALTER TABLE connectors ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quarantined IN (0, 1))');
  }
  if (!connectorColumns.has('quarantine_reason')) {
    db.exec('ALTER TABLE connectors ADD COLUMN quarantine_reason TEXT');
  }
  if (!connectorColumns.has('quarantined_at')) {
    db.exec('ALTER TABLE connectors ADD COLUMN quarantined_at TEXT');
  }
  if (!connectorColumns.has('credential_key_version')) {
    db.exec('ALTER TABLE connectors ADD COLUMN credential_key_version INTEGER');
  }

  const webhookColumns = new Set((db.prepare('PRAGMA table_info(webhooks)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!webhookColumns.has('secret_key_version')) {
    db.exec('ALTER TABLE webhooks ADD COLUMN secret_key_version INTEGER');
  }

  const revokedCredentialColumns = new Set((db.prepare('PRAGMA table_info(revoked_credentials)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!revokedCredentialColumns.has('credential_key_version')) {
    db.exec('ALTER TABLE revoked_credentials ADD COLUMN credential_key_version INTEGER');
  }

  const connectorPrincipalColumns = new Set((db.prepare('PRAGMA table_info(connector_principal_map)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!connectorPrincipalColumns.has('managed_by_connector')) {
    db.exec('ALTER TABLE connector_principal_map ADD COLUMN managed_by_connector INTEGER NOT NULL DEFAULT 0 CHECK (managed_by_connector IN (0, 1))');
  }

  const jobColumns = new Set((db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>).map((column) => column.name));
  if (!jobColumns.has('lane')) {
    db.exec("ALTER TABLE jobs ADD COLUMN lane TEXT NOT NULL DEFAULT 'interactive' CHECK (lane IN ('interactive', 'batch'))");
  }
  db.exec(`UPDATE jobs SET lane = 'batch' WHERE lane = 'interactive' AND (
    lower(replace(job_type, '-', '_')) LIKE 'llm%'
    OR lower(replace(job_type, '-', '_')) LIKE 'graph_rebuild%'
    OR lower(replace(job_type, '-', '_')) LIKE 'bulk_ingest%'
    OR (lower(job_type) = 'ingest' AND json_valid(checkpoint_json) = 1
      AND COALESCE(json_extract(checkpoint_json, '$.input.bulk'), 0) = 1)
  )`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS trg_jobs_force_batch_lane
    AFTER INSERT ON jobs
    WHEN NEW.lane = 'interactive' AND (
      lower(replace(NEW.job_type, '-', '_')) LIKE 'llm%'
      OR lower(replace(NEW.job_type, '-', '_')) LIKE 'graph_rebuild%'
      OR lower(replace(NEW.job_type, '-', '_')) LIKE 'bulk_ingest%'
      OR (lower(NEW.job_type) = 'ingest' AND json_valid(NEW.checkpoint_json) = 1
        AND COALESCE(json_extract(NEW.checkpoint_json, '$.input.bulk'), 0) = 1)
    )
    BEGIN UPDATE jobs SET lane = 'batch' WHERE id = NEW.id; END`);
  // This index must be created after the defensive ALTER so existing databases can still open.
  db.exec('CREATE INDEX IF NOT EXISTS idx_relations_verified ON relations(tenant_id,id) WHERE verification_json IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_lane_status_created ON jobs(lane, status, created_at, id)');
  // Durable invalidation shared by REST, MCP, other processes and old cursors.
  db.exec('CREATE TABLE IF NOT EXISTS graph_search_revisions(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0)');
  db.exec('CREATE TABLE IF NOT EXISTS search_read_revisions(tenant_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0)');
  const readTables = ['collections','materialized_pages','wiki_categories','resource_acl','connector_items','connectors','package_document_access',
    'verified_source_versions','verified_source_links','statements','local_users','agent_connections','ontology_extensions','ontology_pack_versions'];
  for (const table of ['relations','entities','entity_aliases','evidence','fragments','documents','document_versions','entity_identities','entity_mention_bindings',
    'source_provenance','ontology_versions','ontology_packs','knowledge_grounding_rules','ontology_relation_candidates',
    ...readTables]) {
    for (const operation of ['INSERT','UPDATE','DELETE']) {
      const record=operation==='DELETE'?'OLD':'NEW';
      const revisionTable = readTables.includes(table) ? 'search_read_revisions' : 'graph_search_revisions';
      const trigger=`trg_${readTables.includes(table) ? 'search_read' : 'graph_search'}_${table}_${operation.toLowerCase()}`;
      if (readTables.includes(table)) db.exec(`DROP TRIGGER IF EXISTS trg_graph_search_${table}_${operation.toLowerCase()}`);
      // Periodic candidate checks update checked_at without changing any search or proof input.
      const condition=table==='ontology_relation_candidates'&&operation==='UPDATE'
        ? 'WHEN '+['relation_id','tenant_id','document_id','version_id','extractor_version','ontology_revision','sentence',
          'baseline_revision','state','reasons_json','fingerprint','task_id','created_at','updated_at']
          .map(column=>`OLD.${column} IS NOT NEW.${column}`).join(' OR '):'';
      if(condition&&!String(db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(trigger)?.sql||'').includes(condition)) {
        db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      }
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${trigger} AFTER ${operation} ON ${table} ${condition}
        BEGIN INSERT INTO ${revisionTable}(tenant_id,revision) VALUES(${record}.tenant_id,1)
          ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;
          ${operation==='UPDATE'?`INSERT INTO ${revisionTable}(tenant_id,revision) SELECT OLD.tenant_id,1 WHERE OLD.tenant_id<>NEW.tenant_id
            ON CONFLICT(tenant_id) DO UPDATE SET revision=revision+1;`:''} END`);
    }
  }
  // Connector syncs run in this process and cannot survive a process restart.
  // Any row still marked running when the database is opened is therefore an
  // abandoned lease, regardless of how recently the previous process exited.
  db.exec(`UPDATE jobs SET status = 'failed', stage = 'dead_letter',
      error = COALESCE(error, 'abandoned connector sync lease recovered'), updated_at = datetime('now')
    WHERE job_type = 'connector_sync' AND status = 'running'`);
  db.exec(`WITH duplicate_connector_syncs AS (
      SELECT id, row_number() OVER (PARTITION BY tenant_id, resource_id ORDER BY updated_at DESC, id DESC) AS ordinal
      FROM jobs WHERE job_type = 'connector_sync' AND status = 'running'
    )
    UPDATE jobs SET status = 'failed', stage = 'dead_letter', error = 'duplicate connector sync lease recovered'
    WHERE id IN (SELECT id FROM duplicate_connector_syncs WHERE ordinal > 1)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_connector_sync_running
    ON jobs(tenant_id, resource_id) WHERE job_type = 'connector_sync' AND status = 'running'`);
}

export function getDb(): DatabaseSync {
  if (!database) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.mkdirSync(config.objectStorePath, { recursive: true });
    fs.mkdirSync(config.backupPath, { recursive: true });
    database = new DatabaseSync(config.databasePath, {readOnly: searchReadWorker});
    database.function('supply_chain_sha256', { deterministic: true, varargs: true }, (...parts) => sha256(JSON.stringify(parts)));
    if (searchReadWorker) database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA query_only=ON; PRAGMA cache_size=-16384; PRAGMA mmap_size=268435456');
    else {database.exec(schema); applyDefensiveMigrations(database);}
  }
  return database;
}

export function closeDb(): void {
  preparedReads.clear();
  database?.close();
  database = undefined;
}

/** Reuse compiled SELECTs, never their rows or authorization verdicts. */
export function prepareRead(sql:string):StatementSync {
  const db=getDb();
  if(!/^\s*SELECT\b/iu.test(sql))throw new Error('PREPARED_READ_REQUIRES_SELECT');
  const existing=preparedReads.get(sql);
  if(existing){preparedReads.delete(sql);preparedReads.set(sql,existing);return existing;}
  const statement=db.prepare(sql);preparedReads.set(sql,statement);
  if(preparedReads.size>256)preparedReads.delete(preparedReads.keys().next().value!);
  return statement;
}

export function resetDbForTests(databasePath: string): void {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    const target = `${databasePath}${suffix}`;
    if (fs.existsSync(target)) fs.rmSync(target);
  }
}

let transactionDepth = 0;
let savepointSequence = 0;

export function transaction<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb();
  const outermost = transactionDepth === 0;
  const savepoint = `paikp_nested_${savepointSequence += 1}`;
  db.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
  transactionDepth += 1;
  try {
    const result = fn(db);
    db.exec(outermost ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    if (outermost) db.exec('ROLLBACK');
    else {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    }
    throw error;
  } finally {
    transactionDepth -= 1;
  }
}

export function databaseSizeBytes(): number {
  return fs.existsSync(config.databasePath) ? fs.statSync(config.databasePath).size : 0;
}

export function relativeObjectPath(contentHash: string, extension: string): string {
  return path.join(contentHash.slice(0, 2), `${contentHash}${extension}`);
}
