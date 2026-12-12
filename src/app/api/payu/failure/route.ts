import { NextRequest, NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { verifyPayUResponse } from "@/lib/payu";
import { markPaymentFailed } from "@/lib/order-confirmation";
import { sendOrderFailedWhatsApp } from "@/lib/whatsapp";

export async function POST(request: NextRequest) {
  try {
    await connectDB();

    const formData = await request.formData();
    const params: Record<string, string> = {};
    formData.forEach((value, key) => {
      params[key] = value.toString();
    });
    const orderId = params.udf1;

    // Anyone can post to this URL, so only act on a response PayU signed.
    if (!verifyPayUResponse(params)) {
      console.error("[payu] failure callback with invalid hash", orderId);
    } else if (orderId && params.status === "failure") {
      const failedOrder = await markPaymentFailed(
        orderId,
        "Payment failed or cancelled by user"
      );

      if (failedOrder) {
        sendOrderFailedWhatsApp(failedOrder).catch(() => {});
      }
    }

    return NextResponse.redirect(
      new URL("/checkout/?error=payment_failed", request.url),
      303
    );
  } catch (err) {
    console.error("PayU failure callback error:", err);
    return NextResponse.redirect(
      new URL("/checkout/?error=server_error", request.url),
      303
    );
  }
}
