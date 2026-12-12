import { after } from "next/server";
import { connectDB } from "@/lib/db";
import Order from "@/models/Order";
import { Counter } from "@/models/Order";
import Coupon from "@/models/Coupon";
import User from "@/models/User";
import GuestUser from "@/models/GuestUser";
import { sendOrderConfirmationEmail, sendNewOrderSellerEmail } from "@/lib/email";
import { sendOrderConfirmedWhatsApp, sendNewOrderSellerWhatsApp } from "@/lib/whatsapp";
import { fetchPayUTransaction } from "@/lib/payu";

/**
 * Shared order confirmation logic used by the PayU success redirect, the
 * webhook and the admin payment check. Call it only once PayU has confirmed the
 * payment. Idempotent: paid and refunded orders are left alone. "failed" orders
 * are accepted because a customer can fail once and then pay.
 */
export async function confirmOrderPayment(
  orderId: string,
  payuTransactionId: string
) {
  await connectDB();

  const now = new Date();
  const unpaid = {
    _id: orderId,
    "payment.status": { $in: ["pending", "failed"] },
  };
  const paid = {
    "payment.status": "paid",
    "payment.transactionId": payuTransactionId,
  };
  const note = `Payment successful via PayU (${payuTransactionId})`;

  // Claim the order atomically: PayU reports most payments twice (redirect +
  // webhook), often at the same moment, and only one report may get through.
  let order = await Order.findOneAndUpdate(
    { ...unpaid, status: "pending" },
    {
      ...paid,
      status: "confirmed",
      $push: { statusHistory: { status: "confirmed", timestamp: now, note } },
    },
    { new: true }
  );

  // Staff may have moved the order on by hand already; keep their status.
  order ??= await Order.findOneAndUpdate(
    unpaid,
    {
      ...paid,
      $push: { statusHistory: { status: "paid", timestamp: now, note } },
    },
    { new: true }
  );

  if (!order) {
    // Either order not found or already processed
    return null;
  }

  // From here the payment is recorded and will not be processed again, so a
  // failing step must not stop the ones after it.

  // Number the invoice only now, so a repeated report leaves no numbering gap.
  try {
    const counter = await Counter.findByIdAndUpdate(
      "invoiceNumber",
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    );
    order =
      (await Order.findByIdAndUpdate(
        orderId,
        {
          "invoice.number": `INV-${now.getFullYear()}-${String(counter.seq).padStart(5, "0")}`,
          "invoice.date": now,
        },
        { new: true }
      )) ?? order;
  } catch (err) {
    console.error("Failed to set invoice number:", orderId, err);
  }

  // Increment coupon usage if applicable
  if (order.pricing.couponCode) {
    try {
      await Coupon.findOneAndUpdate(
        { code: order.pricing.couponCode },
        { $inc: { usedCount: 1 } }
      );
    } catch (err) {
      console.error("Failed to increment coupon usage:", err);
    }
  }

  // Update order metrics on the user/guest record
  const metricsUpdate = {
    $inc: { orderCount: 1, totalSpent: order.pricing.total },
    $set: { lastOrderDate: new Date() },
  };

  try {
    if (order.customer.clerkId) {
      await User.findOneAndUpdate(
        { clerkId: order.customer.clerkId },
        metricsUpdate
      );
    } else if (order.customer.email) {
      await GuestUser.findOneAndUpdate(
        { email: order.customer.email },
        metricsUpdate
      );
    }
  } catch (err) {
    console.error("Failed to update customer order metrics:", err);
  }

  // No "order confirmed" message once the order is already on its way.
  if (order.status !== "confirmed") return order;

  // Dispatch notifications after the HTTP response so they survive Vercel's
  // serverless teardown. `after()` runs even when the route redirects.
  after(async () => {
    console.log("[notify] dispatch", order.orderNumber);

    try {
      await sendOrderConfirmationEmail(order);
    } catch (e) {
      console.error("[notify] customer email failed:", e);
    }

    try {
      await sendOrderConfirmedWhatsApp(order);
    } catch (e) {
      console.error("[notify] customer whatsapp failed:", e);
    }

    try {
      await sendNewOrderSellerWhatsApp(order);
    } catch (e) {
      console.error("[notify] seller whatsapp failed:", e);
    }

    try {
      await sendNewOrderSellerEmail(order);
    } catch (e) {
      console.error("[notify] seller email failed:", e);
    }
  });

  return order;
}

/**
 * Record a failed payment attempt. Only a pending payment can fail, so a late
 * or repeated failure report never undoes a paid order.
 * Returns the order, or null if nothing changed.
 */
export async function markPaymentFailed(orderId: string, note: string) {
  await connectDB();

  return Order.findOneAndUpdate(
    { _id: orderId, "payment.status": "pending" },
    {
      "payment.status": "failed",
      $push: {
        statusHistory: { status: "failed", timestamp: new Date(), note },
      },
    },
    { new: true }
  );
}

export type PaymentSyncResult =
  | "paid"
  | "already_paid"
  | "not_paid"
  | "amount_mismatch"
  | "not_found";

/**
 * Ask PayU whether an unpaid order was really paid and, if so, confirm it
 * exactly as the webhook would have. For orders whose callback never arrived.
 */
export async function syncPaymentFromPayU(
  orderId: string
): Promise<{ result: PaymentSyncResult; payuStatus?: string }> {
  await connectDB();

  const order = await Order.findById(orderId).select("payment pricing").lean();
  if (!order?.payment?.transactionId) return { result: "not_found" };
  if (["paid", "refunded"].includes(order.payment.status)) {
    return { result: "already_paid" };
  }

  const txn = await fetchPayUTransaction(order.payment.transactionId);
  if (txn?.status !== "success") {
    return { result: "not_paid", payuStatus: txn?.status };
  }
  // Written so that a missing or unreadable amount counts as a mismatch.
  const difference = Math.abs(
    parseFloat(txn.transaction_amount) - order.pricing.total
  );
  if (!(difference < 0.01)) {
    console.error("[payu] amount mismatch for order", orderId);
    return { result: "amount_mismatch" };
  }

  const confirmed = await confirmOrderPayment(orderId, txn.mihpayid);
  return { result: confirmed ? "paid" : "already_paid" };
}
