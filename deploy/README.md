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

## Runtime checks before a release

- Follow the [installation guide](../docs/INSTALL.md) for a new node. The repository Compose file publishes `4310:4310` and forces offline mode. Restrict the port to the proxy and select compatible model adapters before startup.
- Set `PAIKP_PUBLIC_ORIGIN` to the public HTTPS origin. Allow the browser origin in `PAIKP_MCP_ALLOWED_ORIGINS` and forward the original Origin and Authorization headers to `POST /mcp`. Keep tokens out of logs. The [MCP runbook](../docs/RUNBOOK.md#mcp-연결과-토큰-관리) covers expiry, rotation and revocation.
- `PAIKP_PROVIDER_ORIGINS` controls outbound model connections. Loopback refers to the application container. Pi uses its own model endpoint. Verify the two connections separately with the [integration guide](../docs/AGENT_INTEGRATION.md).
- Check public `/healthz`, then sign in as an administrator for `/api/v1/health`. Verify search permissions, model readiness, upload scanning and recovery on a separate copy.

## Production deployment recorded on 2026-11-04

The following details describe the recorded deployment. Confirm live settings and image IDs before applying these commands.

The production site is `https://graph.cratos112.com`. Its SSH target is `root@46.250.249.9`, using the user's existing SSH credentials. Docker Compose runs from `/opt/paikp/compose.yaml`; application source is `/opt/paikp/app`, and persistent data is `/opt/paikp/data`, mounted at `/var/lib/paikp`. The `paikp` service publishes `127.0.0.1:4310` and uses local account authentication.

The recorded release was `paikp:ontology-consistency-20261104-fe69482`, deployed at 2026-11-03T17:07:58.767776+00:00 (2026-11-04 KST), source commit `fe6948262201e8e62ecbe4917c68099f7eeda752`. Runtime uses Node.js 24.21.0. Search runs in four isolated workers; file uploads use the private ClamAV service and fail closed if scanning is unavailable. Model selection, connection checks, grounded-answer verification and upload feedback are included.

The service retains its local authentication, original 988 documents and versions, 987 Wiki pages, three accounts, environment file and selected model configuration. The Codex credential directory remains `/opt/paikp/codex-service`, mounted at `/home/node/.codex`; protect it separately from application data. The existing model registry uses GPT-6 Luna/high. The server default answer adapter remains builtin; administrators select the effective answer and embedding adapters through model settings.

The verified backup service runs daily at 02:00 UTC with up to five minutes of jitter. It retains scheduler-managed backups for 14 days and leaves manual/release backups intact. A backup was executed successfully after deployment. Windows recovery material is held in `C:\Users\solus\AppData\Local\PAIKP\recovery\release-20261016` with a restricted ACL; secrets are protected with CurrentUser DPAPI, which is not portable key escrow or automated off-site replication.

Rollback material is `/opt/paikp/app-before-ontology-consistency-20261104-fe69482`, `/opt/paikp/compose-before-ontology-consistency-20261104-fe69482.yaml`, and `/opt/paikp/data-before-ontology-consistency-20261104-fe69482.tar.gz`. The previous-image alias `paikp:before-ontology-consistency-20261104-fe69482` preserves the inspected image ID of `paikp:knowledge-pack-graph-20261018-r2`. Restore data and image together; preserve post-deployment data before restoring the cold archive. The release manifest is `/opt/paikp/release-ontology-consistency-20261104-fe69482.json`.

Recorded validation on 2026-11-04 · 987 active documents reprocessed across 33 collections, 32 packs searched over authenticated public HTTPS, 18,283 scoped entities diagnosed without errors, typed-property MCP checks, alias expansion, ACL guards, graph evidence, source preservation, and a verified post-deployment backup. The source passed 1,001 regression tests plus one separately added round-trip test, type checks, build and isolated ontology evaluation. See the [production review](../docs/ONTOLOGY_PRODUCTION_REVIEW_2026_11_04.md). Browser interaction, new external-model answer evaluation and a live rollback drill were not repeated.

Previous readiness validation (2026-10-16): 959 tests across 128 files, types/build, four 5,000-request synthetic million-fragment load runs (including the final runtime commit), 66 real-model answers with explicit assistant semantic review, 16 fact cases, restored-data role/MCP/upload flows, Linux OCR, malware rejection, original data/account preservation, HTTPS and exact asset hashes. See the [release record](../docs/reviews/release-readiness-2026-10-16.json). This is the existing single-node service, without HA, independent customer semantic acceptance or a four-week operating history claim.
