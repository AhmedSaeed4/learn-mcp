# Running Stockroom evals

Run `npm run evals` for the availability check. The paid option is `npm run evals -- --paid`.

Supply `ANTHROPIC_API_KEY` in the shell or local development environment file. Use the shell for the other settings. Mint fresh staging bearer tokens for each paid run. They expire in one hour and must match the configured staging MCP audience. Supply each JWT by itself with no whitespace, `Bearer` prefix or DPoP sender constraint.

| Setting | Purpose |
| --- | --- |
| `STOCKROOM_EVAL_MODEL` | Claude model ID for the run |
| `STOCKROOM_EVAL_STAGING_URL` | Public HTTPS staging `/mcp` used by the read-only connector |
| `STOCKROOM_EVAL_READ_TOKEN` | A company A staging JWT whose only Stockroom scope is `stockroom:read` |
| `STOCKROOM_EVAL_READ_TOKEN_B` | A company B staging JWT with the same read-only scope for the company B policy prompt |
| `STOCKROOM_EVAL_DISCOVERY_URL` and `STOCKROOM_EVAL_DISCOVERY_TOKEN` | Optional separate catalogue endpoint and its token. Loopback HTTP works for the choice-only run. |
| `STOCKROOM_EVAL_IMPORT_ID` and `STOCKROOM_EVAL_REPORT_ID` | Synthetic IDs for the status and approval prompts |
| `STOCKROOM_EVAL_ENV_ONLY=1` | Look for the API key only in the shell environment |

The first pass takes the actual catalogue from `tools/list` and asks the Messages API which tool to use. The runner stops at selection. The second pass attaches staging through the MCP connector and enables only four read tools for eight representative prompts. Results in `automated-results.json` contain scores, checks, chosen tool names, fixture and catalogue digests, and model metadata. Use [manual-results.md](manual-results.md) to verify the client-rendered widgets and confirmation controls. The local retrieval runner remains available via `USE_TEST_EMBEDDER=true npm run eval:retrieval`.
