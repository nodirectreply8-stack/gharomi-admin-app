# GHAROMI Store + Admin + Razorpay

A single Node.js application serving both the public GHAROMI storefront and a private owner dashboard. Both use the same SQLite database, so new products, orders, payment states and stock are shared.

## Included

### Public storefront
- Responsive GHAROMI storefront using the existing logo and Turbo Flex 360 product images.
- Product catalogue loaded from the server database.
- Multi-product cart with quantities.
- Delivery details form.
- Razorpay Standard Checkout.
- The server calculates the final amount using database prices; it never trusts the amount sent by the browser.

### Private admin dashboard
- Private login at `/admin` (HTTP Basic Authentication).
- Orders tab: customer contact, full address, products, totals, Razorpay payment ID, status, courier AWB and admin notes.
- Payment status changes to paid only after server-side signature validation and confirmation that Razorpay reports the payment as captured, or a valid Razorpay webhook is received.
- Products tab: add, edit, archive and publish products; update prices, compare-at prices, descriptions, stock and product photos (upload JPG/PNG/WebP up to 5 MB or use an HTTPS image URL).
- Active products are shown on the storefront automatically.
- Stock value `-1` means stock is not tracked; `0` means out of stock. For tracked inventory, quantities are reserved when checkout is created and released for failed or expired payments.
- CSV export for orders.

## Important: hosting architecture

This is **not a static-only Netlify website**. Express, Razorpay server calls, admin authentication and SQLite all run on the Node.js server. Deploy this complete project as one Node web service. The customer store is `/` and the private dashboard is `/admin` on that same service.

The SQLite database is written to `DATA_DIR/gharomi.sqlite`. On a host with an ephemeral filesystem, orders and products can disappear after restarts or deploys. Configure persistent storage before accepting real orders.

## Run locally

Requires Node.js 18.18 or later.

1. Extract the project.
2. Open a terminal in this folder.
3. Run `npm install`.
4. Copy `.env.example` to `.env`.
5. Set a private `ADMIN_USER` and unique `ADMIN_PASSWORD` (at least 16 random characters).
6. Add Razorpay **Test Mode** `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` to `.env`.
7. Set a separate random `RAZORPAY_WEBHOOK_SECRET`.
8. Run `npm start`.
9. Storefront: `http://localhost:3000`
10. Admin: `http://localhost:3000/admin`

The first run creates the database and seeds Turbo Flex 360 at ₹189 with ₹599 as its compare-at price, matching the saved GHAROMI source files. Change the selling price or compare-at price from Admin → Products before going live if needed. Only use a compare-at price when it is a genuine and supportable MRP/regular price.

## Razorpay setup

1. In Razorpay, generate a new **Test Mode** API key pair. The previously displayed test key should be rotated before use because its secret appeared in a screenshot.
2. Put `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in the server environment variables only. Never put the Key Secret in `index.html`, JavaScript, GitHub, Netlify static files or a public repository.
3. In Razorpay Dashboard, configure a webhook pointing to `https://YOUR-SERVER-DOMAIN/api/razorpay/webhook`.
4. Subscribe to `payment.captured`, `payment.failed`, and `order.paid` events. Use the same separate webhook secret as `RAZORPAY_WEBHOOK_SECRET` on the server.
5. Test successful, failed, dismissed and interrupted checkouts. Confirm the admin order shows the correct status and the amount is correct.
6. Complete Razorpay account activation/KYC and the required website information/policies before using Live Mode. Replace test API keys with Live Mode keys only after successful test transactions.

Razorpay Standard Checkout requires a server-created order, passing that `order_id` to Checkout, and server-side signature verification. This app also checks the payment status with Razorpay before marking the order paid and listens for webhooks for reliable server-side status updates.

## Deploy on Render (Node Web Service)

1. Push this entire project folder to a GitHub repository (keep the folder structure intact).
2. In Render, create **New → Web Service** and connect the repository.
3. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
4. Add these environment variables in the Render service:
   - `NODE_ENV=production`
   - `ADMIN_USER` = your admin username
   - `ADMIN_PASSWORD` = a unique random password with 16+ characters
   - `RAZORPAY_KEY_ID` = Test Mode key ID at first
   - `RAZORPAY_KEY_SECRET` = Test Mode secret
   - `RAZORPAY_WEBHOOK_SECRET` = a separate random webhook secret
   - `SUPPORT_WHATSAPP_NUMBER=918287418822` (change if needed)
   - `DATA_DIR=/var/data`
5. Add a persistent disk mounted at `/var/data`. Render's local filesystem is otherwise ephemeral. Render persistent disks are available on paid services; check current Render pricing before choosing the plan.
6. Deploy. Storefront URL is the Render service URL; private admin is the same URL plus `/admin`.
7. Configure the Razorpay webhook with the deployed server URL.

The previous Netlify static preview does not automatically become the Node application. After the Render service is live, use its service URL for the store, or connect your own custom domain to the Render service. Do not delete the old Netlify deployment until the new service has passed test orders and admin checks.

## Environment variables

See `.env.example`. Real credentials belong only in the hosting provider's environment settings or a local uncommitted `.env` file.

## Data and customer privacy

Customer names, mobile numbers and delivery addresses are personal information. Keep the database private, restrict admin credentials, enable HTTPS, use strong unique passwords and back up the persistent database regularly. Never request a customer's UPI PIN or OTP.
