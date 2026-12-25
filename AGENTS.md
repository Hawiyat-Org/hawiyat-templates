# AGENTS.md - Hawiyat Templates

## Repository Structure

- `app/` - React 19 + TypeScript + Vite frontend (pnpm, not npm/yarn)
- `blueprints/` - 328 Docker template folders
- `meta.json` - **Array of template objects**, NOT `{templates: [...]}`
- `process-meta.js` - CLI tool for deduplication/validation (`node process-meta.js --help`)
- `.github/workflows/deploy.yml` - CI validation, GHCR image build/push, and Hetzner deploy on `main`
- `.github/workflows/update-templates.yml` - manual catalog update workflow (`workflow_dispatch`, authenticates with repository secrets `TEMPLATES_APP_ID` + `TEMPLATES_APP_PRIVATE_KEY` as a GitHub App installation token or `TEMPLATES_BOT_TOKEN` PAT fallback; App permissions: Actions/Contents/Pull requests read-write, Metadata read-only; helper `app/scripts/github-app-token.mjs` masks the token; optional `DOCKERHUB_*` and `REGISTRY_HOST`+`REGISTRY_*` secrets; generic registry creds require explicit `REGISTRY_HOST` allowlist and are never sent to GHCR/Docker Hub; checkout uses default read-only token with credentials not persisted; opens draft PR only; fails on scanner errors; asserts report `Errors (0)` before PR)
- `app/scripts/update-templates.mjs` - Node 24 scanner for `appImage` updates (same major/version family + variant preservation, date/build suffix aware), version history, cached registry lookups, GitHub archived status and `set-status`; CLI exits non-zero on errors unless `--allow-errors`
- `app/scripts/meta-schema.mjs` - shared validation for optional meta fields (`appImage`, `versions`, status fields; manual status requires `statusOverride` when `githubArchived` is absent)
- **Sequencing:** this branch is based on `main` (328 templates). PR #9 (`feat/dokploy-template-sync`, 857 templates, still draft) must land first; then run `backfill-app-image` before `update-all`.
- `app/server.mjs` - dependency-free Node static server (`PORT`, default 8080; `/healthz`)
- `Dockerfile` / `deploy/docker-compose.yml` - static runtime image + Traefik stack for `templates.hawiyat.cloud`

## Key Commands

```bash
cd app
pnpm install
pnpm run dev      # http://localhost:5173/
pnpm run validate # validate meta.json, YAML compose, TOML templates
pnpm run build    # TypeScript + Vite build, copies blueprints/ + meta.json to dist/
pnpm run test     # static server + updater/validator unit tests
pnpm run serve    # run app/server.mjs against app/dist
node scripts/update-templates.mjs --help # manual scanner (usually via GitHub workflow)
```

## Template Requirements

Each `blueprints/<id>/` folder **must** contain:
1. `docker-compose.yml` - Docker service definition
2. `template.toml` - Hawiyat configuration (domains, env, mounts)
3. Logo file (name must match `meta.json` logo field)

**meta.json entry structure:**
```json
{
  "id": "template-name",      // Must match folder name
  "name": "Template Name",
  "version": "1.0.0",
  "description": "...",
  "logo": "logo.png",          // File must exist in folder
  "links": {
    "github": "https://github.com/...",
    "website": "https://...",
    "docs": "https://..."
  },
  "tags": ["category"]
}
```

Optional maintenance fields (legacy entries remain valid):
- `appImage`: `{ "service", "repository", "tag", "digest" }` matching `services.<service>.image` as `repository:tag@sha256:...`
- `versions`: newest-first `[{ "tag", "digest" }]`, max 20, unique tags, current `appImage` first
- `status`, `statusOverride`, `githubArchived`, `statusCheckedAt`: effective status and GitHub archive check metadata (`statusOverride` wins when not `auto`)

## Adding a Template

1. Create `blueprints/<id>/` with `docker-compose.yml`, `template.toml`, logo
2. Add entry to `meta.json` (array, not wrapped in object)
3. Run `node process-meta.js` to deduplicate/sort
4. CI validates: folder/ID matching, logo existence, required fields

## CI Validation (run locally before commit)

```bash
cd app
pnpm run validate
pnpm run build
pnpm test
```

## Vite Build Behavior

`vite.config.ts` copies `blueprints/` and `meta.json` into `dist/` at build time. Do not edit files in `dist/` directly.

## Code Conventions
- Path alias: `@/*` → `app/src/*`
- Components: PascalCase files, functional components with TypeScript
- State: Zustand with persist middleware
- Styling: Tailwind utilities, `dark:` prefix for dark mode
- Use the local `theme-provider.tsx` ThemeProvider for dark mode support

## Variable Helpers (in template.toml)

`${domain}`, `${password:N}`, `${base64:N}`, `${username}`, `${hash:N}`, `${uuid}`, `${randomPort}`, `${timestamp}`, `${jwt:N}`, `${email}`, `${random_string:N}`
