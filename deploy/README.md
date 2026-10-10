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

The current release (2026-10-10 22:18:48 KST) is `paikp:reference-cfeb271-20261010-124704`, source commit `cfeb271`. It adds seven sourced reference packs: statistics/scientific thinking, computer/AI foundations, knowledge organization, modern philosophy, Korean history, economics/industry, and climate/energy. All 180 documents and Wiki pages are registered, and all seven ontology profiles are active. Stage and build before stopping the service, take a consistent data backup while stopped, then update the Compose image and recreate the service.

Rollback material is `/opt/paikp/app-before-reference-cfeb271-20261010-124704`, `/opt/paikp/compose-before-reference-cfeb271-20261010-124704.yaml`, and `/opt/paikp/data-before-reference-cfeb271-20261010-124704.tar.gz` (SHA-256 `5037048b5c9e07ae8408d55eb675de2e8af0f51bbe774646c39a00a91a574289`). The previous image is `paikp:knowledge-a2da66a-20261010-context`, also retained as `paikp:before-reference-cfeb271-20261010-124704`. The release manifest is `/opt/paikp/release-reference-cfeb271-20261010-124704.json`.

Product/evaluation type checks and the build passed. The Linux suite passed 860 tests; its sole failure required Git metadata absent from the archive test container, and passed after fixing that environment. The combined result is 861 passed and four optional OCR tests skipped across 120 files. A verified production copy passed initial registration and repeat-sync checks. Production verification preserved all 303 existing document/version records, 302 pages and accounts, with matching hashes, SQLite integrity and no missing source objects. Public HTTPS checks passed for all seven categories, document packs, active ontologies, source evidence, searches and deployed assets; the temporary verification session was revoked. See the [deployment record](../docs/reviews/reference-packs-production-2026-10-10.json). Browser click-through and a live rollback drill were not performed.
