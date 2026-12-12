import { NextRequest } from "next/server";
import mongoose from "mongoose";
import {
  requireAdmin,
  handleAuthError,
  notFoundResponse,
  errorResponse,
} from "@/lib/auth";
import { syncPaymentFromPayU } from "@/lib/order-confirmation";

/** Ask PayU for the payment state of an unpaid order and confirm it if paid. */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAdmin();
  } catch (err) {
    return handleAuthError(err);
  }

  try {
    const { id } = await params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return notFoundResponse("Invalid order ID");
    }

    return Response.json(await syncPaymentFromPayU(id));
  } catch (err) {
    console.error("POST /api/admin/orders/[id]/check-payment error:", err);
    return errorResponse("Could not check the payment with PayU");
  }
}
