# Project MCP

MCP server + web ZIP manager for multiple code projects.

## Features

- Streamable HTTP MCP endpoint at `POST /mcp`
- Auth0 OAuth 2.1 access-token validation for MCP requests (RS256/JWKS)
- OAuth protected-resource discovery at `/.well-known/oauth-protected-resource`
- Legacy static Bearer token remains available as a migration fallback
- Web ZIP upload and download
- MCP ZIP import (base64; intended for small archives)
- Multiple isolated project workspaces
- File listing, reading, searching and editing
- Direct edits with automatic full-project backup
- Provisional edits with a base-file hash check
- ZIP export through temporary, expiring download links
- No artificial daily operation counter

## Requirements

- Node.js 20+
- A persistent filesystem for production
- A long random `MCP_AUTH_TOKEN` during migration
- Auth0 API configured to issue RS256 JWT access tokens

## Local setup

```bash
npm install
cp .env.example .env
npm run dev
```

## MCP connection

- URL: `https://YOUR-SERVICE.onrender.com/mcp`
- Transport: Streamable HTTP
- OAuth authorization server: your Auth0 tenant

### Required Render environment variables

- `PUBLIC_BASE_URL`: public HTTPS service origin, e.g. `https://your-service.onrender.com`
- `AUTH0_ISSUER_BASE_URL`: Auth0 tenant issuer, e.g. `https://your-tenant.us.auth0.com/` (keep the trailing slash)
- `AUTH0_AUDIENCE`: exact Identifier of the Auth0 API created for this MCP server
- `RESOURCE_SERVER_URL`: OAuth resource identifier; defaults to `PUBLIC_BASE_URL` and must match the Auth0 API Identifier
- `MCP_AUTH_TOKEN`: legacy migration token; keep it private and rotate/remove only after OAuth has been verified

The server publishes `GET /.well-known/oauth-protected-resource` with the Auth0 issuer and resource identifier. The resource identifier must match the Auth0 API Identifier; the MCP transport endpoint remains `/mcp`. The MCP endpoint accepts Auth0 access tokens after validating signature, issuer, and audience against Auth0 JWKS. It also keeps the legacy static Bearer token temporarily so an existing connection is not unexpectedly locked out during migration.

### Auth0 tenant requirements

- Register an API for the MCP resource and use RS256.
- Ensure the API Identifier exactly matches `AUTH0_AUDIENCE`.
- Enable Auth0's Resource Parameter Compatibility Profile so RFC 8707 `resource` values are accepted as API audiences.
- Configure the Regular Web Application callback URL to the exact callback URL shown by the MCP client.
- Grant the application access to the MCP API.
- Use the Auth0 tenant's OpenID Connect discovery document for authorization and token endpoint values.
- Do not expose the application client secret in source code or chat; store it only in the OAuth client configuration or a secret manager.

## Deploy to Render

1. Push this repository to GitHub.
2. Create a Render Web Service from the repository.
3. Attach a persistent disk mounted at `/var/data`.
4. Set the environment variables listed above.
5. Deploy and verify `/health` and `/.well-known/oauth-protected-resource`.
6. Connect the MCP client using OAuth 2.1 authorization code + PKCE.

The included `render.yaml` is a starting point. Persistent disks require a paid Render service and are attached to one service instance. Review current Render pricing and disk limits before deploying.

## API

- `GET /health` — health check
- `GET /.well-known/oauth-protected-resource` — OAuth resource metadata
- `GET /api/limits` — configured limits
- `GET /api/projects` — list projects
- `POST /api/projects` — create project
- `POST /api/projects/:id/upload` — upload ZIP as multipart field `file`
- `GET /api/projects/:id/files` — list files
- `GET /api/projects/:id/file?path=...` — read UTF-8 file
- `PUT /api/projects/:id/file` — direct write
- `POST /api/projects/:id/backup` — create backup
- `POST /api/projects/:id/restore` — restore backup
- `GET /api/projects/:id/export` — download ZIP
- `DELETE /api/projects/:id` — delete project

All project API endpoints except `/api/limits` require the legacy static Bearer token.

## MCP tools

`create_project`, `list_projects`, `inspect_project`, `upload_project_zip`,
`list_project_files`, `read_project_file`, `search_project_code`,
`edit_project_file`, `preview_project_edit`, `apply_project_edit`,
`create_project_backup`, `restore_project_backup`, `get_project_history`,
`export_project_zip`, `duplicate_project`, `rename_project`,
`update_project_description`, `create_project_folder`, `create_project_file`,
`delete_project_file`, `move_project_file`, `copy_project_file`,
`get_project_file_info`, `compare_project_files`.

The additional tools support project duplication and metadata updates, folder and file creation, safe file deletion, moving and copying files, file metadata inspection, and line-by-line file comparison. File operations that overwrite, move, copy, or delete existing project data create a full-project backup first.

## Important limitations before production

This is a functional starter implementation, not a security-audited production service.

- MCP ZIP upload uses base64 tool arguments and is unsuitable for large archives.
- MCP tool edit content and read results are capped to avoid oversized tool messages.
- Preview records are held in memory and expire after one hour; a restart clears pending previews.
- Download links are temporary bearer-like capabilities and expire after 30 minutes.
- Full-project backups consume disk space. Add retention/cleanup policy before storing many large revisions.
- The service uses one persistent disk and should run as one instance.
- Review ZIP parser behavior, authentication, CORS/origin policy, upload limits and rate limiting before public production use.
- Do not upload secrets, private keys, credentials or personal data into project archives.
