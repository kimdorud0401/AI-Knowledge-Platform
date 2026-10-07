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

The 2026-10-07 release is `paikp:ancient-philosophy-20261007-130628`. Stage and build a new image before stopping the service, take a consistent data backup while it is stopped, then update the Compose image and recreate the `paikp` service. Startup registers the bundled literature/history/ancient-philosophy packs and reconciles existing document knowledge automatically. Verify `/healthz`, the public frontend asset, collection pack counts, ontology definitions, and evidence search after each deployment.

For this release, rollback material is `/opt/paikp/app-before-ancient-philosophy-20261007-130628`, `/opt/paikp/compose-before-ancient-philosophy-20261007-130628.yaml`, and `/opt/paikp/data-before-ancient-philosophy-20261007-130628.tar.gz`. The previous image (`paikp:auto-knowledge-20261006-095441`) is also retained as `paikp:before-ancient-philosophy-20261007-130628`. The server's release manifest, including production verification, is `/opt/paikp/release-ancient-philosophy-20261007-130628.json`.

This release adds 50 published ancient-philosophy Wiki pages, 47 scholarly sources, an automatic collection knowledge pack, and 20 philosophy ontology definitions. Production checks confirmed 1,265 graph nodes, 1,416 relations, scoped Wiki/evidence search, all 223 pre-existing documents, SQLite integrity, and the frontend asset `/assets/index-DPvRAYq_.js`. The full suite passed 275 tests. An isolated temporary database inside the deployed container verified profile creation/upgrades, duplicate ingestion, metadata relations, and deletion synchronization without modifying production documents.
