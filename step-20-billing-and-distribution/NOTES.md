Live /mcp URL: https://learn-mcp-step-20.foodninja2069.workers.dev/mcp

Staging (for testing) — https://learn-mcp-step-20-staging.foodninja2069.workers.dev/mcp

## What I Built

In Step 19, I could ask Stockroom to show my sales dashboard. In this step, I wanted to know how much that request cost, how many credits my company had left and what would happen if we ran out.

I added a small panel in Claude and ChatGPT that shows the company’s plan, credits used, credits left and next reset date. I can still open it when the balance is zero.

## Core Requirements

| Plan | Monthly price | Credits per company |
| --- | ---: | ---: |
| Free | $0 | 100 |
| Pro | $19 | 2,000 |
| Team | $49 | 10,000 |

- Everyone in a company shares one balance. Stockroom checks it before starting work. If two people ask at the same time, they can’t both spend the last credit.
- Checking my plan is free. Listing orders costs 1 credit and opening the sales dashboard costs 3. A report costs 10 credits per year. Reports and imports show the cost and ask me to confirm first.
- If I don’t have enough credits, Stockroom tells me what I need, what I have left and when the balance resets. A blocked request costs nothing.
- Only a company owner or admin can change the plan. Payment happens on Stripe’s page. Stockroom waits for a verified payment notice from Stripe before it gives the company more credits.

Both sites use Stripe in test mode. No real money changes hands. I wrote down [how credits are counted](BILLING.md) and [what I would need to list Stockroom in the directories](DISTRIBUTION.md). I tested private connections in both apps.

## Choices I Made

I kept staging and production separate, as I did in Step 19. I could try the checkout on staging and approve the live release myself once it worked.

When I tested production, I used all 100 Free credits and then upgraded to Pro. I expected 2,000 credits, but I saw 1,900. I had used those 100 credits before I paid, so I decided they should stay on the Free plan.

I changed the rule so the first payment gives a company all 2,000 Pro credits or all 10,000 Team credits. If a company moves from Pro to Team, the credits it used on Pro still count. Cancelling and signing up again doesn't give the company another first-time reset. Existing paid accounts keep their balance until the next successful renewal.

To test the limit, I used a separate company with 1 credit left. I could ask for the same 3-credit dashboard in both apps because the first blocked request left that last credit untouched.

## How to Try It

Connect the live URL above in Claude or ChatGPT and sign in. Ask “Show my plan and remaining credits. Then open my sales dashboard for 2025 and tell me how many credits I have left.”

With at least 3 credits, the dashboard should open. With fewer than 3, you should see the limit message. To try an upgrade on staging, sign in as an admin and ask “Show me the cost of switching to Pro and ask me before you proceed.” Use only [Stripe test details](https://docs.stripe.com/testing) on the Stripe test page.

## How to Run Locally

1. Install Node.js 24, open the `step-20-billing-and-distribution` folder and run `npm ci`.
2. Use a separate Neon development branch with shared and enterprise databases. Keep the two `stockroom_app` connections and local sign-in settings in `.dev.vars`. Keep the owner connections in `.dev.vars.owner`. Keep these files private.
3. Set up the local sign-in database with `npx cf d1 migrations apply 00000000-0000-4000-8000-000000000201 --local --dir ./migrations`. Keep `--local` in the command.
4. Run `npm run db:migrate:all` on the development branch, then `npm run dev`. Add `/mcp` to the local address it prints. For payment testing, follow the [Stripe setup notes](BILLING.md) and use a separate sandbox setup.

For a quick check, run `npm run test:unit`. For the full suite, put a separate test branch’s connections in `.dev.vars.test`, run `npm run db:migrate:all -- --test`, then run `npm test`. Keep staging and production out of the local tests.

## What I Tested

All 269 tests passed in the full run on a separate test database. The billing tests covered two companies keeping separate balances, a member trying to upgrade without permission, repeated or late payment notices, requests arriving together and cancelled work waiting to start.

### User acceptance testing (UAT)

| Where I tested | What I saw |
| --- | --- |
| Claude and ChatGPT on staging | Both blocked the dashboard when Stockroom Free Demo had 1 credit left. Both showed that it needed 3. [Claude limit](claude-limit.png) · [ChatGPT limit](chatgpt-limit.png) |
| Claude on staging | I used all 100 Free credits, then upgraded Stockroom First Upgrade to Pro with a Stripe test payment. [Claude showed all 2,000 credits available](claude.png), with 0 used and 0 reserved. |
| ChatGPT on staging, before the change | I upgraded Stockroom Free Demo through Stripe’s test checkout. [ChatGPT showed Pro with 1,901 left](chatgpt.png). |
| Production | A separate test company started with 100 credits and had 97 after opening the dashboard. In Claude, I also checked Stockroom Limit Demo at zero credits. The plan panel still worked and the dashboard was blocked. |

After the [first release](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/49176739124), I changed how credits work on the first paid upgrade. I tested the full 2,000-credit balance on staging. The [updated release](https://github.com/AhmedSaeed4/learn-mcp/actions/runs/49272315014) passed all four jobs. The production check signed in with a test account, checked the company and opened the sales dashboard. Stripe stayed in test mode.

## Reflection

- I learned that opening a checkout page and paying are two different steps. Stockroom has to wait for Stripe to confirm the payment.
- My Pro upgrade kept failing. I checked Stripe’s logs and found that an old request left too little time to pay. Letting Stripe start the clock when it opens checkout fixed the retry.
- Next I want to learn how to test a monthly renewal and a missed payment without waiting a whole month.
