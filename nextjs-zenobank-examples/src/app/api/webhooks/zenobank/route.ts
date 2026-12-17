import { zenobank } from "@/lib/zenobank";
import { env } from "@/lib/env";
import { Database } from "@/lib/database";
import { WebhookEvent } from "@zenobank/sdk";
import { createLogger } from "@/lib/log";
import type { Order } from "@/lib/types";

const log = createLogger("webhooks/zenobank");

export async function POST(request: Request) {
  log.info("POST received");
  const rawBody = await request.text();

  let event: WebhookEvent;
  try {
    event = zenobank.webhooks.verify({
      secret: env.ZENOBANK_WEBHOOK_SECRET,
      rawBody,
      headers: Object.fromEntries(request.headers),
    });
  } catch (err) {
    log.error("invalid signature", err);
    return Response.json(
      { error: "Invalid webhook signature" },
      { status: 401 }
    );
  }

  log.info("event verified", {
    type: event.type,
    orderId: event.data.orderId,
  });

  // Always answer 200 once the signature is valid: any other status makes Zeno Bank retry for hours.
  const order = Database.getOrder(event.data.orderId);
  if (!order || order.status !== "PENDING") {
    log.info("order is not pending, skipping", { orderId: event.data.orderId });
    return Response.json({ received: true });
  }

  if (event.type === "checkout.completed") {
    if (!isPaidInFull(event.data, order)) {
      log.warn("checkout does not match order", {
        checkoutId: event.data.id,
        orderId: order.id,
      });
      return Response.json({ received: true });
    }
    Database.updateOrder(order.id, {
      status: "PAID",
      paidAt: new Date().toISOString(),
    });
    log.success("order marked PAID", { orderId: order.id });
  } else if (event.type === "checkout.expired") {
    Database.updateOrder(order.id, { status: "CANCELLED" });
    log.success("order marked CANCELLED", { orderId: order.id });
  } else {
    log.warn("unhandled event type", { type: event.type });
  }

  return Response.json({ received: true });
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
