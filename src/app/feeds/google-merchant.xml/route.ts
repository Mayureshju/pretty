import { connectDB } from "@/lib/db";
import Product from "@/models/Product";
import "@/models/Category";
import { getActiveSales } from "@/lib/sale-utils";
import {
  getMerchantFeedConfig,
  toMerchantProductInputs,
  type MerchantProductSource,
} from "@/lib/google-merchant";
import { toMerchantRssXml } from "@/lib/google-merchant-xml";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await connectDB();

    const filter = { isActive: true, isAddon: { $ne: true } };
    const config = getMerchantFeedConfig();

    const [docs, activeSales] = await Promise.all([
      Product.find(filter)
        .select(
          "name slug description shortDescription sku type pricing inventory images categories variants"
        )
        .populate({
          path: "categories",
          select: "name slug parent",
          populate: { path: "parent", select: "name slug" },
        })
        .sort({ order: 1, _id: 1 })
        .lean<MerchantProductSource[]>(),
      getActiveSales(),
    ]);

    const offers = docs.flatMap((product) =>
      toMerchantProductInputs(product, activeSales, config)
    );

    return new Response(toMerchantRssXml(offers, config), {
      headers: {
        "Content-Type": "application/xml; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    console.error("GET /feeds/google-merchant.xml error:", err);
    return new Response("Failed to build merchant feed", { status: 500 });
  }
}
