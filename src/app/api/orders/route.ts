import { NextRequest } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import { auth } from "@clerk/nextjs/server";
import Order from "@/models/Order";
import DeliveryCity from "@/models/DeliveryCity";
import GlobalSettings from "@/models/GlobalSettings";
import { generateTxnId, getPayUFormData } from "@/lib/payu";
import { OrderPricingError, priceOrder } from "@/lib/order-pricing";
import { normalizeDeliverySlot } from "@/lib/format-delivery-date";

function toDateKey(d: Date | string): string {
  return new Date(d).toISOString().split("T")[0];
}

export async function POST(request: NextRequest) {
  try {
    await connectDB();

    // Optional auth (guest checkout allowed)
    let clerkId = null;
    try {
      const { userId } = await auth();
      clerkId = userId;
    } catch {}

    const body = await request.json();

    // Validate required fields
    if (
      !body.customer?.name ||
      !body.customer?.email ||
      !Array.isArray(body.items) ||
      !body.items.length
    ) {
      return Response.json(
        { error: "Missing required fields" },
        { status: 400 }
      );
    }

    // "|" separates the fields in PayU's payment hash, so it must not be in them.
    if (`${body.customer.name}${body.customer.email}`.includes("|")) {
      return Response.json(
        { error: 'Name and email cannot contain "|"' },
        { status: 400 }
      );
    }

    // Reject blocked delivery dates (global + city)
    const slot = typeof body.deliverySlot === "string" ? body.deliverySlot.trim() : "";
    const deliverySlot = slot ? normalizeDeliverySlot(slot) : "";
    if (deliverySlot) {
      const slotKey = deliverySlot;
      const globalSettings = await GlobalSettings.findOne({ key: "global" }).lean();
      const globalBlocked = (globalSettings?.blockedDeliveryDates || []).map(toDateKey);

      let cityBlocked: string[] = [];
      const pincode = body.shipping?.pincode;
      if (pincode) {
        const deliveryCity = await DeliveryCity.findOne({
          isActive: true,
          "pincodes.code": String(pincode),
        })
          .select("blockedDates")
          .lean();
        cityBlocked = (deliveryCity?.blockedDates || []).map(toDateKey);
      }

      if ([...globalBlocked, ...cityBlocked].includes(slotKey)) {
        return Response.json(
          { error: "Selected delivery date is not available. Please choose another date." },
          { status: 400 }
        );
      }
    }

    // Price the order from our own data; never trust amounts from the browser.
    const quote = await priceOrder({
      items: body.items,
      pincode: body.shipping?.pincode,
      couponCode: body.couponCode,
    });

    // Charge only what the customer saw. Prices can change while a product sits
    // in a cart, so return the new ones and let the customer decide again.
    const shownTotal =
      body.items.reduce(
        (sum: number, item: { price: number; quantity: number }) =>
          sum + item.price * item.quantity,
        0
      ) +
      (body.deliveryCharge || 0) -
      (body.discount || 0);
    if (!(Math.abs(shownTotal - quote.total) < 0.01)) {
      return Response.json(
        {
          error:
            "Your order total has changed. Please check the new total and pay again.",
          quote,
        },
        { status: 409 }
      );
    }

    // Generate transaction ID
    const txnid = generateTxnId();

    // Create order with pending status
    const order = new Order({
      customer: {
        name: body.customer.name,
        email: body.customer.email,
        phone: body.customer.phone || "",
        clerkId,
      },
      items: quote.items.map((item) => ({
        product: new mongoose.Types.ObjectId(item.productId),
        productName: item.name,
        variant: item.variant,
        quantity: item.quantity,
        price: item.price,
        total: item.total,
      })),
      shipping: {
        address: body.shipping?.address,
        city: body.shipping?.city,
        state: body.shipping?.state,
        pincode: body.shipping?.pincode,
        method: body.shipping?.method,
        receiverName: body.shipping?.receiverName?.trim() || "",
        receiverPhone: body.shipping?.receiverPhone?.trim() || "",
      },
      deliveryCharge: quote.deliveryCharge,
      deliverySlot,
      floristInstruction: (body.floristInstruction?.trim() || "").slice(0, 250),
      messageOnCard: (body.messageOnCard?.trim() || "").slice(0, 500),
      pricing: {
        subtotal: quote.subtotal,
        discount: quote.discount,
        couponCode: quote.couponCode,
        tax: 0,
        shipping: quote.deliveryCharge,
        total: quote.total,
      },
      payment: {
        method: "PayU",
        status: "pending",
        transactionId: txnid,
      },
      status: "pending",
      statusHistory: [
        {
          status: "pending",
          timestamp: new Date(),
          note: "Order created, payment pending",
        },
      ],
    });

    await order.save();

    // Generate PayU form data
    const payuData = getPayUFormData({
      txnid,
      amount: quote.total.toFixed(2),
      productinfo: `Pretty Petals Order`,
      firstname: body.customer.name.split(" ")[0],
      email: body.customer.email,
      phone: body.customer.phone,
      udf1: order._id.toString(),
    });

    return Response.json({
      orderId: order._id,
      orderNumber: order.orderNumber,
      payuData,
    });
  } catch (err) {
    if (err instanceof OrderPricingError) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    console.error("POST /api/orders error:", err);
    return Response.json(
      { error: "Failed to create order" },
      { status: 500 }
    );
  }
}
