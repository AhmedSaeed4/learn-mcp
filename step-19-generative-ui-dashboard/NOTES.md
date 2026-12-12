Live /mcp URL: https://learn-mcp-step-19.foodninja2069.workers.dev/mcp

Staging (for testing) — https://learn-mcp-step-19-staging.foodninja2069.workers.dev/mcp

**Why the links change between steps**

As I worked through the bootcamp, I switched Cloudflare accounts when I reached the limits of the free plan. Each account has its own address ending in `workers.dev`, so the links in earlier steps look different.

By Step 19, I had used all 10 Hyperdrives on my previous account. I needed four for Step 19 to connect to the databases, two for staging and two for production. I set up staging on a new account and moved production there too, so I could manage all four together.

## What I Built

I wanted to ask Stockroom “How did we do in 2025?” and see the total and the monthly sales chart together. I also wanted to be able to ask “Which orders do I need to follow up on?” and get a table I could use right away.

**Done when** I can ask for sales figures and open an order form in both Claude and ChatGPT, and each company can only see its own data.

## Core Requirements

- I built five parts the dashboard can put together: a card for a key number, a table, a chart, an order form and a report view.
- I mapped ten common requests to the tools and screens they need. The dashboard can also show my draft order, how an import is going and whether a report is ready.
- Stockroom checks who is signed in and what they can see. Only admins can see margin targets. Saving an order needs confirmation.

## Choices I Made

I noticed that Step 19 started with just one live site. I suggested bringing back the separate staging and production sites from Step 18. That way, I could try changes with sample orders on staging and decide when to make them live.

I liked having a flexible screen for sales questions. I could change the card to April and keep the whole year on the chart. Claude could then tell me that April brought in $657 out of $8,005 in booked sales for 2025.

For entering orders, I kept the same form every time. When I’m checking a customer, a product and a quantity before saving, I want to know exactly where to look.

## How to Try It

Connect the live (production) link at the top in Claude or ChatGPT and sign in. Try “Show my booked sales for 2025 and the monthly trend together.” Then ask “Can I fill in a new order myself?”

## How to Run Locally

1. With Node.js 24 installed, open the `step-19-generative-ui-dashboard` folder and run `npm ci`.
2. Use `.dev.vars.example` as a guide. Put the app settings and both `stockroom_app` connections in `.dev.vars`. Keep the development database owner connections in `.dev.vars.owner`. Use a separate Neon branch for `.dev.vars.test`. Keep all three files private and leave staging and production out of this setup.
3. Set up the local sign-in database with `npx cf d1 migrations apply 00000000-0000-4000-8000-000000000191 --local --dir ./migrations`. Keep `--local` in the command.
4. Run `npm run db:migrate:all` to prepare both development databases in Neon. Then run `npm run dev` and use the local address it prints with `/mcp` at the end.

For a quick dashboard check, run `npm run check:dashboard`. For the full tests, prepare the separate test branch with `npm run db:migrate:all -- --test`, then run `npm test`.

## What I Tested

- All 226 tests passed. I also ran `npm run check:dashboard`. All 20 practice questions and six extra checks passed.
- I tried ten requests in Claude and ten in ChatGPT. Both sets gave the expected results after I retried one ChatGPT lookup with the correct report ID. When I asked for a forecast, both explained that it was unavailable.
- I stopped at the order confirmation screen in Claude. I checked that the year-end report asked for approval before it could be published.
- Screenshots: [Claude dashboard](claude.png), [Claude order form](claude-2.png), [ChatGPT dashboard](chatgpt.png) and [ChatGPT order form](chatgpt-2.png).

### User acceptance testing (UAT)

I put myself in a sales manager's shoes. Could I see how sales went in 2025 and which customer to follow up with, all on one screen?

I tried this on staging first. After I approved the release on GitHub, I asked the same question on the live site in Claude and ChatGPT. Both showed the monthly chart, $8,005 in booked sales from 18 orders and one pending order for $790 from Al-Noor Supermart.

ChatGPT limited the pending orders to 2025. Claude left the dates open. Both found the same order, but I would set the dates myself in Claude before using the list to follow up.

## Reflection

- I learned that two parts of the same dashboard can show different dates, and I need to tell the chat what changed in each one.
- I got stuck when the report showed $8,795 and the chart showed $8,005. I checked the orders and found the $790 pending order that the report included.
- Next I want to learn how to charge companies for using Stockroom and manage their subscriptions.
