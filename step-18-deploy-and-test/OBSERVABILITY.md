# Stockroom observability

Open the Cloudflare dashboard for `learn-mcp-step-18-staging` or `learn-mcp-step-18`. In **Observability**, select the Worker version and the time window around the call. Start with **Logs** when a client reports a refusal or unclear response, and use **Traces** to find a slow dependency. **Metrics** shows invocation rate, errors, and CPU time.

## Follow a call

Filter logs for `event=mcp_tool_call` and one of `requestId`, `orgId`, or `tool`. The line contains a UTC `timestamp`, opaque company and user IDs when verified, target, duration in milliseconds, HTTP status, outcome, and a bounded `errorType`. Batch entries share a request ID and have separate dispatch timings where the SDK ran a handler. The transport fallback captures rejected or malformed calls. A stream with no bounded observation is reported as `unknown`.

| Signal | What to check |
| --- | --- |
| `auth_required`, `insufficient_scope`, `membership_refused`, or `role_refused` | Check the token audience and live membership. Compare the granted scope with the operation's scope, then reconnect if consent must change. |
| `confirmation_required` | The user is being asked to confirm. Check the next call using the same client and verified principal. |
| `rate_limited` | Look at recent requests for the same opaque user and company. The returned tool response gives the retry timing. |
| Slow Neon | Open the dispatch trace and compare `stockroom.neon.connect` and `stockroom.neon.transaction`. Compare p50 and p95 duration with the same Worker version before investigating query plans in an authorized database session. |
| Queue retries | Filter for `event=stockroom_diagnostic` and the request ID. Inspect the send and per-message consume spans and the retry or DLQ operation. A Queue span may link to a separate invocation rather than appear as a direct child. The transactional outbox preserves the original request ID. A later sweep links from its own enqueue span, with the request ID available to locate the earlier call. |
| Waiting Workflow | Find the `stockroom.workflow.start` span and follow linked step spans. The phase attribute identifies the step. No span stays open during a durable wait. Use report or task status to see whether approval or confirmation is pending. Approval has separate send and receive spans. |

For rollout checks, filter **Metrics** by version and compare requests, errors, and CPU time over the same windows. Compare application refusals and dependency errors in structured logs, since MCP can report an application error on HTTP 200. Inspect Queue retries and DLQ counts separately from Worker errors.

## Sampling and data handling

Step 18 samples staging and production logs and traces at 100%. It disables raw invocation logs and redacts query strings, including OAuth parameters. Application logs and custom spans use fixed categories and verified or generated identifiers. Never attach credentials, webhook URLs, SQL, raw request arguments, response data, or diagnostic exception strings.

Before production, choose a sampling rate and retention policy that fit traffic, incident review needs and the Cloudflare plan. Protect dashboard access because opaque IDs can be correlated with account data. Use disposable fixtures and crop identifiers from shared screenshots. Check the configured retention in the dashboard before relying on a historic trace.

- [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- [Workers traces and spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/)
- [Workers metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)

## Neon integration in CI

Configure GitHub Actions secrets `TEST_CONNECTOR_DATABASE_URL`, `TEST_OWNER_DATABASE_URL`, `TEST_ENTERPRISE_CONNECTOR_DATABASE_URL`, and `TEST_ENTERPRISE_OWNER_DATABASE_URL` with isolated Neon test database URLs. Each owner's URL must identify the same database as its connector URL. Shared and enterprise must use distinct databases, either on separate test endpoints or as separate databases on the same test endpoint.

Set the GitHub Actions variable `TEST_FORBIDDEN_DEV_HOSTS` to a comma-separated list of all Neon development endpoint hostnames. The preflight treats pooled and direct aliases as the same endpoint. Pushes and same-repository pull requests run both test jobs. Fork pull requests run the offline suites without credentials. A missing or unsafe test database configuration fails the Neon job and blocks the release. See the [release checklist](RELEASE.md).
