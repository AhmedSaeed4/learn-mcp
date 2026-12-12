Live /mcp URL: https://learn-mcp-step-19.ahmadmakesthings.workers.dev/mcp

## What I Built

I wanted to ask Stockroom “How did we do in 2025?” and see the total and the monthly sales chart together. I also wanted to be able to ask “Which orders do I need to follow up on?” and get a table I could use right away.

**Done when** I can ask for sales figures and open an order form in both Claude and ChatGPT, and each company can only see its own data.

## Core Requirements

- I built five parts the dashboard can put together: a card for a key number, a table, a chart, an order form and a report view.
- I mapped ten common requests to the tools and screens they need. The dashboard can also show my draft order, how an import is going and whether a report is ready.
- Stockroom checks who is signed in and what they can see. Only admins can see margin targets. Saving an order needs confirmation.

## Choices I Made

I liked having a flexible screen for sales questions. I could change the card to April and keep the whole year on the chart. Claude could then tell me that April brought in $657 out of $8,005 in booked sales for 2025.

For entering orders, I kept the same form every time. When I’m checking a customer, a product and a quantity before saving, I want to know exactly where to look.

## How to Try It

Connect the link above in Claude or ChatGPT and sign in. Try “Show my booked sales for 2025 and the monthly trend together.” Then ask “Can I fill in a new order myself?”

## What I Tested

- All 222 tests passed. I also ran `npm run check:dashboard`. All 20 practice questions and six extra checks passed.
- I tried ten requests in Claude and ten in ChatGPT. Both sets gave the expected results after I retried one ChatGPT lookup with the correct report ID. When I asked for a forecast, both explained that it was unavailable.
- I stopped at the order confirmation screen in Claude. I left the year-end report waiting for approval.
- Screenshots: [Claude dashboard](claude.png), [Claude order form](claude-2.png), [ChatGPT dashboard](chatgpt.png) and [ChatGPT order form](chatgpt-2.png).

## Reflection

- I learned that two parts of the same dashboard can show different dates, and I need to tell the chat what changed in each one.
- I got stuck when the report showed $8,795 and the chart showed $8,005. I checked the orders and found the $790 pending order that the report included.
- Next I want to learn how to charge companies for using Stockroom and manage their subscriptions.
