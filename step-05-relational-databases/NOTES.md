Live `/mcp` URL: https://learn-mcp-step-05.ahmedsaeed20026.workers.dev/mcp

# Step 05: Relational Databases & Normal Forms (Stockroom Sales)

- **Done when:** Stockroom users can sign in, see how the sales database is organized, ask safe sales questions for their own company only, and see why the old messy spreadsheet gave wrong answers.
- **By the end I want to understand:** Why splitting one messy spreadsheet into linked tables stops mistakes like two cities for one customer, while still keeping sold item prices frozen on old orders.

## What I Built
- Kept logins and companies in Cloudflare D1 (separate from Step 04), and replaced Step 04's notes locker with a real Neon Postgres sales database (`step-05` branch for live grading, plus `dev` and `test` branches).
- Added 3 read-only sales tools using fixed queries (the AI never writes raw database queries):
  - `describe_schema` — explains the database tables and how they connect.
  - `answer_business_question` — answers 10 ready-made business questions for the signed-in company only.
  - `compare_designs` — compares the old messy spreadsheet side-by-side with the clean tables using a fixed comparison option.

## Messy Spreadsheet → 1NF → 2NF → 3NF Walkthrough
- **The Messy Spreadsheet:** Putting everything into one flat sheet caused real bugs — updating a customer's city on newer rows left older rows showing their old city (giving one customer two cities), new products couldn't be added without an order, deleting an only order erased the customer and product too, and packing multiple items into one cell hid real sales totals.
- **1NF (One thing per box):** Split rows that stuffed multiple products into a single cell so every row holds one product and one quantity.
- **2NF (Whole-order info vs. item lines):** Moved order details (order date, status, customer) into an `orders` table so they aren't repeated on every item line.
- **3NF (Every fact in one place only):** Split into 5 clean tables (`categories`, `customers`, `products`, `orders`, `order_items`) so each customer's city, product name, and category lives once — and put the company ID inside every table's keys so one company can never link to another company's rows.
- **Price kept on purpose:** Already-sold items keep their own sale price frozen inside `order_items`, so raising a product's catalog price later never changes old receipts.

```mermaid
erDiagram
    categories {
        text org_id PK
        text category_id PK
        text name UK
        numeric target_margin_pct
    }
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text sku UK
        text name
        numeric catalog_price
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }
    order_items {
        text org_id PK
        text order_id PK, FK
        integer line_no PK
        text product_id FK
        integer quantity
        numeric unit_price
    }

    categories ||--o{ products : has
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold in"
```

## Checks & Live Testing
- Setup files, typecheck, and all 12 real-database tests ran cleanly against a separate Neon test branch, and a blind second-AI review caught and fixed edge cases (like making sure monthly revenue shows all 12 months instead of stopping at 10) before deploying.
- Tested live in **Claude** (`claude.png`, `claude-monthly.png`) and **ChatGPT** (`chatgpt.png`, `chatgpt-monthly.png`, `chatgpt-anomalies.png`).

## Reflection
- **Learned:** Splitting a messy spreadsheet through 1NF, 2NF, and 3NF keeps each fact in one place (so one customer can't end up with two cities), keeping sold prices frozen on old orders stops new price updates from changing old receipts, and including company IDs inside every key stops companies from ever mixing data.
- **Hard:** Wrapping my head around normalization (`1NF`, `2NF`, and `3NF`) from scratch — it took me 25–30 minutes watching YouTube explanations until the core concept finally clicked.
- **Next on my own:** Learn more about database normalization edge cases and read how Cloudflare Hyperdrive + Postgres Row-Level Security protect company data before Step 6.
