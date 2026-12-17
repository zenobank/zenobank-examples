import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Payment,
  PaymentStatus,
  Prisma,
  SubscriptionPlan,
} from "@prisma/client";
import type { WebhookEvent } from "@zenobank/sdk";
import { PrismaService } from "../../prisma/prisma.service";
import { SubscriptionsService } from "../../subscriptions/subscriptions.service";
import { BotService } from "../../bot/bot.service";
import { PaymentsWebhooksService } from "./payments-webhooks.service";

vi.mock("../../lib/env", () => ({ env: { GROUP_CHAT_ID: "-100123" } }));

class InMemoryPayments {
  private readonly payments = new Map<string, Payment>();

  insert(payment: Payment) {
    this.payments.set(payment.id, { ...payment });
  }

  statusOf(id: string) {
    return this.payments.get(id)?.status;
  }

  // Returns a copy, like a real query: concurrent deliveries each see their own snapshot.
  async findByCheckoutId(checkoutId: string) {
    const payment = [...this.payments.values()].find(
      (p) => p.checkoutId === checkoutId
    );
    return payment ? { ...payment } : null;
  }

  async updateMany({
    where,
    data,
  }: {
    where: { id: string; status: PaymentStatus };
    data: Partial<Payment>;
  }) {
    const payment = this.payments.get(where.id);
    if (!payment || payment.status !== where.status) return { count: 0 };
    Object.assign(payment, data);
    return { count: 1 };
  }
}

const pendingPayment: Payment = {
  id: "pay_1",
  subscriptionId: 1,
  plan: SubscriptionPlan.MONTHLY,
  amount: new Prisma.Decimal(69),
  currency: "USD",
  status: PaymentStatus.PENDING,
  checkoutId: "ch_test",
  createdAt: new Date(),
  updatedAt: new Date(),
};

function checkoutEvent(
  type: WebhookEvent["type"],
  overrides: Partial<WebhookEvent["data"]> = {}
): WebhookEvent {
  return {
    type,
    data: {
      id: pendingPayment.checkoutId,
      orderId: "order_1",
      priceCurrency: "USD",
      priceAmount: "69.00",
      paidAmount: type === "checkout.completed" ? "69.00" : "0",
      status: type === "checkout.completed" ? "COMPLETED" : "EXPIRED",
      expiresAt: null,
      checkoutUrl: "https://pay.zenobank.io/ch_test",
      createdAt: new Date().toISOString(),
      successRedirectUrl: null,
      ...overrides,
    },
  };
}

describe("PaymentsWebhooksService", () => {
  let payments: InMemoryPayments;
  let extendSubscription: ReturnType<typeof vi.fn>;
  let service: PaymentsWebhooksService;

  beforeEach(() => {
    payments = new InMemoryPayments();
    payments.insert(pendingPayment);
    extendSubscription = vi.fn().mockResolvedValue({
      endDate: new Date("2027-01-31"),
      user: { telegramId: BigInt(42) },
    });
    const db = { payment: payments } as unknown as PrismaService;
    const subscriptions = {
      findPaymentByCheckoutId: (checkoutId: string) =>
        payments.findByCheckoutId(checkoutId),
      extendSubscription,
    } as unknown as SubscriptionsService;
    const bot = {
      isGroupMember: vi.fn().mockResolvedValue(true),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      createInviteLink: vi.fn(),
    } as unknown as BotService;
    service = new PaymentsWebhooksService(db, subscriptions, bot);
  });

  it("completes the payment and extends the subscription when the checkout matches", async () => {
    await service.handleWebhook(checkoutEvent("checkout.completed"));

    expect(payments.statusOf(pendingPayment.id)).toBe(PaymentStatus.COMPLETED);
    expect(extendSubscription).toHaveBeenCalledOnce();
  });

  it("extends the subscription only once for concurrent duplicate deliveries", async () => {
    const event = checkoutEvent("checkout.completed");

    await Promise.all([
      service.handleWebhook(event),
      service.handleWebhook(event),
      service.handleWebhook(event),
    ]);

    expect(extendSubscription).toHaveBeenCalledOnce();
    expect(payments.statusOf(pendingPayment.id)).toBe(PaymentStatus.COMPLETED);
  });

  it.each([
    ["a different amount", { priceAmount: "1.00", paidAmount: "1.00" }],
    ["a different currency", { priceCurrency: "EUR" }],
    ["an underpayment", { paidAmount: "68.99" }],
  ])(
    "does not extend the subscription when the checkout has %s",
    async (_, overrides) => {
      await service.handleWebhook(checkoutEvent("checkout.completed", overrides));

      expect(extendSubscription).not.toHaveBeenCalled();
      expect(payments.statusOf(pendingPayment.id)).toBe(PaymentStatus.PENDING);
    }
  );

  it("cancels a pending payment when its checkout expires", async () => {
    await service.handleWebhook(checkoutEvent("checkout.expired"));

    expect(payments.statusOf(pendingPayment.id)).toBe(PaymentStatus.CANCELLED);
  });

  it("keeps a completed payment COMPLETED when a stale expired webhook arrives", async () => {
    await service.handleWebhook(checkoutEvent("checkout.completed"));
    await service.handleWebhook(checkoutEvent("checkout.expired"));

    expect(payments.statusOf(pendingPayment.id)).toBe(PaymentStatus.COMPLETED);
  });

  it("ignores a webhook for an unknown checkout", async () => {
    await expect(
      service.handleWebhook(checkoutEvent("checkout.completed", { id: "ch_unknown" }))
    ).resolves.toBeUndefined();

    expect(extendSubscription).not.toHaveBeenCalled();
  });
});
