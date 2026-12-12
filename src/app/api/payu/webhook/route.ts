import { NextRequest } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import Order from "@/models/Order";
import { verifyPayUResponse } from "@/lib/payu";
import { confirmOrderPayment, markPaymentFailed } from "@/lib/order-confirmation";
import { sendOrderFailedWhatsApp } from "@/lib/whatsapp";

/**
 * PayU server-to-server notification. This is what confirms an order when the
 * customer closes the browser after paying.
 *
 * Set the URL in PayU Dashboard > Developers > Webhooks WITH the trailing
 * slash (/api/payu/webhook/); without it the site answers with a redirect.
 * PayU retries on anything but HTTP 200.
 */
export async function POST(request: NextRequest) {
  try {
    await connectDB();

    const formData = await request.formData();
    const params: Record<string, string> = {};
    formData.forEach((value, key) => {
      params[key] = value.toString();
    });

    // Verify PayU hash
    const isValid = verifyPayUResponse(params);
    if (!isValid) {
      return Response.json({ error: "Invalid hash" }, { status: 400 });
    }

    const orderId = params.udf1;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      // Genuine PayU payment, but not from this checkout (e.g. a payment link).
      return Response.json({ status: "ignored" });
    }

    if (params.status === "success") {
      const order = await confirmOrderPayment(
        orderId,
        params.mihpayid || params.txnid
      );

      if (!order) {
        // Already processed or not found
        const existing = await Order.findById(orderId).lean();
        if (existing) {
          return Response.json({ status: "already_processed" });
        }
        console.error(
          `[payu] payment ${params.mihpayid} received for missing order ${orderId}`
        );
        return Response.json({ status: "order_not_found" });
      }

      return Response.json({ status: "ok", orderNumber: order.orderNumber });
    } else if (params.status === "failure") {
      const failedOrder = await markPaymentFailed(
        orderId,
        `Payment failed (webhook): ${params.error_Message || "Unknown"}`
      );

      if (failedOrder) {
        sendOrderFailedWhatsApp(failedOrder).catch(() => {});
      }

      return Response.json({ status: "failed" });
    }

    // e.g. "pending": the bank has not settled yet, PayU reports again later.
    return Response.json({ status: "ignored" });
  } catch (err) {
    console.error("PayU webhook error:", err);
    return Response.json({ error: "Server error" }, { status: 500 });
  }
}
