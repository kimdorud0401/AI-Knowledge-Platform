FROM node:24.21.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts vitest.config.ts ./
COPY src ./src
COPY spec ./spec
COPY addons/ocr/package.json addons/ocr/package-lock.json ./addons/ocr/
COPY addons/ocr/recognize.mjs addons/ocr/languages.json addons/ocr/LANGUAGE-LICENSE ./addons/ocr/
COPY scripts/setup-ocr.mjs ./scripts/
RUN npm ci --prefix addons/ocr --ignore-scripts --omit=dev && node scripts/setup-ocr.mjs
RUN npm run build && npm prune --omit=dev

FROM node:24.21.0-bookworm-slim AS runtime
ENV NODE_ENV=production PAIKP_PORT=4310 PAIKP_DATA_DIR=/var/lib/paikp PAIKP_OFFLINE=true PAIKP_AUTH_MODE=oidc PAIKP_OCR_ADAPTER=tesseract
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates poppler-utils python3-venv && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY addons/graphify ./addons/graphify
RUN python3 -m venv /opt/graphify && /opt/graphify/bin/pip install --no-cache-dir -r addons/graphify/requirements.txt
ENV PAIKP_GRAPHIFY_PYTHON=/opt/graphify/bin/python
COPY addons/owl/requirements.txt ./addons/owl/
RUN python3 -m venv /opt/owl && /opt/owl/bin/pip install --no-cache-dir -r addons/owl/requirements.txt
ENV PAIKP_OWL_PYTHON=/opt/owl/bin/python
COPY addons/owl/ontology.py ./addons/owl/
COPY scripts/owl.mjs ./scripts/
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
COPY --from=build /app/spec ./spec
COPY --from=build /app/addons/ocr ./addons/ocr
COPY packs ./packs
EXPOSE 4310
VOLUME ["/var/lib/paikp"]
# COPY preserves checkout permissions, including files created with umask 0077.
RUN chmod -R a+rX scripts package.json package-lock.json spec packs addons \
    && mkdir -p /var/lib/paikp && chown node:node /var/lib/paikp
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:4310/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
USER node
CMD ["node", "dist-server/server/index.js"]
