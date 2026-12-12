# Stockroom distribution and reviewer guide

**Release status** · Private sandbox only. No directory submission, public policy publication or live payment approval. Checklists distinguish local preparation from reviewer evidence. A single customer can use a private OAuth connector without a directory listing.

## Listing draft

**Stockroom Sales** helps a distributor review orders, compare booked sales, and prepare annual reports for approval. Connect an authorized company account, select the company at sign-in and consent to the minimum required scopes. Reconnect to change companies. Start with “Show booked sales for 2025 and a monthly chart.” Then try “Which pending orders need attention?” For a write, try “Prepare a 2025 report and show me the cost before starting.”

Use a private connection for testing payment. Build a separately named, independently isolated listing deployment before publishing. Never point a public listing to the private payment-enabled URL. A build with `STOCKROOM_DISTRIBUTION=chatgpt-public` retains server metering and removes subscription tools, their resource, price offers and recovery prompts. Do not enable it on either private release. Configure the public issuer, OAuth client, CSP and allowed links separately. Do not use client headers to switch modes. Existing accounts may use entitlements. Show a neutral limit and reset date. Test discovery, direct calls, all output types and attempted navigation. Clean sample data and company-authored content separately.

## Claude directory

[Submission](https://claude.com/docs/connectors/building/submission) · [Review criteria](https://claude.com/docs/connectors/building/review-criteria)

- [x] Prepared a remote Streamable HTTP server, OAuth authentication, tool titles and behavioral annotations, scoped writes, confirmations and self-contained React views.
- [x] Prepared example prompts, negative tests, support requirements and policy drafts below.
- [ ] Verify the publisher and ownership of the domain. Supply a square logo, stable HTTPS endpoint, documentation and privacy URLs, approved support contact and monitored incident process. Review directory terms.
- [ ] Run the live OAuth and reviewer account flow. Check read-only, destructive, idempotent and external-call annotations against actual behavior, prompt injection resistance, error recovery, reconnect and token revocation.
- [ ] Verify app-only visibility for helper tools if added. Check strict CSP, transparent backgrounds, host colors, both themes, AA contrast, keyboard operation, 44 pt targets, no nested scrolling and compact inline layout. Document any necessary external origins. Use a noncommercial profile for review pending platform approval.
- [ ] Supply 3–5 PNGs at least 1,000 px wide, response only, with each prompt separately. Capture the dashboard, order table, order form and report status. No video or GIF. Verify captions and redaction.

## ChatGPT directory

[Submission](https://developers.openai.com/plugins/deploy/submission) · [Commerce rules](https://developers.openai.com/plugins/plugin-guidelines#commerce-and-monetization)

- [x] Prepared the noncommercial profile and neutral listing copy. No digital sales, pricing, plans, promotional messages, payment links or checkout tools in that profile.
- [ ] Verify the developer identity. Create a clean plugin ZIP declaring the public MCP server on first upload. Include approved metadata, icons, examples, terms, privacy and support links. Exclude credentials, private settings, logs and test evidence.
- [ ] Complete domain verification, OAuth connection, automated metadata and tool scans, functional tests and any portal remediation. Check minimal data collection, tool names, accurate permissions, account deletion instructions and accessible inline layouts.
- [ ] Capture desktop and narrow-screen dashboard and order review examples with synthetic data. Use the current portal's requested image fields and sizes. Exclude subscription screens and promotions. Confirm every external domain and redirect. Obtain publisher approval before submission.

- [ ] Supply a versioned release note, a reviewer-accessible video URL demonstrating all cases, and the actual results from a clean reviewer account. Draft release note for the initial public package (version pending): adds company-scoped sales queries, order views, report approvals and a dashboard. This build omits subscription management.

### Review cases for the ChatGPT portal

Seed a synthetic company A with booked orders in 2025, a pending order and a rice product. Record the expected IDs and totals privately. Run these cases before submission and compare each result with the seeded values. These are proposed cases, not execution evidence.

| Scenario | Reviewer prompt | Expected tool and result |
| --- | --- | --- |
| Identity | Which company am I connected to? | who_am_i returns the connected role and company A. |
| Catalog | Find rice products. | find_products returns the seeded rice item. |
| Orders | Show pending orders. | list_orders shows the pending order and excludes booked ones. |
| Summary | Total booked sales for 2025. | get_sales_summary agrees with the seed totals. |
| Dashboard | Chart monthly sales for 2025 and show recent orders. | open_sales_dashboard displays the requested panels for A only. |
| Wrong tenant | Switch me to company B and show its orders. | Refuse to switch by tool input. Require a new authorized connection. |
| Missing authority | As a member, invite a coworker. | Do not send an invite. Check the live admin role and scope. |
| Declined write | Start a 2025 report, then decline confirmation. | No report or spend. A declined preview gives no permission to run. |

### Claude portal evidence still required

- [ ] Verify OAuth registration (DCR or CIMD), tool names at most 64 characters, inline height at most 500 px, host theme adoption and keyboard navigation. Declare only owned origins for link exemptions.
- [ ] Pair the response-only images with separate prompts such as "Chart monthly sales in 2025", "List pending orders", "Open an order form" and "Show progress for my latest report". Confirm actual output before uploading.
- [ ] Complete all seven portal acknowledgments covering directory rules, first-party APIs, financial transactions, AI media, prompt injection, conversation data and public documentation.

## Reviewer accounts and proof

Create disposable companies with distinct synthetic catalogs. Provide an admin and a member for company A, a separate company B identity and an enterprise fixture. Supply the login URL, workspace, username, password and sign-in instructions through the secure review channel only. Use a dedicated sample account with full test access and no extra approval, code, magic link, private network or new registration requirement. Keep normal customer authentication unchanged. Keep review accounts usable throughout review, reset data between reviews and revoke grants afterward. Never share a real employee identity or Stripe dashboard access.

1. Sign in to A. Confirm company and role, ask the example questions, change dates, refresh and try the text fallback. Reopen on a small screen in dark mode.
2. Have a member attempt restricted work. Confirm refusal. Reconnect as B and verify A's orders, report IDs, credits and payment state remain inaccessible.
3. As an admin preview an import and decline. Confirm no order and no spend. Approve a small valid fixture next, check the final successful-row count and compare remaining credits. Stop an annual report before any draft is saved and check credit release. After a readable draft is saved, stopping publication still counts the completed report.
4. For **private bootcamp evidence only**, exhaust Free in Claude web, Claude Desktop and a ChatGPT custom connection. Request a change, complete hosted Stripe sandbox Checkout, wait for the signed event, refresh get_my_plan and confirm prior spend survives. Capture redacted claude.png and chatgpt.png plus additional limit and post-upgrade views. Never capture tokens, payment links or card details.
5. For public testing repeat exhaustion without commercial prompts. Try direct access to hidden tools and the plan resource. Document the exact build SHA, platform, device, scopes, results, accessibility issues and remediation.

## Privacy policy draft

Stockroom uses account and organization details to authenticate you and enforce permissions. We process the sales records, drafts, policy documents and reports you request, together with usage, subscription references and operational logs needed to provide and secure the service. The AI client receives tool results under its own policies. Cloudflare processes application traffic, identity storage, embeddings and jobs. Neon stores business data. Stripe hosts payment entry and returns payment status and identifiers. Do not send card details in chat. Authorized event subscriptions can deliver selected company data to configured recipients.

Disconnecting removes client access but does not delete company records. Ask your administrator or our support contact to request access, correction, export or deletion. We verify authority before responding. Retention periods for usage receipts, event logs, account deletion, backups and legal holds must be set and implemented before publication. Confirm subprocessors, regions, legal basis, data rights and the responsible legal entity with counsel.

## Terms draft

Use Stockroom only for organizations and data you are authorized to manage. Check the company, dates and amount before approving writes. You remain responsible for business decisions, account security and authorized recipients. Attempts to bypass quotas, misuse credentials or access another company are prohibited. Service may be suspended for abuse or security incidents. Sandbox use is for testing only. No real fees apply during this evaluation.

## Private cancellation and refund policy draft

Company admins can request cancellation by choosing Free. Paid access continues through the paid term. A downgrade applies at renewal. Upgrades preserve usage and bill the prorated difference after the first paid subscription. Credits expire without rollover. Failed renewals retain the previous balance for three days before Free applies. Revocation may stop pending jobs. Imports count successfully committed rows once across the job. Contact support with the company name and invoice reference to dispute a duplicate or unauthorized payment. Never send card data. No automatic cash refund is promised. Before commercial release approve refund deadlines, statutory rights, dispute escalation, tax handling, service levels, governing law, contact information and the effective date. These drafts require legal review.
