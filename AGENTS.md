# AGENTS.md - Hawiyat Templates

## Repository Structure

- `app/` - React 19 + TypeScript + Vite frontend (pnpm, not npm/yarn)
- `blueprints/` - 326 Docker template folders
- `meta.json` - **Array of template objects**, NOT `{templates: [...]}`
- `process-meta.js` - CLI tool for deduplication/validation (`node process-meta.js --help`)
- `.github/workflows/validate.yml` - CI validation script

## Key Commands

```bash
cd app
pnpm install
pnpm run dev      # http://localhost:5173/
pnpm run build    # TypeScript + Vite build, copies blueprints/ + meta.json to dist/
pnpm run lint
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

## Adding a Template

1. Create `blueprints/<id>/` with `docker-compose.yml`, `template.toml`, logo
2. Add entry to `meta.json` (array, not wrapped in object)
3. Run `node process-meta.js` to deduplicate/sort
4. CI validates: folder/ID matching, logo existence, required fields

## CI Validation (run locally before commit)

```bash
# Validate blueprint structure
for dir in blueprints/*; do [ -d "$dir" ] && [ ! -f "$dir/docker-compose.yml" ] && echo "Missing: $dir/docker-compose.yml"; done
for dir in blueprints/*; do [ -d "$dir" ] && [ ! -f "$dir/template.toml" ] && echo "Missing: $dir/template.toml"; done

# Validate meta.json with jq
jq empty meta.json

# Validate each entry has required fields
for i in $(seq 0 $(($(jq 'length' meta.json) - 1))); do
  for f in id name version description logo links tags; do
    [ "$(jq ".[$i] | has(\"$f\")" meta.json)" != "true" ] && echo "Missing $f at index $i"
  done
done

# Cross-reference folders with meta.json IDs
```

## Vite Build Behavior

`vite.config.ts` copies `blueprints/` and `meta.json` into `dist/` at build time. Do not edit files in `dist/` directly.

## Code Conventions

- Path alias: `@/*` → `app/src/*`
- Components: PascalCase files, functional components with TypeScript
- State: Zustand with persist middleware
- Styling: Tailwind utilities, `dark:` prefix for dark mode
- Use `next-themes` ThemeProvider for dark mode support

## Variable Helpers (in template.toml)

`${domain}`, `${password:N}`, `${base64:N}`, `${username}`, `${hash:N}`, `${uuid}`, `${randomPort}`, `${timestamp}`, `${jwt:N}`, `${email}`, `${random_string:N}`