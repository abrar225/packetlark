# Hosted PacketLark beta

Hosted PacketLark runs as a separate Node.js 24 app. The existing local Studio, CLI and stdio MCP are available through their existing commands.

The hosted browser workbench supports GET and HEAD, approved HTTPS staging origins, manually configured credentials, and saved suites. A run report records HTTP status, timing and explicit assertions. A request with no assertions is reported as observed. Report history expires after 30 days. A manual JSON preview is redacted and size-limited, lives in the current browser view, and is excluded from stored reports and MCP output.

## Build and configure

Run `npm ci --include=dev && npm run build`. Set the Hostinger Node.js entry file to `dist/hosted/server.js`. Locally the entry command is `npm run start:hosted`. Set these variables through the host's secret configuration:

| Variable | Value |
| --- | --- |
| `PACKETLARK_PUBLIC_ORIGIN` | The bare HTTPS origin of this deployment |
| `PACKETLARK_BROKER_ORIGIN` | The bare HTTPS origin of the KnackHound deployment |
| `DATABASE_URL` | Dedicated MySQL connection URL |
| `PACKETLARK_DATA_KEY` | Base64-encoded 32-byte credential encryption key |
| `PACKETLARK_SESSION_KEY` | A separate base64-encoded 32-byte session encryption key |
| `PACKETLARK_AUTH0_ISSUER` | Auth0 HTTPS issuer origin |
| `PACKETLARK_AUTH0_CLIENT_ID` | Auth0 Regular Web Application client ID |
| `PACKETLARK_AUTH0_CLIENT_SECRET` | The Regular Web Application client secret |
| `PACKETLARK_BROKER_PUBLIC_KEY_B64` | Base64-encoded Ed25519 public key in PEM SPKI format |

In Auth0 the browser application uses GitHub as its social connection. Add the precise HTTPS callback `/auth/callback` at the staging and production origins. Use different staging and production database credentials and keys. Back up the data encryption key in your secret manager. Existing credentials require that key to decrypt.

The service applies additive schema migrations before listening. An operator can apply them explicitly with `npm run start:hosted -- migrate`. A user signs in to see their invitation code. An operator grants access with `npm run start:hosted -- invite 'github|ID'` and revokes access with the corresponding `revoke` command. Schedule `npm run start:hosted -- purge` daily to delete expired reports. Each command must use the app's server-side environment.

## Smoke test and release

1. Open the hosted workbench, sign in, then invite the beta account. Add your fixture's HTTPS hostname and publish the displayed `_packetlark` TXT record. Verify DNS in the workbench.
2. Send a manual GET, save a suite, and run it from the same workbench. Confirm successful, failed and timed-out checks. Verify the browser's run link works for the owner and that a different account cannot read it.
3. Connect the matching KnackHound deployment and repeat the run from Codex and Claude Code. Check that retries with the same request key reuse the run. Review the server logs for aggregate failure signals without credentials, paths or request and response bodies.
4. Promote the tested commit and attach the live hostname. Recheck TLS, login and the run report from the public hostname. Roll back the KnackHound tool flag first if the integration fails. Retain the additive database schema during application rollback.
