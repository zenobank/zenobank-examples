import type { WebhookEvent } from "@zenobank/sdk";
import { env } from "./env.ts";
import { zenoBank } from "./zenobank.ts";
import { findOrder, updateOrder, type Order } from "./orders-store.ts";
import { json } from "./http.ts";

export async function handleWebhook(req: Request): Promise<Response> {
  const rawBody = await req.text();

  let event: WebhookEvent;
  try {
    event = zenoBank.webhooks.verify({
      secret: env.ZENOBANK_WEBHOOK_SECRET,
      rawBody,
      headers: Object.fromEntries(req.headers.entries()),
    });
  } catch (err) {
    console.warn(`[webhook] signature verification failed: ${err}`);
    return json({ message: "Invalid webhook signature" }, 401);
  }

  console.log(`[webhook] received ${event.type} for order ${event.data.orderId}`);

  // Always answer 200 once the signature is valid: any other status makes Zeno Bank retry for hours.
  const order = findOrder(event.data.orderId);
  if (!order || order.status !== "PENDING") {
    console.log(`[webhook] order ${event.data.orderId} is not pending, skipping`);
    return json({ received: true });
  }

  if (event.type === "checkout.completed") {
    if (!isPaidInFull(event.data, order)) {
      console.warn(`[webhook] checkout ${event.data.id} does not match order ${order.id}`);
      return json({ received: true });
    }
    updateOrder(order.id, { status: "PAID", paidAt: new Date() });
    console.log(`[webhook] order ${order.id} marked PAID`);
  } else if (event.type === "checkout.expired") {
    updateOrder(order.id, { status: "CANCELLED" });
    console.log(`[webhook] order ${order.id} marked CANCELLED`);
  } else {
    console.log(`[webhook] unhandled event type ${event.type}`);
  }

  return json({ received: true });
}

// Never trust the event alone: the checkout must match the order, and be fully paid.
function isPaidInFull(checkout: WebhookEvent["data"], order: Order): boolean {
  return (
    checkout.status === "COMPLETED" &&
    checkout.priceCurrency === order.currency &&
    +checkout.priceAmount === +order.amount &&
    +checkout.paidAmount >= +checkout.priceAmount
  );
}
