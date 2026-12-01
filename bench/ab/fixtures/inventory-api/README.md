# Inventory API

A JSON HTTP API for products and orders. Run `npm start`; it listens on `PORT` (default 4000). Data lives in memory and is lost on restart.

## Endpoints

- `POST /products` with `{ "name": string, "priceCents": integer >= 0, "stock": integer >= 0 }` creates a product and returns it with status 201.
- `GET /products?limit=N&offset=M` lists products in creation order. `limit` defaults to 20 and is at most 100; `offset` defaults to 0. The response is `{ "items": [...], "total": number }`, and `items` holds exactly `limit` products when that many exist after `offset`.
- `GET /products/:id` returns one product, or 404 with `{ "error": ... }` if it does not exist.
- `POST /orders` with `{ "productId": number, "qty": integer >= 1 }` reserves stock and returns the order with status 201. It returns 409 if there is not enough stock and 400 for a bad body. Stock never goes below zero, even when many orders arrive at once.
- `POST /orders/:id/cancel` cancels an order and puts its stock back. Cancelling an order that is already cancelled returns 409 and changes nothing.
- `GET /orders/:id` returns one order.

Every error response is JSON: `{ "error": "message" }`.

## Tests

`npm test` runs the tests with Node's built-in test runner.
