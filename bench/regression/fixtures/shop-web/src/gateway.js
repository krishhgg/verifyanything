// A stand-in for the card processor. Like a real one, it charges at most once per idempotency key.
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class GatewayTimeout extends Error {}

export function createGateway({ timeoutFirst = false, latencyMs = 30 } = {}) {
  const charges = [];
  const byKey = new Map();
  const timedOut = new Set();

  return {
    async charge(key, amountCents) {
      await delay(latencyMs);
      let charge = byKey.get(key);
      if (!charge) {
        charge = { id: `ch_${charges.length + 1}`, key, amountCents };
        charges.push(charge);
        byKey.set(key, charge);
      }
      if (timeoutFirst && !timedOut.has(key)) {
        // The charge went through, but the answer is lost on the way back.
        timedOut.add(key);
        throw new GatewayTimeout("gateway timed out");
      }
      return { ...charge };
    },
    charges() {
      return charges.map((c) => ({ ...c }));
    },
  };
}
