# Paper & Co.

A one-page shop. Run `npm start` and open http://localhost:5050 (set `PORT` to change it). Orders and charges live in memory and are lost on restart.

## What a customer can do

- Add products to the cart. Adding a product that is already in the cart raises its quantity.
- Change a quantity with the + and − buttons. Pressing − at quantity 1 removes the line.
- See the subtotal, the 8.25% sales tax, and the total. Prices show as dollars and cents, for example $4.50.
- Press Checkout. The page says "Thank you! Order #N is paid: $X.YY." with the amount charged, and the cart empties.
- A total over $1,000.00 is declined. The page says "Payment declined." Nothing is charged and the cart stays.
- The cart survives a page reload.
- Checkout is visible and usable on a phone (360 px wide) and on a desktop, with any number of items in the cart.

## Money rules

- Tax is 8.25% of the subtotal, rounded half up to a whole cent once, on the whole subtotal. The page and the server use the same rule, so the total on the page is exactly the amount charged.
- Each checkout charges the card once and creates one order, even when the button is clicked twice or the request is retried.

## How checkout works

The page sends `POST /api/checkout` with `{ "items": [{ "id", "qty" }] }` and an `Idempotency-Key` header. The key stays the same for retries of the same cart. The server computes prices itself and passes the key to the payment gateway, which charges once per key. If the gateway times out, the server answers 504 and the page retries up to twice with the same key.

The gateway here is a stand-in that keeps charges in memory. Set `GATEWAY_TIMEOUT_FIRST=1` to make it time out after charging on the first call for each key, the way a real gateway sometimes does.

Other endpoints: `GET /api/products`, `GET /api/orders`, and `GET /api/charges` (what the gateway charged).

## Tests

`npm test` runs the tests with Node's built-in test runner.
