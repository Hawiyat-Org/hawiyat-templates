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

The workflow requires a repository Actions secret named `TEMPLATES_BOT_TOKEN`.
Create a fine-grained personal access token (or GitHub App installation token)
scoped to this repository with **Contents: Read and write** and **Pull
requests: Read and write**, then add it under
`Settings → Secrets and variables → Actions → New repository secret`. If the
secret is missing, the workflow fails before making changes with a setup
message. The workflow creates a unique `chore/template-update-*` branch, commits
changes in batches, validates (`validate`, `build`, `check:dist`, `test`),
pushes the branch, and opens a **draft PR** to `main`. It never pushes to
`main`, force-pushes, merges, or auto-merges; failed runs clean up pushed
branches/draft PRs. PR CI runs again before merge.

#### Optional metadata fields

Legacy `meta.json` entries remain valid. Maintained entries can add:

- `appImage`: `{ "service", "repository", "tag", "digest" }` — the primary
  compose service updated by the scanner. The service's `services.<service>.image`
  must match `repository:tag@digest`, and `digest` is a `sha256:` 64-character
  lowercase hex digest.
- `versions`: `[{ "tag", "digest" }]` — newest-first history, max 20 entries,
  unique tags, with the current `appImage` entry first.
- `status`: effective status `active`, `deprecated`, or `archived`.
- `statusOverride`: `auto`, `active`, `deprecated`, or `archived`; a manual
  non-`auto` value takes precedence over GitHub archival state.
- `githubArchived`: boolean result of the GitHub repository check.
- `statusCheckedAt`: ISO-8601 UTC timestamp of the last GitHub status check.

Local scanner usage (Node 24+):

```bash
node app/scripts/update-templates.mjs --mode update-all --dry-run
node app/scripts/update-templates.mjs --mode backfill-app-image --dry-run
node app/scripts/update-templates.mjs --mode set-status --template-id <id> --status-override deprecated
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






