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

The current release (2026-10-10 06:41:17 KST) is `paikp:knowledge-499e912-20261010-ontology`, source commit `499e912`. Stage and build before stopping the service, take a consistent data backup while stopped, then update the Compose image and recreate the service. Verify health, content/state hashes, the public assets, and authenticated MCP/REST contracts.

Rollback material is `/opt/paikp/app-before-knowledge-499e912-20261010-ontology`, `/opt/paikp/compose-before-knowledge-499e912-20261010-ontology.yaml`, and `/opt/paikp/data-before-knowledge-499e912-20261010-ontology.tar.gz` (SHA-256 `7475d0c78715dadcaeaa72cae419d16c1ecaa8728eb6826ad0a39395a5c1af24`). The previous image is `paikp:knowledge-3afec67-20261010-ontology`, also retained as `paikp:before-knowledge-499e912-20261010-ontology`. The release manifest is `/opt/paikp/release-knowledge-499e912-20261010-ontology.json`.

The release passed 816 tests and the frozen ontology quality/performance gates. Production verification preserved 303 documents, 303 versions and 302 pages, all content/state hashes and SQLite integrity. Isolated production copies verified migration, automatic fact application, dependency direction/evidence and previous-image restoration. Inspector and FastMCP verified HTTPS discovery, search, cursors across the periodic candidate check, tasks, workflows and token lifecycle; temporary grants were revoked. See the [implementation record](../docs/IMPLEMENTATION_RELEASE_2026_10_08.md) for evidence and supported boundaries.
