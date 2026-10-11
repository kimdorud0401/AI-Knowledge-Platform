# Deployment security boundary

For the actual Windows-to-production packaging, deployment, verification, and rollback commands, see the [Korean production deployment runbook](PRODUCTION_RUNBOOK.ko.md).

The application listens on HTTP. Production TLS termination is the responsibility of a reverse proxy or load balancer. Keep port `4310` on a private network, publish only the proxy's HTTPS listener, and have the proxy pass the original protocol in `X-Forwarded-Proto`.

After the proxy is configured, set `PAIKP_HTTPS_REDIRECT=true`. Requests whose forwarded protocol is not `https` are then redirected to HTTPS. Leave it `false` for direct local HTTP development and health checks that do not pass through the proxy. Enabling it before forwarding `X-Forwarded-Proto` correctly can cause a redirect loop.

For example, an nginx TLS virtual host should include the following proxy headers:

```nginx
server {
    listen 443 ssl;
    server_name knowledge.example.com;

    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/private-key.pem;

    location / {
        proxy_pass http://paikp:4310;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
```

The proxy should also redirect its public port 80 listener to the corresponding HTTPS URL. Network policy should prevent clients from bypassing the proxy and reaching the application port directly.

## Encryption keys and restore

`PAIKP_MASTER_KEY` and `PAIKP_KEY_REGISTRY` are secret material, not application configuration to commit or bake into an image. Inject them from a secrets manager at runtime. The registry is versioned by tenant key reference; for example, a non-production shape is:

```text
PAIKP_KEY_REGISTRY={"tenant-key-ref":{"1":"<version-1-secret>","2":"<version-2-secret>"}}
```

Application and SQLite backups do not replace a backup of this external key material. Back up the master key and versioned registry independently under equivalent or stronger controls. A restore must provide the same master material and every historical registry version referenced by ciphertext `key_version` metadata before the application starts. Losing or prematurely removing an old version makes the associated ciphertext unrecoverable, even if the database backup is intact.

Retain old versions until all dependent ciphertext has been rotated or deleted and the relevant backup and retention windows have expired. Test database, object storage, master-key, and key-registry restoration together.

## Current production deployment

The production site is `https://graph.cratos112.com`. Its SSH target is `root@46.250.249.9`, using the user's existing SSH credentials. Docker Compose runs from `/opt/paikp/compose.yaml`; application source is `/opt/paikp/app`, and persistent data is `/opt/paikp/data`, mounted at `/var/lib/paikp`. The `paikp` service publishes `127.0.0.1:4310` and uses local account authentication.

The current release (2026-10-11 12:04:58 KST) is `paikp:expansion-087ca8c-20261011-024852`, source commit `087ca8c`. It adds data organization (20), mathematics (25), editorial reading guides (10), media literacy (15) and disaster safety (15): 85 documents/Wiki pages and five active ontology profiles, bringing reference totals to 20 packs and 435 pages. Ten guides connect 40 cross-pack Wiki links and explicit document reference relations. Semantic verification continues using Codex CLI GPT-6 Luna with high reasoning through the authorized PC authentication; OpenAI Responses API fallback remains unconfigured. Answers use the builtin adapter. Runtime TLS certificates are installed for the native CLI.

The service mounts `/opt/paikp/codex-service` at `/home/node/.codex`; `CODEX_HOME` points there. The directory is mode 0700 and auth file 0600, owned by UID/GID 1000, outside the source and image. Keep this credential material protected separately from application-data backups. Runtime uses `PAIKP_OFFLINE=false`, `PAIKP_CODEX_ENABLED=true`, and `PAIKP_MODEL_ADAPTER=builtin`.

Rollback material is `/opt/paikp/app-before-expansion-087ca8c-20261011-024852`, `/opt/paikp/compose-before-expansion-087ca8c-20261011-024852.yaml`, and `/opt/paikp/data-before-expansion-087ca8c-20261011-024852.tar.gz` (SHA-256 `46d6e2403cca7900dc80b7935d25dce8d68f2c27aa55bd92feae3e0b9dd6b8bf`). The previous image is `paikp:practical-5ee51e6-20261011-014847`, retained as `paikp:before-expansion-087ca8c-20261011-024852`. The manifest is `/opt/paikp/release-expansion-087ca8c-20261011-024852.json`.

All 882 tests across 121 files passed with no skips, including required real OCR. Product/evaluation type checks and builds passed. A verified production copy passed initial registration and repeat sync. Production retained 653 existing document/version records, 652 Wiki pages, accounts, runtime settings and credential mounts. SQLite integrity and source objects passed. Authenticated HTTPS checks passed for all 20 reference categories/packs/ontologies, evidence, search, reading links and deployed assets; the temporary session was revoked. See the [deployment record](../docs/reviews/expansion-packs-production-2026-10-11.json). Browser click-through, new external AI calls and a live production rollback were not performed.
