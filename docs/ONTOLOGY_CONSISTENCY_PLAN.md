# Ontology consistency improvement plan

Scope: preserve the lightweight ontology, evidence verification, identity boundaries and ACLs. No production writes or deployment. Existing uncommitted documentation is excluded.

1. Establish this plan and discuss ambiguous semantics with Claude Opus 5.5, medium.
2. Unify universal Entity applicability across extraction, properties, constraints and storage. Add regression tests; commit after targeted checks.
3. Separate search vocabulary from descriptive prose. Test positive aliases and negative expansion; commit after targeted checks.
4. Reproduce definition override issues; fix confirmed inconsistencies without inventing hierarchy semantics. Record decisions and commit tested changes.
5. Validate compatibility on isolated fixtures, run full checks and ontology evaluation, document results and safe rollout guidance; commit documentation.

Acceptance: universal relations generate candidates without bypassing verification; common required properties cannot be bypassed by concrete types; prose cannot introduce unrelated predicates; approved effective definitions govern validation. Existing identity, access, provenance and temporal behavior must remain intact.

Compatibility: stricter validation may expose invalid historical entities. Diagnose on a backup before rollout; never fabricate missing values or delete historical facts. Re-extraction must retain candidate review gates. Hierarchy cycles, subclass inference and OWL adoption require explicit domain requirements and are not automatically added.

Status: implementation and isolated validation complete. Production deployment and data migration are not performed. See [final review](ONTOLOGY_CONSISTENCY_REVIEW_2026_11_04.md).

Step 2 complete: shared Entity applicability covers relation validation/extraction, properties/storage and Entity-targeted class constraints. Concrete endpoint predicates suppress universal fallbacks only at identical spans (Claude discussion). Explicit extraction domain/range and verification gates remain required. Targeted 46 tests passed, then expanded extraction suite 5 passed; TypeScript build passed.

Step 3 complete: descriptions/comments no longer act as search vocabulary. Positive aliases and the reference-versus-dependency negative case pass; 24 search/evaluation regression tests passed.

Step 4 complete: relation overlays/removals use case-insensitive keys; effective OWNED_BY definitions replace duplicated hardcoded endpoint rules. Regression confirms lowercase override and changed ownership domain, with core defaults still enforced. No-self constraints remain invariant for DEPENDS_ON/PART_OF. General hierarchy cycles and new inheritance are deferred, not silently imposed. 16 targeted tests and TypeScript build passed.

Step 5 safety hardening: Claude in Herdr identified truncation-driven retirement. Reconciliation now detects a 501st candidate and fails with ONTOLOGY_RELATION_LIMIT before modifying relations/candidates; split oversized documents instead of dropping facts. Extractor 3.2.0 triggers existing-candidate migration. Documents with no prior automatic relations still require explicit reprocessing. Lowercase overlays retain core aliases and graph self-rule display. 45 targeted tests passed; additional alias/self-rule suites 16 passed; TypeScript passed. Bundled 28 packs contain no required Entity-domain properties or noncanonical relation names. Production data remains untouched.

Final validation: 135 test files, 1001 passed / 2 skipped, plus a separate approved add/remove roundtrip regression (1 passed). Product/evaluation TypeScript and production build passed. Solo full ontology evaluation exited 0 with release_ready=true and unchanged source. Claude Opus 5.5 medium in Herdr reported zero code blockers. Rollout notes document failure boundaries, transitional visibility and backup-only preflight. Existing user changes remain excluded from commits.
