/**
 * Price rules shared by the storefront (what the customer sees) and the server
 * (what the customer is charged). Keep this file free of server imports.
 */

export interface SaleAdjustment {
  adjustmentDirection?: "discount" | "hike";
  discountType: "percentage" | "fixed";
  discountValue: number;
}

/** A variant's own price before any campaign. */
export function effectiveVariantPrice(variant: {
  price: number;
  salePrice?: number | null;
}): number {
  return variant.salePrice != null && variant.salePrice > 0
    ? variant.salePrice
    : variant.price;
}

/**
 * Compute the effective price for a base price given a sale (supports both
 * discount and hike).
 */
export function computeSalePrice(
  basePrice: number,
  sale: SaleAdjustment
): number {
  const direction = sale.adjustmentDirection ?? "discount";
  if (direction === "hike") {
    if (sale.discountType === "percentage") {
      return Math.round(basePrice * (1 + sale.discountValue / 100));
    }
    return Math.round(basePrice + sale.discountValue);
  }
  // discount
  if (sale.discountType === "percentage") {
    return Math.round(basePrice * (1 - sale.discountValue / 100));
  }
  return Math.max(0, basePrice - sale.discountValue);
}

/**
 * Apply the campaign found by applyActiveSale(), if any, to a variant's price.
 */
export function applyCampaign(
  basePrice: number,
  saleInfo: Partial<SaleAdjustment>
): number {
  const { discountType, discountValue, adjustmentDirection } = saleInfo;
  if (!discountType || discountValue == null) return basePrice;
  return computeSalePrice(basePrice, { discountType, discountValue, adjustmentDirection });
}
