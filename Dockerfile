FROM node:24-bookworm-slim AS dependency-base
WORKDIR /app
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
# Native npm modules may compile here; these build tools never enter core.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/agent/package.json ./packages/agent/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/desktop/package.json ./apps/desktop/package.json

FROM dependency-base AS build
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web
COPY scripts/deployment-contract.mjs ./scripts/deployment-contract.mjs
RUN npm run build:libs && npm run build -w @mote/server && npm run build -w @mote/web

FROM dependency-base AS production-deps
RUN npm ci --omit=dev --workspace=@mote/server --workspace=@mote/shared --workspace=@mote/agent --no-audit --no-fund && npm cache clean --force
RUN mkdir -p apps/server/node_modules

# Use the same Debian release as Node. Stage only the PostgreSQL distribution
# and its runtime libraries. No system cluster, service, or data volume is copied.
FROM postgres:18-bookworm AS postgres-tools
# Debian's versioned templates link into the parent PostgreSQL share tree.
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-18-pgvector libnss-wrapper && \
    mkdir -p /bundle && cp -a --parents /usr/lib/postgresql/18 /usr/share/postgresql /bundle/ && \
    find /usr/lib/postgresql/18 -type f \( -name '*.so' -o -perm /111 \) -exec ldd {} \; 2>/dev/null | \
      awk '$2=="=>" && $3 ~ /^\// { print $3 }' | sort -u | while read -r so; do \
      install -D -m 0755 "$so" "/bundle/usr/lib/$(basename "$(dirname "$so")")/$(basename "$so")" ; done && \
    cp -L "$(dpkg-query -L libnss-wrapper | grep '/libnss_wrapper.so$')" /bundle/usr/lib/libnss_wrapper.so

FROM node:24-bookworm-slim AS core
COPY --from=postgres-tools /bundle/ /
COPY scripts/pg-container-entry.sh /usr/local/bin/mote-entry
ENTRYPOINT ["sh", "/usr/local/bin/mote-entry"]
RUN /usr/lib/postgresql/18/bin/postgres --version && /usr/lib/postgresql/18/bin/pg_dump --version && \
    /usr/lib/postgresql/18/bin/pg_restore --version && /usr/lib/postgresql/18/bin/psql --version && \
    test -f /usr/share/postgresql/18/extension/pg_trgm.control && \
    test -f /usr/share/postgresql/18/extension/vector.control
WORKDIR /app
ENV NODE_ENV=production MOTE_CONFIG_FILE=/config/mote.yaml ELECTRON_SKIP_BINARY_DOWNLOAD=1
COPY \
  scripts/central-runner.mjs \
  scripts/connector-runtime.mjs \
  scripts/deployment-contract.mjs \
  scripts/docker-media.mjs \
  scripts/docker-runtime-probe.mjs \
  scripts/media-import.mjs \
  scripts/media-worker-entry.mjs \
  scripts/media-worker-health.mjs \
  scripts/media-workers.mjs \
  scripts/mote.mjs \
  scripts/mote-options.mjs \
  scripts/vault-backup.mjs \
  scripts/plugin-memory-backup.mjs \
  scripts/profile-lib.mjs \
  scripts/storage-owner-entry.mjs \
  ./scripts/
COPY ops/backup.ts ./ops/
COPY \
  workers/funasr-models.json \
  workers/mote_asr_contract.py \
  workers/mote_audio.py \
  workers/mote_execution_facts.py \
  workers/mote_funasr.py \
  workers/mote_ocr.py \
  workers/mote_qwen_asr.py \
  workers/mote_vlm.py \
  workers/ocr-server.py \
  workers/qwen-asr-models.json \
  workers/requirements-audio.txt \
  workers/requirements-ocr.txt \
  workers/transcription-server.py \
  workers/vlm-server.py \
  ./workers/
COPY package.json package-lock.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY packages/agent/package.json ./packages/agent/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=production-deps /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/i18n ./packages/shared/i18n
COPY --from=build /app/packages/agent/dist ./packages/agent/dist
COPY --from=build /app/packages/agent/skills ./packages/agent/skills
COPY apps/server/src/connectors/cli-runtime.mjs ./apps/server/src/connectors/cli-runtime.mjs
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/web/dist ./apps/web/dist
RUN test -x /bin/bash && node --input-type=module -e "import {accessSync} from 'node:fs'; import {createRequire} from 'node:module'; import {bundledSkills} from './packages/agent/dist/skills.js'; const require=createRequire(import.meta.url); accessSync('./apps/server/dist/import-parser.mjs'); if(!['personal-insight','memory-extraction','memory-consolidation','working-memory','document-import','calendar-extraction','coding-memory'].every(id=>bundledSkills.some(s=>s.id===id && s.content.length>0)) || typeof require('node-pty').spawn!=='function') throw Error('Import runtime is incomplete');"
COPY deploy/empty.env ./deploy/empty.env
COPY packages/shared/src/config-file.ts ./packages/shared/src/config-file.ts
COPY apps/server/src/log-retention-config.mjs ./apps/server/src/log-retention-config.mjs
COPY apps/server/src/legacy-encryption-check.mjs ./apps/server/src/legacy-encryption-check.mjs
RUN mkdir -p /data /models && chown node:node /data /models
COPY official-plugins/feishu-session/mote-plugin.json official-plugins/feishu-session/plugin.mjs ./official-plugins/feishu-session/
COPY official-plugins/markdown-export/mote-plugin.json official-plugins/markdown-export/plugin.mjs ./official-plugins/markdown-export/
COPY official-plugins/notion/mote-plugin.json official-plugins/notion/plugin.mjs ./official-plugins/notion/
COPY official-plugins/qoder-cli/mote-plugin.json official-plugins/qoder-cli/plugin.mjs ./official-plugins/qoder-cli/
COPY official-plugins/slack/mote-plugin.json official-plugins/slack/plugin.mjs ./official-plugins/slack/
USER node
# Startup and the offline backup/restore clusters all require a working initdb.
# Exercise the assembled tree with the runtime UID, including linked templates.
RUN cluster="$(mktemp -d)" && \
    /usr/lib/postgresql/18/bin/initdb -D "$cluster" -E UTF8 --locale=C.UTF-8 --auth-local=trust --auth-host=reject && \
    rm -rf "$cluster"
VOLUME ["/data"]
EXPOSE 47832
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD node apps/server/dist/healthcheck.js
CMD ["env", "HOME=/data", "node", "apps/server/dist/index.js"]

FROM core AS full
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg libgomp1 && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/mote-media/ocr && /opt/mote-media/ocr/bin/pip install --no-cache-dir -r workers/requirements-ocr.txt
RUN python3 -m venv /opt/mote-media/dialogue && /opt/mote-media/dialogue/bin/pip install --no-cache-dir -r workers/requirements-audio.txt
RUN node scripts/connector-runtime.mjs && chmod a+rx .mote && chmod -R a+rX .mote/connectors
USER node

FROM core AS runtime
