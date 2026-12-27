# Tomato Dispatch — Architecture

Tomato Dispatch is a single-process, zero-dependency Node.js 22.13+ backend using `node:http` and `node:sqlite` (WAL mode) for durable storage, paired with in-memory indexes for rider geo-matching and Server-Sent Events (SSE).

## System Diagram

```mermaid
flowchart LR
  subgraph Clients["Clients"]
    UI["Demo UI (/) & Docs (/docs)"]
    Customer["Customer"]
    Restaurant["Restaurant"]
    Rider["Rider"]
    PSP["Payment Webhook"]
    Admin["Admin"]
  end

  subgraph Server["Node.js Process (src/server.mjs)"]
    HTTP["HTTP Router & Auth (core.mjs)"]
    Orders["Orders & State Machine (orders.mjs)"]
    Payments["Webhook Verifier (payments.mjs)"]
    Dispatch["Dispatch & Offer Loop (dispatch.mjs)"]
    Support["Support & Delay Classifier (support.mjs)"]
    Tracking["SSE Broadcaster & ETA (tracking.mjs)"]
    Geo["In-Memory Geo Grid (geo.mjs)"]
  end

  DB[("SQLite WAL (tomato.db)")]
  LLM["Anthropic Messages API (optional)"]

  UI --> HTTP
  Customer --> HTTP
  Restaurant --> HTTP
  Rider --> HTTP
  PSP -->|"X-Signature HMAC-SHA256"| HTTP
  Admin --> HTTP

  HTTP --> Orders
  HTTP --> Payments
  HTTP --> Dispatch
  HTTP --> Support
  HTTP --> Tracking
  HTTP --> Geo

  Orders --> DB
  Payments --> DB
  Dispatch --> DB
  Dispatch --> Geo
  Dispatch --> Tracking
  Tracking --> Geo
  Support --> DB
  Support -.->|"get_order tool"| LLM
```

## Order & Dispatch Flow

```mermaid
sequenceDiagram
  participant C as Customer
  participant PSP as Payment Webhook
  participant R as Restaurant
  participant W as Dispatch Worker
  participant D as Rider

  C->>+R: POST /api/orders (Idempotency-Key)
  Note over C,R: Status = PLACED, paid = 0
  PSP->>+R: POST /api/payments/webhook (payment.succeeded)
  Note over PSP,R: HMAC + timestamp + event.id dedup, paid = 1
  R->>R: POST /api/orders/:id/status (ACCEPTED)
  R->>R: POST /api/orders/:id/status (READY)
  Note over R,W: Inserts job into jobs table
  loop Every 100 ms
    W->>W: Pick nearest online rider with load < capacity
    W->>D: Create PENDING offer (TTL = OFFER_TTL_MS)
  end
  D->>W: POST /api/riders/:id/offers/:offerId/accept
  Note over W,D: Assigns rider_id, deletes job, pushes SSE event
  D->>C: POST /api/orders/:id/status (PICKED_UP -> DELIVERED)
```

## Data Model (SQLite, WAL Mode)

```mermaid
erDiagram
  USERS ||--o{ ORDERS : "places / fulfills / delivers"
  ORDERS ||--o{ OFFERS : "receives"
  ORDERS ||--o| JOBS : "queued for dispatch"
  ORDERS ||--o{ EVENTS : "payment webhooks"
  USERS ||--o{ OFFERS : "offered to rider"

  USERS {
    TEXT id PK
    TEXT role "customer | restaurant | rider | admin"
    TEXT email UNIQUE
    TEXT pass "scrypt salt:hash"
    INTEGER capacity "riders: 1-10"
    REAL lat
    REAL lng
  }
  ORDERS {
    TEXT id PK
    TEXT customer_id
    TEXT restaurant_id
    TEXT rider_id
    TEXT status "PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED"
    REAL total
    TEXT items "JSON array"
    REAL lat
    REAL lng
    INTEGER paid
    INTEGER refund_required
    TEXT idem_key
    TEXT body_hash
    INTEGER created_at
    INTEGER accepted_at
    INTEGER ready_at
    INTEGER assigned_at
    INTEGER picked_at
    INTEGER delivered_at
  }
  OFFERS {
    TEXT id PK
    TEXT order_id
    TEXT rider_id
    TEXT state "PENDING | ACCEPTED | EXPIRED | REVOKED"
    INTEGER expires_at
  }
  JOBS {
    TEXT order_id PK
    INTEGER run_at
  }
  EVENTS {
    TEXT id PK
    TEXT order_id
    INTEGER received_at
  }
```

### Key Indexes & Invariants
- `UNIQUE(customer_id, idem_key)` on `orders` enforces idempotent order creation; mismatched bodies return `409 IDEMPOTENCY_CONFLICT`.
- `UNIQUE INDEX one_live_offer ON offers(order_id) WHERE state='PENDING'` guarantees at most one active offer per order.
- `orders_rider(rider_id, status)`, `offers_order(order_id, state)`, and `offers_rider(rider_id, state)` keep capacity checks and offer lookups indexed.
- `events(id PRIMARY KEY)` deduplicates retried payment webhooks; `tx()` uses `BEGIN IMMEDIATE` so synchronous `node:sqlite` writes serialize cleanly.
- Open unexpired offers count against rider capacity in `dispatch.mjs`, preventing over-offering under parallel load.

## Key Modules
| File | Responsibility |
| --- | --- |
| `src/server.mjs` | HTTP routing, static assets, auth verification, admin bootstrap, eval actor hook, error mapping |
| `src/core.mjs` | Environment config, SQLite schema/connection, `tx()`, HS256 JWT sign/verify, scrypt passwords, validation |
| `src/orders.mjs` | Order creation with idempotency, ownership checks, strict status transition rules |
| `src/payments.mjs` | Raw-body HMAC-SHA256 signature verification, 300 s timestamp window, webhook deduplication |
| `src/geo.mjs` | In-memory 0.01° (~1.1 km) grid index, haversine distance (`km`), offline sweep (`OFFLINE_MS`) |
| `src/dispatch.mjs` | Durable `jobs` queue worker (100 ms tick), nearest-least-asked rider selection, transactional offer accept |
| `src/tracking.mjs` | ETA calculation, order DTO serialization (`view`), SSE subscription/publish/heartbeat |
| `src/support.mjs` | Rule-based delay classification (`/api/ops/delays`), grounded order support (`/api/support/ask` with `get_order` tool) |
| `src/docs.mjs` | Styled `/docs` HTML page and `/openapi.json` spec |

## Trade-offs & Limitations
- **Single-instance design:** The geo index (`src/geo.mjs`) and SSE subscriber map (`src/tracking.mjs`) live in process memory. Horizontal scaling requires moving them to Redis and switching SQLite to Postgres.
- **Polling worker vs. event broker:** A 100 ms SQLite polling loop over `jobs` eliminates external queue dependencies and survives restarts, at the cost of small dispatch latency and per-rider load queries inside the write transaction.
- **No menu/pricing service:** Item prices and totals are accepted from the client (validated to be finite and positive).
- **Offline assigned riders:** Riders who stop pinging after accepting an order are flagged as `RIDER_OFFLINE` in `/api/ops/delays` rather than automatically reassigned.
- **Strict grounding check:** `grounded()` in `src/support.mjs` rejects any LLM response that omits the exact uppercase status or mentions another status word (case-insensitive), falling back to a templated response for safety.
- **Duplicate payment events with distinct IDs:** Retried events with the same `id` are deduplicated, whereas a separate charge event with a new `id` on an already-paid order is not currently flagged for refund.
- **In-memory static assets & docs:** `public/style.css`, `public/index.html`, and `public/app.js` are read once at server startup, so edits require a restart.
