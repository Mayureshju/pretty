import {
  getMerchantFeedConfig,
  type MerchantAvailability,
  type MerchantFeedConfig,
  type MerchantPrice,
  type MerchantProductInput,
} from "@/lib/google-merchant";

const AVAILABILITY: Record<MerchantAvailability, string> = {
  IN_STOCK: "in_stock",
  OUT_OF_STOCK: "out_of_stock",
  BACKORDER: "backorder",
};

export function toMerchantRssXml(
  offers: MerchantProductInput[],
  config: MerchantFeedConfig = getMerchantFeedConfig()
): string {
  const items = offers.map((offer) => renderItem(offer)).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
<title>${escapeXml(config.brand)}</title>
<link>${escapeXml(`${config.baseUrl}/`)}</link>
<description>${escapeXml(`${config.brand} products`)}</description>
${items}
</channel>
</rss>
`;
}

function renderItem(offer: MerchantProductInput): string {
  const attrs = offer.productAttributes;
  const lines = [
    `    <g:id>${escapeXml(offer.offerId)}</g:id>`,
    `    <title>${escapeXml(attrs.title)}</title>`,
    `    <description>${escapeXml(attrs.description)}</description>`,
    `    <link>${escapeXml(attrs.link)}</link>`,
    `    <g:image_link>${escapeXml(attrs.imageLink)}</g:image_link>`,
  ];

  for (const image of attrs.additionalImageLinks ?? []) {
    if (image) lines.push(`    <g:additional_image_link>${escapeXml(image)}</g:additional_image_link>`);
  }

  lines.push(
    `    <g:availability>${AVAILABILITY[attrs.availability]}</g:availability>`,
    `    <g:price>${escapeXml(formatPrice(attrs.price))}</g:price>`
  );

  if (attrs.salePrice) {
    lines.push(`    <g:sale_price>${escapeXml(formatPrice(attrs.salePrice))}</g:sale_price>`);
  }

  lines.push(
    `    <g:condition>new</g:condition>`,
    `    <g:brand>${escapeXml(attrs.brand)}</g:brand>`,
    `    <g:mpn>${escapeXml(attrs.mpn)}</g:mpn>`,
    `    <g:google_product_category>${escapeXml(attrs.googleProductCategory)}</g:google_product_category>`
  );

  for (const productType of attrs.productTypes ?? []) {
    if (productType) lines.push(`    <g:product_type>${escapeXml(productType)}</g:product_type>`);
  }

  if (attrs.itemGroupId) {
    lines.push(`    <g:item_group_id>${escapeXml(attrs.itemGroupId)}</g:item_group_id>`);
  }

  return `  <item>\n${lines.join("\n")}\n  </item>`;
}

function formatPrice(price: MerchantPrice): string {
  const amount = Number(price.amountMicros) / 1_000_000;
  return `${amount.toFixed(2)} ${price.currencyCode}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
