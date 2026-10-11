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

The current release (2026-10-11 12:44:12 KST) is `paikp:scholarly-e4f8d29-20261011-032631`, source commit `e4f8d29`. It adds scholarly thinking: 40 documents/Wiki pages, 30 scholars in ten fields, eight Feynman pages, two editorial guides, ten foundation links and one active ontology profile. Reference totals are 21 packs and 475 pages. Semantic verification continues using Codex CLI GPT-6 Luna with high reasoning through the authorized PC authentication; OpenAI Responses API fallback remains unconfigured. Answers use the builtin adapter. Runtime TLS certificates are installed for the native CLI.

The service mounts `/opt/paikp/codex-service` at `/home/node/.codex`; `CODEX_HOME` points there. The directory is mode 0700 and auth file 0600, owned by UID/GID 1000, outside the source and image. Keep this credential material protected separately from application-data backups. Runtime uses `PAIKP_OFFLINE=false`, `PAIKP_CODEX_ENABLED=true`, and `PAIKP_MODEL_ADAPTER=builtin`.

Rollback material is `/opt/paikp/app-before-scholarly-e4f8d29-20261011-032631`, `/opt/paikp/compose-before-scholarly-e4f8d29-20261011-032631.yaml`, and `/opt/paikp/data-before-scholarly-e4f8d29-20261011-032631.tar.gz` (SHA-256 `f3f247b3d52940c95d6ac87a19d6b7ce43774cf4dd81418f87266fa3b74128be`). The previous image is `paikp:expansion-087ca8c-20261011-024852`, retained as `paikp:before-scholarly-e4f8d29-20261011-032631`. The manifest is `/opt/paikp/release-scholarly-e4f8d29-20261011-032631.json`.

All 883 tests across 121 files passed without skips, including required real OCR. Types and builds passed. A verified production copy passed registration and repeat sync. Production retained 738 existing document records, 738 versions, 737 Wiki pages, accounts, runtime settings and credential mounts. SQLite integrity and source objects passed. Authenticated HTTPS checks passed for all 21 reference categories/packs/ontologies, evidence, search, 40 scholar pages, ten foundation links, 40 existing reading links and deployed assets; the temporary session was revoked. See the [deployment record](../docs/reviews/scholarly-thinking-production-2026-10-11.json). Browser click-through, new external AI calls and a live production rollback were not performed.
