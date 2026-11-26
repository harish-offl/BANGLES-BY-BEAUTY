import { NextResponse } from "next/server";

import { clientKey, rateLimit } from "@/lib/api/rate-limit";
import { recordPaymentEvent } from "@/lib/razorpay/store";
import { decrementOrderStock } from "@/lib/orders/stock";
import { verifyPaymentSignature } from "@/lib/razorpay/client";
import { getServiceRoleClient } from "@/lib/supabase/service-role";
import { getCatalog } from "@/lib/data";
import { z } from "zod";

export const dynamic = "force-dynamic";

const verifySchema = z.object({
  razorpay_order_id: z.string().min(1),
  razorpay_payment_id: z.string().min(1),
  razorpay_signature: z.string().min(1),
});

export async function POST(request: Request) {
  const limit = rateLimit(`razorpay-verify:${clientKey(request)}`, 15, 60_000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again in a moment." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const parsed = verifySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Missing payment details." }, { status: 400 });
  }

  if (!verifyPaymentSignature(parsed.data)) {
    return NextResponse.json({ error: "Payment signature could not be verified." }, { status: 400 });
  }

  try {
    // Resolve the internal order through the catalogue driver so the same code
    // works against Supabase in production and the local JSON store in dev.
    const catalog = getCatalog();
    const existing = await catalog.getOrderByRazorpayOrderId(
      parsed.data.razorpay_order_id,
    );
    if (!existing) {
      return NextResponse.json(
        { error: "Order not found for this payment." },
        { status: 404 },
      );
    }

    const alreadyPaid = existing.payment_status === "paid";
    const updated = alreadyPaid
      ? existing
      : await catalog.confirmPayment({
          razorpayOrderId: parsed.data.razorpay_order_id,
          razorpayPaymentId: parsed.data.razorpay_payment_id,
        });
    if (!updated) {
      return NextResponse.json(
        { error: "Order not found or already processed." },
        { status: 404 },
      );
    }

    // Stock and audit records are Supabase-only concerns; the local driver has
    // no inventory ledger. Both operations are idempotent server-side.
    let stockUpdated: boolean | null = null;
    if (catalog.mode === "supabase") {
      const supabase = getServiceRoleClient();
      const { data: existingEvent } = await supabase
        .from("payment_events")
        .select("id")
        .eq("event_id", `verify:${parsed.data.razorpay_payment_id}`)
        .maybeSingle();

      if (!existingEvent) {
        const stock = await decrementOrderStock(updated.id);
        stockUpdated = stock.ok;
        await recordPaymentEvent({
          event_id: `verify:${parsed.data.razorpay_payment_id}`,
          event_type: "payment.verified",
          internal_order_id: updated.id,
          processing_status: "processed",
        });
      }
    }

    return NextResponse.json({
      orderId: updated.id,
      order_number: updated.order_number,
      status: updated.payment_status,
      total_amount: updated.total_amount,
      currency: updated.currency,
      stockUpdated,
      recovered: alreadyPaid,
    });
  } catch (err) {
    console.error("Payment verification error:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Payment verification failed. Please contact us." },
      { status: 500 },
    );
  }
}
