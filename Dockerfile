FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
ARG GITHUB_SHA=dev
WORKDIR /src
RUN corepack enable && corepack prepare pnpm@10.34.9 --activate
COPY app/package.json app/pnpm-lock.yaml ./app/
RUN cd app && pnpm install --frozen-lockfile
COPY app ./app
COPY blueprints ./blueprints
COPY meta.json ./meta.json
RUN mkdir -p app/public \
  && printf '{"sha":"%s"}\n' "$GITHUB_SHA" > app/public/version.json \
  && cd app && pnpm run build && pnpm run check:dist

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime
WORKDIR /app
LABEL org.opencontainers.image.source="https://github.com/Hawiyat-Org/hawiyat-templates"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
COPY --from=build --chown=node:node /src/app/dist ./dist
COPY --chown=node:node app/server.mjs ./server.mjs
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
