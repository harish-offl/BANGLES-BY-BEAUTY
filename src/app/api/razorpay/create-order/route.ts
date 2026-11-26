import { NextResponse } from "next/server";

import { clientKey, rateLimit } from "@/lib/api/rate-limit";
import { validateCartItems } from "@/lib/cart/validate";
import { getCatalog } from "@/lib/data";
import { createRazorpayOrder, getRazorpayKeyId, isRazorpayConfigured } from "@/lib/razorpay/client";
import { getShippingFee } from "@/lib/site";
import { getCustomerIdentity } from "@/lib/auth/auth-utils";
import { enquirySchema } from "@/lib/validation/enquiry";
import type { Order } from "@/types";

export const dynamic = "force-dynamic";

interface OrderCustomer {
  name: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  pincode: string | null;
  state: string | null;
}

interface CreateOrderBody {
  items: unknown;
  customer?: Partial<OrderCustomer> | null;
  note?: string | null;
}

function buildVariantLabel(line: { variantLabel: string | null; size: string | null; colour: string | null }): string | null {
  const parts = [line.variantLabel, line.size ? `Size: ${line.size}` : null, line.colour ? `Colour: ${line.colour}` : null].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

export async function POST(request: Request) {
  try {
    return await handleCreateOrder(request);
  } catch (err) {
    console.error("Unexpected checkout error:", err instanceof Error ? err.message : err);
    return NextResponse.json(
      { error: "Could not process your order. Please try again." },
      { status: 500 },
    );
  }
}

async function handleCreateOrder(request: Request) {
  if (!isRazorpayConfigured()) {
    return NextResponse.json(
      { error: "Online payments are not configured yet. Please contact us." },
      { status: 503 },
    );
  }

  const limit = rateLimit(`razorpay-create-order:${clientKey(request)}`, 15, 60_000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again in a moment." },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
    );
  }

  const customerIdentity = await getCustomerIdentity();

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const parsed = enquirySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid cart payload.", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  const result = await validateCartItems(parsed.data.items);
  const purchasable = result.purchasable;
  if (purchasable.length === 0) {
    return NextResponse.json(
      { error: "None of the items in your bag are currently available.", issues: result.issues },
      { status: 409 },
    );
  }

  const catalog = getCatalog();
  const settings = await catalog.getSettings();
  const bodyTyped = body as CreateOrderBody;
  const customer = bodyTyped.customer ?? {};

  const customerName = typeof customer.name === "string" ? customer.name.trim() || null : null;
  const customerEmail = typeof customer.email === "string" ? customer.email.trim() || null : null;
  const customerPhone =
    typeof customer.phone === "string" ? customer.phone.trim() || null : null;
  const shippingAddress =
    typeof customer.address === "string" ? customer.address.trim() || null : null;
  const customerPincode =
    typeof customer.pincode === "string" ? customer.pincode.trim() || null : null;
  const customerState =
    typeof customer.state === "string" ? customer.state.trim() || null : null;

  if (!customerName || !customerPhone || !shippingAddress || !customerPincode) {
    return NextResponse.json(
      { error: "Name, phone, delivery address and PIN code are required." },
      { status: 400 },
    );
  }
  if (!/^[6-9]\d{9}$/.test(customerPhone.replace(/\D/g, "").slice(-10))) {
    return NextResponse.json(
      { error: "Enter a valid 10-digit Indian mobile number." },
      { status: 400 },
    );
  }
  if (!/^\d{6}$/.test(customerPincode)) {
    return NextResponse.json(
      { error: "Enter a valid 6-digit PIN code." },
      { status: 400 },
    );
  }
  if (customerEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
    return NextResponse.json(
      { error: "Enter a valid email address." },
      { status: 400 },
    );
  }

  // Subtotal from authoritative server-side prices (never trust client totals).
  const subtotal = result.subtotal; // rupees, 2 dp
  const subtotalPaise = Math.round(subtotal * 100);
  const shippingFeeRupees = getShippingFee(
    subtotal,
    settings.free_shipping_threshold,
    settings,
    customerState === "Tamil Nadu",
  );

  const shippingFeePaise = Math.round(shippingFeeRupees * 100);
  const discountPaise = 0;
  const totalPaise = subtotalPaise - discountPaise + shippingFeePaise;
  if (totalPaise <= 0) {
    return NextResponse.json({ error: "Order total must be greater than zero." }, { status: 400 });
  }

  // 1. Internal order record (pending payment). Persistence goes through the
  // catalogue driver so local development and Supabase behave identically.
  const idempotencyKey = parsed.data.idempotencyKey ?? null;
  const orderItems = purchasable.map((line) => ({
    productId: line.productId,
    productName: line.name,
    variant: buildVariantLabel(line),
    variantId: line.variantId,
    colour: line.colour,
    size: line.size,
    quantity: line.quantity,
    unitPrice: line.unitPrice ?? 0,
  }));

  let order: Order;
  const existingOrder = idempotencyKey
    ? await catalog.findOrderByIdempotencyKey(idempotencyKey)
    : null;

  if (existingOrder) {
    order = existingOrder;
  } else {
    try {
      order = await catalog.createOrder({
        customerId: customerIdentity?.userId ?? null,
        idempotencyKey,
        customerName,
        customerEmail,
        customerPhone,
        customerAddress: shippingAddress,
        customerPincode,
        customerState,
        notes: parsed.data.note ?? null,
        currency: settings.currency,
        subtotal,
        items: orderItems,
      });
    } catch (err) {
      console.error("Order creation error:", err instanceof Error ? err.message : err);
      return NextResponse.json(
        { error: "Could not create your order." },
        { status: 500 },
      );
    }
  }

  // The same checkout attempt already completed: send the customer to the
  // confirmation page instead of charging them a second time.
  if (order.payment_status === "paid") {
    return NextResponse.json(
      {
        alreadyPaid: true,
        orderId: order.id,
        orderNumber: order.order_number,
        razorpayOrderId: order.razorpay_order_id ?? null,
        amount: totalPaise,
        currency: "INR",
        keyId: getRazorpayKeyId(),
        internalOrderId: order.id,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // 2. Razorpay order (server-side). Reuse an existing Razorpay order for the
  // same internal order so a retry never creates a duplicate charge.
  let razorpayOrder: { id: string; amount: number; currency: string };
  if (order.razorpay_order_id) {
    razorpayOrder = {
      id: order.razorpay_order_id,
      amount: totalPaise,
      currency: "INR",
    };
  } else {
    try {
      razorpayOrder = await createRazorpayOrder({
        amountPaise: totalPaise,
        currency: "INR",
        receipt: order.order_number,
        notes: {
          internal_order_id: order.id,
          customer_name: customerName ?? "",
          customer_phone: customerPhone ?? "",
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Razorpay order creation failed";
      console.error("Razorpay order creation error:", message);
      try {
        await catalog.markPaymentFailed(order.id);
      } catch (markError) {
        console.error(
          "Could not mark order as payment failed:",
          markError instanceof Error ? markError.message : markError,
        );
      }
      return NextResponse.json(
        {
          error: "Payment could not be started. Please try again in a moment.",
          details: process.env.NODE_ENV === "development" ? message : undefined,
        },
        { status: 502 },
      );
    }

    // 3. Attach payment details to the internal order.
    try {
      await catalog.attachPaymentDetails(order.id, {
        razorpayOrderId: razorpayOrder.id,
        customerEmail,
        shippingAddress,
        shippingPincode: customerPincode,
        shippingFeePaise,
        discountPaise,
        totalAmount: totalPaise / 100,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not save payment details";
      console.error("Save payment details error:", message);
      return NextResponse.json(
        {
          error: "Could not save payment details. Please try again.",
          details: process.env.NODE_ENV === "development" ? message : undefined,
        },
        { status: 500 },
      );
    }
  }

  return NextResponse.json(
    {
      razorpayOrderId: razorpayOrder.id,
      amount: razorpayOrder.amount,
      currency: razorpayOrder.currency,
      keyId: getRazorpayKeyId(),
      orderNumber: order.order_number,
      internalOrderId: order.id,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
