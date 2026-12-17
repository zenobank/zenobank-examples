import { describe, expect, test } from "bun:test";
import { Webhook } from "svix";
import type { WebhookEvent } from "@zenobank/sdk";

const WEBHOOK_SECRET = `whsec_${Buffer.from("test-webhook-secret").toString("base64")}`;
const OTHER_SECRET = `whsec_${Buffer.from("another-secret").toString("base64")}`;
const PORT = findFreePort();

process.env.PORT = String(PORT);
process.env.ZENOBANK_API_KEY = "test-api-key";
process.env.ZENOBANK_WEBHOOK_SECRET = WEBHOOK_SECRET;

// index.ts validates the env and starts the server on load, so it is imported after setting it.
await import("./index.ts");
const { createOrder, findOrder, updateOrder } = await import("./orders-store.ts");
type Order = import("./orders-store.ts").Order;

function findFreePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
}

function checkoutEvent(
  type: WebhookEvent["type"],
  order: Pick<Order, "id" | "amount" | "currency">,
  overrides: Partial<WebhookEvent["data"]> = {},
): WebhookEvent {
  return {
    type,
    data: {
      id: "ch_test",
      orderId: order.id,
      priceCurrency: order.currency,
      priceAmount: order.amount,
      paidAmount: type === "checkout.completed" ? order.amount : "0",
      status: type === "checkout.completed" ? "COMPLETED" : "EXPIRED",
      expiresAt: null,
      checkoutUrl: "https://pay.zenobank.io/ch_test",
      createdAt: new Date().toISOString(),
      successRedirectUrl: null,
      ...overrides,
    },
  };
}

function postWebhook(event: WebhookEvent, secret = WEBHOOK_SECRET): Promise<Response> {
  const payload = JSON.stringify(event);
  const msgId = `msg_${crypto.randomUUID()}`;
  const sentAt = new Date();
  return fetch(`http://localhost:${PORT}/webhooks/zenobank`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "svix-id": msgId,
      "svix-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(msgId, sentAt, payload),
    },
    body: payload,
  });
}

function newOrder(): Order {
  return createOrder({ amount: "10.00", currency: "USD" });
}

describe("POST /webhooks/zenobank", () => {
  test("rejects an invalid signature with 401 and leaves the order unchanged", async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent("checkout.completed", order), OTHER_SECRET);

    expect(res.status).toBe(401);
    expect(findOrder(order.id)?.status).toBe("PENDING");
  });

  test("marks the order PAID when the completed checkout matches it", async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent("checkout.completed", order));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(findOrder(order.id)?.status).toBe("PAID");
  });

  test.each([
    ["a different amount", { priceAmount: "1.00", paidAmount: "1.00" }],
    ["a different currency", { priceCurrency: "EUR" }],
    ["an underpayment", { paidAmount: "9.99" }],
  ])("keeps the order PENDING when the completed checkout has %s", async (_, overrides) => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent("checkout.completed", order, overrides));

    expect(res.status).toBe(200);
    expect(findOrder(order.id)?.status).toBe("PENDING");
  });

  test("cancels a pending order when its checkout expires", async () => {
    const order = newOrder();

    const res = await postWebhook(checkoutEvent("checkout.expired", order));

    expect(res.status).toBe(200);
    expect(findOrder(order.id)?.status).toBe("CANCELLED");
  });

  test("keeps a paid order PAID when a stale expired webhook arrives", async () => {
    const order = newOrder();
    updateOrder(order.id, { status: "PAID" });

    const res = await postWebhook(checkoutEvent("checkout.expired", order));

    expect(res.status).toBe(200);
    expect(findOrder(order.id)?.status).toBe("PAID");
  });

  test("acknowledges a webhook for an unknown order with 200", async () => {
    const unknownOrder = { id: "unknown-order", amount: "10.00", currency: "USD" };

    const res = await postWebhook(checkoutEvent("checkout.completed", unknownOrder));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
  });
});
