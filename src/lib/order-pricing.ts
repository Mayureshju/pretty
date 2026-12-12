import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import Product, { IProduct } from "@/models/Product";
import DeliveryCity, { IDeliveryCity } from "@/models/DeliveryCity";
import type { ISale } from "@/models/Sale";
import { validateCoupon } from "@/lib/coupon-validation";
import { applyCampaign, effectiveVariantPrice } from "@/lib/pricing";
import { applyActiveSale, getActiveSales } from "@/lib/sale-utils";

/** The order cannot be priced; the message is meant for the customer. */
export class OrderPricingError extends Error {}

export interface OrderQuote {
  items: {
    productId: string;
    name: string;
    variant: string;
    quantity: number;
    price: number;
    total: number;
  }[];
  subtotal: number;
  /** The city's rule, so checkout can keep recalculating with it. */
  delivery: { deliveryCharge: number; freeDeliveryAbove: number | null };
  deliveryCharge: number;
  discount: number;
  couponCode: string;
  total: number;
}

/** The price the storefront shows for this product. Null: no such variant. */
function getUnitPrice(
  product: IProduct,
  variantLabel: string,
  activeSales: ISale[]
): number | null {
  const saleInfo = applyActiveSale(
    {
      pricing: product.pricing,
      categories: (product.categories ?? []).map(String),
      isAddon: product.isAddon,
    },
    activeSales
  );
  if (!variantLabel && !product.variants?.length) return saleInfo.effectivePrice;

  // The wishlist adds a product without choosing a variant. Its currentPrice is
  // that of the cheapest one, which the product page also selects first.
  let price = product.pricing.currentPrice;
  if (variantLabel) {
    const variant = product.variants?.find((v) => v.label === variantLabel);
    if (!variant) return null;
    price = effectiveVariantPrice(variant);
  }
  return applyCampaign(price, saleInfo);
}

/**
 * Work out what an order costs from the store's own data. The browser only says
 * which products, how many, where to and which coupon.
 */
export async function priceOrder(request: {
  items: unknown;
  pincode: unknown;
  couponCode?: unknown;
}): Promise<OrderQuote> {
  await connectDB();

  const lines = (Array.isArray(request.items) ? request.items : []).map(
    (item) => ({
      productId: typeof item?.productId === "string" ? item.productId : "",
      variant: typeof item?.variant === "string" ? item.variant : "",
      quantity: item?.quantity,
      label: typeof item?.name === "string" && item.name ? item.name : "An item",
    })
  );
  if (lines.length === 0) throw new OrderPricingError("Your cart is empty");

  const ids = lines
    .map((line) => line.productId)
    .filter((id) => mongoose.isObjectIdOrHexString(id));
  const [products, activeSales] = await Promise.all([
    Product.find({ _id: { $in: ids }, isActive: true })
      .select("name pricing variants categories isAddon")
      .lean<IProduct[]>(),
    getActiveSales(),
  ]);

  const items = lines.map(({ productId, variant, quantity, label }) => {
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new OrderPricingError(`Invalid quantity for ${label}`);
    }
    const product = products.find((p) => String(p._id) === productId);
    const price = product ? getUnitPrice(product, variant, activeSales) : null;
    if (!product || price === null) {
      throw new OrderPricingError(
        `${label}${variant ? ` (${variant})` : ""} is no longer available. Please remove it from your cart.`
      );
    }
    return {
      productId,
      name: product.name,
      variant,
      quantity: quantity as number,
      price,
      total: price * quantity,
    };
  });
  const subtotal = items.reduce((sum, item) => sum + item.total, 0);

  const city = await DeliveryCity.findOne({
    isActive: true,
    "pincodes.code": String(request.pincode ?? ""),
  }).lean<IDeliveryCity>();
  if (!city) {
    throw new OrderPricingError("Delivery not available for this pincode");
  }
  const freeDeliveryAbove = city.freeDeliveryAbove || null;
  const deliveryCharge =
    freeDeliveryAbove && subtotal >= freeDeliveryAbove ? 0 : city.baseCharge;

  const coupon =
    typeof request.couponCode === "string" && request.couponCode
      ? await validateCoupon(request.couponCode, subtotal)
      : null;
  const discount = coupon?.valid ? coupon.discount : 0;

  return {
    items,
    subtotal,
    delivery: { deliveryCharge: city.baseCharge, freeDeliveryAbove },
    deliveryCharge,
    discount,
    couponCode: (coupon?.valid && coupon.couponCode) || "",
    total: subtotal + deliveryCharge - discount,
  };
}
