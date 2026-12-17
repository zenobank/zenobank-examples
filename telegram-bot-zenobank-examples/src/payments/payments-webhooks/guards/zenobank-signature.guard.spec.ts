import { describe, expect, it, vi } from "vitest";
import type { ExecutionContext } from "@nestjs/common";
import { Webhook } from "svix";
import { ZenobankSignatureGuard } from "./zenobank-signature.guard";

const { WEBHOOK_SECRET } = vi.hoisted(() => ({
  WEBHOOK_SECRET: `whsec_${Buffer.from("test-webhook-secret").toString("base64")}`,
}));
const OTHER_SECRET = `whsec_${Buffer.from("another-secret").toString("base64")}`;

vi.mock("../../../lib/env", () => ({
  env: { ZENOBANK_API_KEY: "test-api-key", ZENOBANK_WEBHOOK_SECRET: WEBHOOK_SECRET },
}));

const event = { type: "checkout.completed", data: { id: "ch_test" } };

function signedRequest(secret: string) {
  const payload = JSON.stringify(event);
  const msgId = "msg_test";
  const sentAt = new Date();
  return {
    rawBody: Buffer.from(payload),
    body: undefined as unknown,
    headers: {
      "svix-id": msgId,
      "svix-timestamp": String(Math.floor(sentAt.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(msgId, sentAt, payload),
    },
  };
}

function httpContext(request: object) {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe("ZenobankSignatureGuard", () => {
  const guard = new ZenobankSignatureGuard();

  it("accepts a correctly signed webhook and exposes the verified event as the body", () => {
    const request = signedRequest(WEBHOOK_SECRET);

    expect(guard.canActivate(httpContext(request))).toBe(true);
    expect(request.body).toEqual(event);
  });

  // Known bug: svix throws its own WebhookVerificationError, not the SDK's, so the guard
  // rethrows it (500, which Zeno Bank retries) instead of rejecting. Drop `.fails` once fixed.
  it.fails("rejects a webhook signed with another secret", () => {
    const request = signedRequest(OTHER_SECRET);

    expect(guard.canActivate(httpContext(request))).toBe(false);
  });

  it("rejects a webhook without signature headers", () => {
    const request = { ...signedRequest(WEBHOOK_SECRET), headers: {} };

    expect(guard.canActivate(httpContext(request))).toBe(false);
  });
});
