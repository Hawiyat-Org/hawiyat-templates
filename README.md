# Hawiyat Open Source Templates
This is the official repository for the Hawiyat Open Source Templates.

**Live catalog:** [templates.hawiyat.cloud](https://templates.hawiyat.cloud)

### Automated template updates

Maintainers can run the manual **Update template catalog** workflow
(`Actions → Update template catalog → Run workflow`). It scans the registry for
stable app image versions, pins the primary `appImage` service by digest,
updates `meta.json`, checks GitHub for archived repositories, and (in
`set-status` mode) applies a manual status override.

Workflow inputs:
- `mode`: `update-all` (update templates with `appImage` and refresh GitHub
  status), `backfill-app-image` (add `appImage` to unambiguous legacy
  templates and report ambiguous ones), or `set-status` (set `statusOverride`
  for one template).
- `templateId`: required for `set-status`; optional filter for the update modes.
- `statusOverride`: `auto`, `active`, `deprecated`, or `archived` (used by
  `set-status`).

#### GitHub authentication

The workflow authenticates with a GitHub App when these repository secrets are
set (preferred):

- `TEMPLATES_APP_ID` — the GitHub App id.
- `TEMPLATES_APP_PRIVATE_KEY` — the App private key, raw PEM or base64-encoded
  PEM. Store it base64-encoded on one line:
  `base64 -w0 your-app.private-key.pem` and paste the result under
  `Settings → Secrets and variables → Actions → New repository secret`.

Install the App on `Hawiyat-Org/hawiyat-templates` with these repository
permissions:

- Actions: Read and write
- Contents: Read and write
- Pull requests: Read and write
- Metadata: Read-only

The auth step (`node app/scripts/github-app-token.mjs`) creates an RS256 App
JWT with Node's built-in crypto, resolves the App installation for the
repository, exchanges it for a short-lived installation token, masks the token
in the workflow log, and exposes it as the step output consumed by the scanner
(`GITHUB_TOKEN`/`GH_TOKEN`) and the final push/draft-PR step.

The workflow creates a unique `chore/template-update-*` branch, commits
changes in batches, validates (`validate`, `build`, `check:dist`, `test`),
pushes the branch, and opens a **draft PR** to `main`. It never pushes to
`main`, force-pushes, merges, or auto-merges; failed runs clean up pushed
branches/draft PRs. PR CI runs again before merge.

`TEMPLATES_BOT_TOKEN` remains supported as a fallback when the App secrets are
absent: create a fine-grained personal access token scoped to this repository
with **Contents: Read and write**, **Pull requests: Read and write**, and
**Metadata: Read-only** (for GitHub status checks), then add it under
`Settings → Secrets and variables → Actions → New repository secret`. If the
secret is missing, the workflow fails before making changes with a setup
message.

The resolved App installation token (or `TEMPLATES_BOT_TOKEN` fallback) is only
supplied to the guard/scan steps and to push authentication inside the final
push step via a temporary mode-700 askpass helper removed on exit; it is never
written to logs or persisted in git config.

Checkout uses `persist-credentials: false` with the default read-only
`github.token`; the token is not available to install/build/test steps.

Optional registry credential secrets can be added to raise rate limits:
`DOCKERHUB_USERNAME` + `DOCKERHUB_TOKEN` (Basic auth sent only over HTTPS to
the `auth.docker.io` Docker Hub token endpoint, with a Basic-challenge fallback
only against `registry-1.docker.io`), and/or, for another registry,
`REGISTRY_HOST` (required explicit allowlist; comma-separated exact registry
hostnames) plus `REGISTRY_USERNAME` + `REGISTRY_TOKEN`. Generic credentials are
attached only when the upstream registry equals an allowlisted host, only over
HTTPS, and only to token/Basic endpoints on that same host; they are never sent
to GHCR, Docker Hub, or any other host. All token realms must use HTTPS.
Locally, set the same environment variables for the scanner. Registry tag/digest responses are cached
per repository for the run; rate-limit exhaustion (HTTP 429) or any other
scanner error makes the CLI/workflow fail instead of opening a partial PR
(`--allow-errors` is the explicit local opt-out; the workflow never uses it).
Workflow also asserts the generated report shows `Errors (0)` before creating a
PR.

Status checks: a scan only writes `githubArchived`, `status`,
`statusCheckedAt`, or bumps the timestamp when the status/archive state
actually changes, so a no-op second scan produces no commit and
`has_changes=false`. Manual non-GitHub status requires an explicit
`statusOverride` (validated); if a scanner run encounters a manual `status`
without one, it preserves it by recording `statusOverride` equal to that
status. Broad GitHub status-check failures (e.g. an exhausting rate limit or
half or more of attempts failing) become a global error and fail the run.

#### Integration sequencing (PR #9)

This branch is based on `main` (currently **328** templates). PR #9
(`feat/dokploy-template-sync`, draft) reconciles and pins the catalog to **857**
templates but is not merged into `main` yet. The manual workflow always checks
out `main`. Do not expect `backfill-app-image`/`update-all` on current `main`
to cover the 857-template catalog; after PR #9 lands (or this branch is rebased
and the workflow branch workflow merged), run `backfill-app-image` first, review
its ambiguity report, then run `update-all`.

#### Optional metadata fields

Legacy `meta.json` entries remain valid. Maintained entries can add:

- `appImage`: `{ "service", "repository", "tag", "digest" }` — the primary
  compose service updated by the scanner. The service's `services.<service>.image`
  must match `repository:tag@digest`, and `digest` is a `sha256:` 64-character
  lowercase hex digest.
- `versions`: `[{ "tag", "digest" }]` — newest-first history, max 20 entries,
  unique tags, with the current `appImage` entry first.
- `status`: effective status `active`, `deprecated`, or `archived`. A manual
  `status` without GitHub state requires an explicit `statusOverride`.
- `statusOverride`: `auto`, `active`, `deprecated`, or `archived`; a manual
  non-`auto` value takes precedence over GitHub archival state.
- `githubArchived`: boolean result of the GitHub repository check.
- `statusCheckedAt`: ISO-8601 UTC timestamp of the last status/archive change
  check (not bumped on no-op scans).

Version policy: the scanner never jumps major/version family. A tag with one
component (e.g. `16`) stays on the same major (`16.x`); a short
major.minor tag (e.g. `1.2`) stays on `1.2.x`; a full version (e.g. `1.2.3`)
may update minor/patch within the same major. Variants such as `-alpine` are
preserved; date/build suffixes like `2026.1.24-1` are parsed as build revisions
(not variants) and compared with the same major year. Prerelease, `latest`,
dynamic, ambiguous tied tags, and shared YAML anchors are rejected/reported
instead of guessed. Tied stable tags that resolve to the same digest are accepted
and the current tag's leading-`v` and component-count style is preserved; tied
tags with differing digests remain `ambiguous-tags` errors.

Local scanner usage (Node 24+):

```bash
node app/scripts/update-templates.mjs --mode update-all --dry-run
node app/scripts/update-templates.mjs --mode backfill-app-image --dry-run
node app/scripts/update-templates.mjs --mode set-status --template-id <id> --status-override deprecated
node app/scripts/update-templates.mjs --allow-errors --mode update-all --dry-run
node app/scripts/update-templates.mjs --help
```

### How to add a new template
1. Fork the repository
2. Create a new branch
3. Add the template to the `blueprints` folder (`docker-compose.yml`, `template.toml`)
4. Add the template metadata (name, description, version, logo, links, tags) to the `meta.json` file
5. Add the logo to the template folder
6. Commit and push your changes
7. Create a pull request (PR); CI validates the catalog and builds the static site.
8. Merging to `main` builds the container image to GHCR and deploys `templates.hawiyat.cloud`.

#### Local development

```bash
cd app
pnpm install
pnpm run validate
pnpm run dev      # http://localhost:5173/
pnpm run build
pnpm run check:dist
pnpm run test
pnpm run serve    # http://localhost:8080/
```

### Example

Let's suppose you want to add the [Grafana](https://grafana.com/) template to the repository.

1. Create a new folder inside the `blueprints` folder named `grafana`
2. Add the `docker-compose.yml` file to the folder

```yaml
version: "3.8"
services:
  grafana:
    image: grafana/grafana-enterprise:9.5.20
    restart: unless-stopped
    volumes:
      - grafana-storage:/var/lib/grafana
volumes:
  grafana-storage: {}
```
3. Add the `template.toml` file to the folder, this is where we specify the domains, mounts and env variables, to understand more the structure of `template.toml` you can read here [Template.toml structure](#template.toml-structure)

```toml
[variables]
main_domain = "${domain}"

[config]
[[config.domains]]
serviceName = "grafana"
port = 3000
host = "${main_domain}"


[config.env]

[[config.mounts]]
```
4. Add meta information to the `meta.json` file in the root folder

```json
{
  "id": "grafana",
  "name": "Grafana",
  "version": "9.5.20",
  "description": "Grafana is an open source platform for data visualization and monitoring.",
  "logo": "grafana.svg",
  "links": {
    "github": "https://github.com/grafana/grafana",
    "website": "https://grafana.com/",
    "docs": "https://grafana.com/docs/"
  },
  "tags": [
    "monitoring"
  ]
},
```
5. Add the logo to the folder
6. Commit and push your changes
7. Create a pull request

### Template.toml structure

Hawiyat use a defined structure for the `template.toml` file, we have 4 sections available:

1. `variables`: This is where we define the variables that will be used in the `domains`, `env` and `mounts` sections.
2. `domains`: This is where we define the configuration for the template.
3. `env`: This is where we define the environment variables for the template.
4. `mounts`: This is where we define the mounts for the template.

- The `variables(Optional)` structure is the following:

```toml
[variables]
main_domain = "${domain}"
my_domain = "https://my-domain.com"
my_password = "${password:32}"
any_helper = "${you-can-use-any-helper}"
```

- The `config` structure is the following:

```toml
[config]
# Optional sections below

[[config.domains]]
serviceName = "grafana" # Required
port = 3000 # Required
host = "${main_domain}" # Required
path = "/" # Optional

env = [
    "AP_HOST=${main_domain}",
    "AP_API_KEY=${api_key}",
    "AP_ENCRYPTION_KEY=${encryption_key}",
    "AP_JWT_SECRET=${jwt_secret}",
    "AP_POSTGRES_PASSWORD=${postgres_password}"
]

[[config.mounts]]
filePath = "/content/file.txt"
content = """
My content
"""
```

Important: you can reference any variable in the `domains`, `env` and `mounts` sections. just use the `${variable_name}` syntax, in the case you don't want to define a variable, you can use the `domain`, `base64`, `password`, `hash`, `uuid`, `randomPort`, `timestamp`, `jwt`, `email`, or `username` helpers.

### Helpers
We have a few helpers that are very common when creating a template, these are:

- `domain`: This is a helper that will generate a random domain for the template.
- `base64 or base64:length`: This is a helper that will encode a string to base64.
- `password or password:length`: This is a helper that will generate a random password for the template.
- `hash or hash:length`: This is a helper that will generate a hash for the template.
- `uuid`: This is a helper that will generate a uuid for the template.
- `randomPort`: This is a helper that will generate a random port for the template.
- `timestamp`: This is a helper that will generate a timestamp.
- `jwt or jwt:length`: This is a helper that will generate a jwt for the template.
- `email`: This is a helper that will generate a random email for the template.
- `username`: This is a helper that will generate a random username in lowercase for the template.






