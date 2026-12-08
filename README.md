# Backend setup

Install dependencies and start the API from this directory:

```sh
npm install
npm run dev
```

Use `npm start` to run the API without the development file watcher.

Copy `.env.example` to `.env` and provide the MongoDB URL and JWT secret. To enable
online checkout, add your Razorpay **test-mode** Key ID and Key Secret from the
Razorpay dashboard to `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`. Keep the
secret on the backend; never put it in frontend code or commit `.env`.

Checkout creates a Razorpay order from the authenticated user's current cart.
After Checkout returns a payment, the backend verifies the signature and
confirms the captured payment with Razorpay before saving the order and clearing
the unchanged cart. Cash on Delivery remains available.

Configure the Razorpay webhook URL as `https://<your-api-host>/api/webhooks/razorpay`
with the `payment.captured`, `payment.failed`, `refund.processed`, and
`refund.failed` events, then
put its webhook secret in `RAZORPAY_WEBHOOK_SECRET`. The webhook reconciles a
captured payment if the customer closes checkout before returning to the store.
Refunds are initiated by an admin and reconciled by the `refund.processed` event.
The customer account page lists Cash on Delivery and only lists Razorpay online
payment when both server-side Razorpay keys are configured. Card details are
entered in Razorpay Checkout and are not stored by this application.

COD checkout uses the existing cart-time inventory reservation: adding an item
decrements product stock, and checkout validates the reservation and current
product price without deducting stock a second time. Checkout keys are scoped to
the signed-in user and retained by the storefront for retries. MongoDB unique
indexes protect both key reuse and duplicate checkout of the same cart revision.
Cart mutations use a short-lived claim so they cannot race a COD checkout.

COD cancellation restoration is durable without requiring replica-set
transactions. Each product update atomically increments stock and records the
order ID as its restoration marker; an expiring order lease lets the recovery
worker retry pending cancellations after process restarts. The worker runs in
each backend process, with atomic claims preventing workers from processing the
same order concurrently. Cart removal/clear uses equivalent per-cart markers.
These marker arrays are retained for idempotency and can grow over time; monitor
product document size and plan a ledger-collection migration before approaching
MongoDB's document-size limit. MongoDB index creation permissions are required
for checkout and recovery indexes.

Password recovery sends email when `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
`SMTP_PASSWORD`, `EMAIL_FROM`, and `SHOP_URL` are configured.

Without SMTP, a development server returns a reset link directly on the
forgot-password page (`SHOP_URL` defaults to `http://localhost:5173`). This
fallback is disabled when `NODE_ENV=production`; production deployments must
configure SMTP and the public storefront URL. Reset links expire after 30
minutes and are single-use.

## Seller onboarding, product moderation, refunds, and email verification

New users are created as `User` accounts and start with `emailVerified: false`.
Configure the same SMTP variables above to deliver 24-hour email verification
links. Verification tokens are random, stored only as SHA-256 hashes, and
single-use. `POST /api/auth/verify-email` consumes the link. Authenticated users
can request a resend at `POST /api/users/email-verification/resend`; MongoDB
stores shared fixed-window counters in `AuthRateLimits` and creates a TTL index
for those records. In a non-production environment without SMTP, signup and
resend responses include a development-only verification link. Production
responses never include the token. Existing accounts without an
`emailVerified` field remain treated as verified for backwards compatibility.
Checkout and seller applications are blocked for explicitly unverified users.

Seller applications are embedded in `users.sellerApplication`. Users apply
through `/api/users/seller-application`; Admin review and lifecycle actions are
available under `/api/admin/seller-applications`. Approval changes the account
role to `Seller`; suspension and reactivation keep the role but gate seller
endpoints on the current application status. Existing Seller accounts without
application metadata retain legacy access.

New seller-created products have `moderationStatus: "pending"`. Admin
moderation is available under `/api/admin/products/moderation`. Public catalog,
single-product, brand/category and assistant catalog queries expose only
approved products plus legacy products without a moderation status. Admin
created products remain immediately visible. Seller edits resubmit their
product for moderation. No backfill is required; old products remain visible.

Customers may submit item-level return or refund requests for delivered orders
within seven days of a recorded delivery timestamp (`deliveredAt` or a
delivered order activity event). COD refunds and physical returns enter
`manual_processing`; Admin must explicitly mark them `manual_completed`.
Razorpay refunds are submitted through the existing provider integration and
remain `processing` until a signed `refund.processed` webhook confirms them.
Refund request records live in `ReturnRequests`; a unique partial index prevents
simultaneous open requests for the same customer/order/item. Orders delivered
before delivery timestamps were recorded may not be eligible through the
self-service flow; those cases need support/Admin review rather than an
inferred delivery date. The legacy admin whole-order refund endpoint remains
available.

MongoDB creates the verification, rate-limit, and return-request indexes when
the related features are first used. The runtime MongoDB user must be allowed
to create indexes. No destructive migration or role backfill is required.

## Admin sales reports

The admin dashboard and `/reports` page use the protected
`/api/admin/reports/sales` endpoints for sales trends, daily/monthly/custom
reports, report history, Excel downloads, and owner email delivery. Set
`SALES_REPORT_OWNER_EMAIL` to the report recipient. Email delivery also
requires the SMTP settings described above. No report email is sent until the
admin requests one or the scheduled task runs.

The scheduler emails the previous day's report every day at 08:00 and the
previous month's report at 08:00 on the first of each month, using
`Asia/Kolkata`. Generated report and delivery statuses are stored in the
`SalesReportLogs` MongoDB collection. Daily and monthly reports use India-local
calendar boundaries; custom ranges are limited to 366 days, and Excel exports
are limited to 25,000 order rows.

Revenue includes successfully paid Razorpay orders and delivered COD orders,
less recorded refunds; cancelled orders and pending COD are excluded from
revenue. The report still counts all orders in the selected period separately.
Order-detail exports include customer names but not email addresses.

## Shopus Assistant

The authenticated storefront and admin-panel assistant uses Ollama by default,
so it does not require paid API credits. Install Ollama on the backend host,
start its local service, and download the default tool-capable model:

```powershell
ollama pull qwen3:4b
```

The backend connects to `http://127.0.0.1:11434/v1/` by default. Configure
`OLLAMA_BASE_URL` and `OLLAMA_MODEL` in the backend `.env` if Ollama runs
elsewhere or a different installed model is preferred. The model runs on the
backend host, so that machine needs sufficient memory and must remain available.
Keep the Ollama endpoint on a trusted network; the default local endpoint does
not require authentication.

To opt into OpenAI instead, set `CHAT_AI_PROVIDER=openai`, configure
`OPENAI_API_KEY` in the backend `.env`, and optionally set `OPENAI_MODEL`
(defaults to `gpt-4o-mini`). Never put provider credentials in either frontend.

To use Gemini for stronger general-purpose responses, set
`CHAT_AI_PROVIDER=gemini`, add a Google AI Studio API key as `GEMINI_API_KEY`,
and optionally set `GEMINI_MODEL` (defaults to `gemini-4-hydrogen`). Gemini is
accessed through Google's OpenAI-compatible API; confirm the selected model is
available to your key and review Google's pricing and quotas. Keep the key only
in the backend `.env`. Gemini requests use low reasoning effort by default to
reduce response latency. No model can guarantee a perfect answer, and store
facts continue to be limited to verified application data.

Assistant requests use bounded conversation context,
`CHAT_AI_MAX_OUTPUT_TOKENS`, and `CHAT_AI_TIMEOUT_MS`. Only the active
conversation is sent, with up to 6 recent messages and an 8,000-character
context default (hard-capped at 16,000). General prompts use a compact system
prompt and send no Shopus tool schemas; Shopus requests send only relevant,
role-authorized tools. Model output defaults to at most 800 tokens and tool
execution is limited to 2 rounds of up to 4 calls each.
Gemini uses the configured timeout for both the overall request and each SDK
request. Its SDK retries transient HTTP and network errors up to 4 times with
bounded exponential backoff and jitter; invalid requests and credentials are
not retried. `[AI REQUEST START]` and `[AI REQUEST END]` logs include model,
conversation ID, duration, status, input size, and tool-call count without
logging prompt contents or credentials. `[AI MODEL CALL END]` records each
provider round so slow Gemini responses can be distinguished from slow database
tool execution.
The assistant can answer general prompts as well as Shopus questions. Current
catalog, account, order, and marketplace facts still require authorized tools;
answers should not invent unavailable store data.

All `/api/chat` endpoints require a valid bearer token. The assistant looks up
the current account role in MongoDB rather than trusting a role claim from the
token or browser. It exposes fixed tools, applies ownership filters for user and
seller data, and returns allowlisted fields. Most tools are read-only; the only
write action is adding an explicitly requested, in-stock product to the
signed-in user's own cart through the existing inventory-reservation flow. The assistant
does not place orders, process payments, cancel orders, issue refunds, create
support tickets, or modify account/product data.

Chat conversations and messages are stored in the `ChatConversations` and
`ChatMessages` collections. Expiration indexes are created on first use; chat
history expires according to `CHAT_HISTORY_RETENTION_DAYS` (30 days by
default). `ChatRateLimits` stores hashed per-user and per-IP fixed-window
counters; its TTL index is also created on first use. Configure the window and
message quotas with `CHAT_RATE_LIMIT_WINDOW_MS`, `CHAT_RATE_LIMIT_USER_MAX`, and
`CHAT_RATE_LIMIT_IP_MAX`. History endpoints use their own quotas through
`CHAT_HISTORY_RATE_LIMIT_USER_MAX` and `CHAT_HISTORY_RATE_LIMIT_IP_MAX`.
A MongoDB deployment with index-creation permissions is required for chat
history and shared rate limiting.

The storefront also exposes `POST /api/chat/message/stream` as an authenticated
Server-Sent Events stream. The original `POST /api/chat/message` endpoint
remains available for non-streaming clients.

The existing FAQ and policy pages contain unverified placeholder claims, so
the assistant will not present their shipping, returns, refund, tracking, or
payment-method claims as facts. It checks payment options against live server
configuration and directs unresolved issues to the existing contact and
support-ticket pages.

Catalog searches support keywords across product names, descriptions, colors,
and sizes; brand/category names or IDs; color and size; inclusive ranges for
price, rating, review count, stock, height, and weight; and available,
unavailable, or all inventory. These filters use the product fields currently
stored by the application.

The assistant's `getWebsiteGuide` tool searches a curated, role-filtered
summary of the current storefront, seller, and admin pages. Update
`src/services/chatKnowledge.js` when those user-facing routes or capabilities
change; live account, order, catalog, and payment details should continue to
come from their dedicated tools.

## Role-based intelligence and live notifications

The admin home page and storefront `/intelligence` page load data from
`GET /api/intelligence/dashboard`. The endpoint accepts `period=today`,
`yesterday`, `last7`, `last30`, `this_month`, `previous_month`, or
`custom` with `startDate` and `endDate` in `YYYY-MM-DD` format. Boundaries use
`Asia/Kolkata`. Dashboard access requires a bearer token; the backend reloads
the current account role from MongoDB and scopes Admin, Seller, and User data
separately. Seller sales are prorated to their own products and do not include
customer contact details.

Notification history and actions are available from the same authenticated
API: `GET /notifications`, `GET /notifications/unread-count`,
`PATCH /notifications/:notificationId/read`, and
`PATCH /notifications/read-all`. `GET /activity` returns the signed-in
account's activity feed. Notification records are stored in the `Notifications`
collection and created after successful account, order, payment, product,
inventory, support-ticket, and refund mutations. Stable event IDs make retrying
payment/webhook events idempotent.

The backend serves authenticated Socket.IO connections on its HTTP port.
Clients pass the JWT in the Socket.IO `auth.token` handshake field; the server
verifies the token and current database role and assigns rooms itself. Clients
receive `connection:ready`, `notification:new`, and
`notification:unread_count`; Admin clients also receive `activity:new`.
Both frontend applications connect to the API origin configured by their
existing Axios client.

`POST /api/intelligence/ask` uses the selected `CHAT_AI_PROVIDER` and the
existing provider credentials. It is authenticated and rate-limited, accepts
only a bounded question and short conversation history, and sends the model a
server-generated, role-scoped analytics snapshot rather than database access.
AI responses are not guaranteed and may report a metric as unavailable when
the snapshot does not contain it.

For deployment, set `CLIENT_ORIGINS` to a comma-separated list of the
storefront and admin-panel origins. The storefront accepts
`VITE_API_BASE_URL`, and the admin panel accepts `REACT_APP_API_BASE_URL`;
both should be the absolute API base URL including `/api`. Localhost defaults
remain available for development.
