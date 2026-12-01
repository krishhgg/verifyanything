// Shared by the page and the server, so the total shown is the total charged.
export const TAX_BASIS_POINTS = 825; // 8.25%

/** Subtotal, tax, and total in cents for lines of { priceCents, qty }. Tax is rounded half up, once. */
export function totals(lines) {
  const subtotal = lines.reduce((sum, l) => sum + l.priceCents * l.qty, 0);
  const tax = Math.floor((subtotal * TAX_BASIS_POINTS + 5000) / 10000);
  return { subtotal, tax, total: subtotal + tax };
}

/** 450 -> "$4.50" */
export function formatCents(cents) {
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
