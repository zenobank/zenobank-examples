import { Payment, Prisma } from "@prisma/client";
import { WebhookEvent as ZenobankWebhookEvent } from "@zenobank/sdk";

type Checkout = ZenobankWebhookEvent["data"];

// Never trust the event alone: the checkout must match the payment we created, and be fully paid.
export function isPaidInFull(
  checkout: Checkout,
  payment: Pick<Payment, "amount" | "currency">
): boolean {
  const priceAmount = new Prisma.Decimal(checkout.priceAmount);
  return (
    checkout.status === "COMPLETED" &&
    checkout.priceCurrency === payment.currency &&
    priceAmount.equals(payment.amount) &&
    new Prisma.Decimal(checkout.paidAmount).gte(priceAmount)
  );
}
