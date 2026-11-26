import "server-only";

import Razorpay from "razorpay";
import crypto from "crypto";

/**
 * Razorpay integration for Bangles by Beauty.
 *
 * All methods here run on the server only. The Razorpay Key Secret and webhook
 * secret are never exposed to the browser.
 */

export interface RazorpayOrderInput {
  amountPaise: number;
  currency?: string;
  receipt: string;
  notes?: Record<string, string>;
}

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
  receipt: string | null;
}

let client: Razorpay | null = null;

/**
 * Reads a credential from the environment and trims surrounding whitespace.
 * A stray newline or space in a Vercel environment variable otherwise breaks
 * the HTTP Basic header and Razorpay responds with 401.
 */
function credential(...names: string[]): string | null {
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

export function getRazorpayKeyId(): string | null {
  return credential("RAZORPAY_KEY_ID", "NEXT_PUBLIC_RAZORPAY_KEY_ID");
}

export function getRazorpayKeySecret(): string | null {
  return credential("RAZORPAY_KEY_SECRET");
}

export function getRazorpayClient(): Razorpay {
  if (client) return client;
  const keyId = getRazorpayKeyId();
  const keySecret = getRazorpayKeySecret();
  if (!keyId || !keySecret) {
    throw new Error(
      "Razorpay is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET on the server.",
    );
  }
  client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return client;
}

export function isRazorpayConfigured(): boolean {
  return Boolean(getRazorpayKeyId() && getRazorpayKeySecret());
}

export interface CreateOrderResult extends RazorpayOrder {
  keyId: string | null;
}

export async function createRazorpayOrder(input: RazorpayOrderInput): Promise<CreateOrderResult> {
  const keyId = getRazorpayKeyId();
  const keySecret = getRazorpayKeySecret();
  if (!keyId || !keySecret) {
    throw new Error("Razorpay credentials are not configured.");
  }
  if (!Number.isInteger(input.amountPaise) || input.amountPaise < 100) {
    throw new Error(`Invalid Razorpay order amount: ${input.amountPaise}.`);
  }

  const currency = input.currency ?? "INR";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);

  let response: Response;
  try {
    response = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: input.amountPaise,
        currency,
        receipt: input.receipt.slice(0, 40),
        notes: input.notes,
      }),
      signal: controller.signal,
      cache: "no-store",
    });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Razorpay timed out.");
    }
    throw new Error("Razorpay could not be reached.");
  } finally {
    clearTimeout(timeout);
  }

  const body = await response.json().catch(() => null) as
    | { id?: string; amount?: number; currency?: string; status?: string; receipt?: string }
    | { error?: { code?: string; description?: string } }
    | null;

  if (!response.ok) {
    const providerError = body && "error" in body ? body.error : null;
    throw new Error(
      providerError?.description
        ? `Razorpay rejected the order: ${providerError.description}`
        : `Razorpay rejected the order (${response.status}).`,
    );
  }

  if (!body || !("id" in body) || !body.id) {
    throw new Error("Razorpay returned an invalid order.");
  }
  const order = body as { id: string; amount: number; currency: string; status: string; receipt: string | null };
  return {
    id: order.id,
    amount: Number(order.amount),
    currency: order.currency,
    status: order.status ?? "created",
    receipt: order.receipt ?? null,
    keyId,
  };
}

export interface VerifyPaymentInput {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

/**
 * Verifies a Razorpay Checkout payment signature using HMAC-SHA256 over
 * `${razorpay_order_id}|${razorpay_payment_id}` with the key secret.
 */
export function verifyPaymentSignature(input: VerifyPaymentInput): boolean {
  const keySecret = getRazorpayKeySecret();
  if (!keySecret) return false;
  try {
    const body = `${input.razorpay_order_id}|${input.razorpay_payment_id}`;
    const expected = crypto
      .createHmac("sha256", keySecret)
      .update(body)
      .digest("hex");
    const provided = Buffer.from(input.razorpay_signature, "hex");
    const expectedBuffer = Buffer.from(expected, "hex");
    if (provided.length !== expectedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, provided);
  } catch {
    return false;
  }
}

export function verifyWebhookSignature(
  body: string | Buffer,
  signature: string,
): boolean {
  const secret = credential("RAZORPAY_WEBHOOK_SECRET");
  if (!secret) return false;
  try {
    const expected = crypto
      .createHmac("sha256", secret)
      .update(body)
      .digest("hex");
    const expectedBuffer = Buffer.from(expected, "hex");
    const provided = Buffer.from(signature, "hex");
    if (provided.length !== expectedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, provided);
  } catch {
    return false;
  }
}

export interface PaymentEvent {
  event_id: string;
  event: string;
  payload: unknown;
}
