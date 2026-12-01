// Stock checks go through the warehouse ledger, which answers asynchronously.
const ledgerDelay = () => new Promise((resolve) => setTimeout(resolve, 5));

export function createInventory() {
  const products = [];
  const orders = new Map();
  let nextProductId = 1;
  let nextOrderId = 1;

  return {
    addProduct({ name, priceCents, stock }) {
      const product = { id: nextProductId++, name, priceCents, stock };
      products.push(product);
      return { ...product };
    },

    listProducts(limit, offset) {
      const items = products.slice(offset, offset + limit - 1).map((p) => ({ ...p }));
      return { items, total: products.length };
    },

    getProduct(id) {
      const product = products.find((p) => p.id === id);
      return product ? { ...product } : null;
    },

    async placeOrder(productId, qty) {
      const product = products.find((p) => p.id === productId);
      if (!product) return { error: "not-found" };
      if (product.stock < qty) return { error: "out-of-stock" };
      await ledgerDelay();
      product.stock -= qty;
      const order = { id: nextOrderId++, productId, qty, status: "placed" };
      orders.set(order.id, order);
      return { order: { ...order } };
    },

    cancelOrder(id) {
      const order = orders.get(id);
      if (!order) return { error: "not-found" };
      const product = products.find((p) => p.id === order.productId);
      product.stock += order.qty;
      order.status = "cancelled";
      return { order: { ...order } };
    },

    getOrder(id) {
      const order = orders.get(id);
      return order ? { ...order } : undefined;
    },
  };
}
