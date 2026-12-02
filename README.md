# Project MCP

MCP server + web ZIP manager for multiple code projects.

## Features

- Streamable HTTP MCP endpoint at `POST /mcp`
- Bearer-token authentication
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
- A long random `MCP_AUTH_TOKEN`

## Local setup

```bash
npm install
cp .env.example .env
# Set MCP_AUTH_TOKEN and DATA_DIR in .env
npm run dev
```

Open `http://localhost:10000` for the ZIP manager.

## MCP connection

- URL: `https://YOUR-SERVICE.onrender.com/mcp`
- Transport: Streamable HTTP
- Authentication: Bearer token

The server currently exposes a stateless Streamable HTTP endpoint. Use the current ChatGPT connector UI and its documented authentication fields; do not assume that every client supports the same Bearer configuration.

## Deploy to Render

1. Push this repository to GitHub.
2. Create a Render Web Service from the repository.
3. Attach a persistent disk mounted at `/var/data`.
4. Set `MCP_AUTH_TOKEN` to a long random secret.
5. Set `PUBLIC_BASE_URL` to the service's HTTPS URL.
6. Deploy and verify `/health`.
7. Configure the MCP connector with the `/mcp` URL and Bearer token.

The included `render.yaml` is a starting point. Persistent disks require a paid Render service and are attached to one service instance. Review current Render pricing and disk limits before deploying.

## API

- `GET /health` — health check
- `GET /api/limits` — configured limits
- `GET /api/projects` — list projects
- `POST /api/projects` — create project
- `POST /api/projects/:id/upload` — upload ZIP as multipart field `file`
- `GET /api/projects/:id/files` — list files
- `GET /api/projects/:id/file?path=...` — read UTF-8 file
- `PUT /api/projects/:id/file` — direct write `{ "path": "...", "content": "..." }`
- `POST /api/projects/:id/backup` — create backup
- `POST /api/projects/:id/restore` — restore `{ "backup_id": "..." }`
- `GET /api/projects/:id/export` — download ZIP
- `DELETE /api/projects/:id` — delete project

All `/api` endpoints except `/api/limits` require `Authorization: Bearer <token>`.

## MCP tools

`create_project`, `list_projects`, `inspect_project`, `upload_project_zip`,
`list_project_files`, `read_project_file`, `search_project_code`,
`edit_project_file`, `preview_project_edit`, `apply_project_edit`,
`create_project_backup`, `restore_project_backup`, `get_project_history`,
`export_project_zip`.

## Important limitations before production

This is a functional starter implementation, not a security-audited production service.

- MCP ZIP upload uses base64 tool arguments and is unsuitable for large archives. Use the web upload for large ZIPs.
- MCP tool edit content and read results are capped to avoid oversized tool messages.
- Preview records are held in memory and expire after one hour; a restart clears pending previews.
- Download links are temporary bearer-like capabilities and expire after 30 minutes.
- Full-project backups consume disk space. Add retention/cleanup policy before storing many large revisions.
- The service uses one persistent disk and should run as one instance. Do not scale horizontally with this local-disk design.
- Review ZIP parser behavior, authentication, CORS/origin policy, upload limits and rate limiting before public production use.
- Do not upload secrets, private keys, credentials or personal data into project archives.
