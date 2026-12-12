/**
 * Verifies that checkout charges the store's own prices, not the ones the
 * browser sends, and never charges a total the customer did not see.
 *
 * Runs the real POST /api/orders handler. Products, sales, coupons and delivery
 * cities live in memory and nothing is saved, so it never touches a database.
 *
 * Run with:  npm run verify:pricing
 */

import assert from "node:assert/strict";
import sift from "sift";
import type { ISale } from "@/models/Sale";

process.env.MONGO_URI = "mongodb://unused.invalid/test";
process.env.PAYU_MERCHANT_KEY = "testkey";
process.env.PAYU_MERCHANT_SALT = "testsalt";
(globalThis as unknown as Record<string, unknown>).mongooseCache = {
  conn: {},
  promise: null,
}; // connectDB() returns at once

const ROSES = "000000000000000000000001";
const TULIPS = "000000000000000000000002";
const CHOCOLATE = "000000000000000000000003";
const RETIRED = "000000000000000000000004";
const FLOWERS = "00000000000000000000000a";
const GIFTS = "00000000000000000000000b";

type Row = Record<string, unknown>;

const products: Row[] = [
  {
    _id: ROSES,
    name: "Roses",
    isActive: true,
    isAddon: false,
    categories: [FLOWERS],
    pricing: { regularPrice: 1000, salePrice: 900, currentPrice: 900 },
    variants: [],
  },
  {
    _id: TULIPS,
    name: "Tulips",
    isActive: true,
    isAddon: false,
    categories: [FLOWERS],
    pricing: { regularPrice: 2000, currentPrice: 1800 },
    variants: [
      { label: "Small", price: 2000, salePrice: 1800 },
      { label: "Large", price: 5112.8 },
    ],
  },
  {
    _id: CHOCOLATE,
    name: "Chocolate",
    isActive: true,
    isAddon: true,
    categories: [GIFTS],
    pricing: { regularPrice: 250, currentPrice: 250 },
    variants: [],
  },
  {
    _id: RETIRED,
    name: "Retired",
    isActive: false,
    categories: [],
    pricing: { regularPrice: 10, currentPrice: 10 },
    variants: [],
  },
];

const city: Row = {
  city: "Thane",
  isActive: true,
  pincodes: [{ code: "400601" }],
  baseCharge: 199,
  freeDeliveryAbove: 5000,
};

const coupon: Row = {
  code: "PP8",
  isActive: true,
  type: "percentage",
  value: 8,
  minOrderAmount: 0,
  validFrom: new Date(0),
  validTo: new Date("2100-01-01"),
};

let sales: Row[] = [];
let saved: Row | null = null;

/** Mimics a Mongoose query: awaitable, with chainable select()/lean(). */
function query<T>(run: () => T) {
  const q = {
    select: () => q,
    lean: () => q,
    then: (ok: (v: T) => unknown, fail: (e: unknown) => unknown) =>
      Promise.resolve().then(run).then(ok, fail),
  };
  return q;
}

type Line = { productId: string; variant?: string; price: number; quantity?: number; name?: string };

async function main() {
  const models = {
    Product: (await import("@/models/Product")).default,
    Sale: (await import("@/models/Sale")).default,
    Coupon: (await import("@/models/Coupon")).default,
    DeliveryCity: (await import("@/models/DeliveryCity")).default,
    GlobalSettings: (await import("@/models/GlobalSettings")).default,
    Order: (await import("@/models/Order")).default,
  };
  const fake = (model: object, rows: () => Row[]) =>
    Object.assign(model, {
      find: (f: Row) => query(() => rows().filter(sift(f))),
      findOne: (f: Row) => query(() => rows().find(sift(f)) ?? null),
    });
  fake(models.Product, () => products);
  fake(models.Sale, () => sales);
  fake(models.Coupon, () => [coupon]);
  fake(models.DeliveryCity, () => [city]);
  fake(models.GlobalSettings, () => []);
  models.Order.prototype.save = async function () {
    saved = this.toObject();
  };

  const { applyActiveSale } = await import("@/lib/sale-utils");
  const { NextRequest } = await import("next/server");
  const { POST } = await import("@/app/api/orders/route");

  /** Sends what the checkout page sends. `delivery` and `discount` are what it displayed. */
  async function order(
    items: Line[],
    shown: { delivery?: number; discount?: number; coupon?: string; pincode?: string } = {}
  ) {
    saved = null;
    const res = await POST(
      new NextRequest("https://shop.test/api/orders/", {
        method: "POST",
        body: JSON.stringify({
          customer: { name: "Test Buyer", email: "test@example.com" },
          items: items.map((i) => ({ quantity: 1, name: "from browser", variant: "", ...i })),
          shipping: { pincode: shown.pincode ?? "400601" },
          deliveryCharge: shown.delivery ?? 199,
          discount: shown.discount ?? 0,
          couponCode: shown.coupon,
        }),
      })
    );
    return { status: res.status, body: await res.json() };
  }
  const pricing = () => {
    assert.ok(saved, "order should have been saved");
    return saved.pricing as Record<string, number>;
  };

  const sale = (over: Row = {}): Row => ({
    name: "Campaign",
    isActive: true,
    startDateTime: new Date(0),
    endDateTime: new Date("2100-01-01"),
    applyTo: "all",
    categories: [],
    adjustmentDirection: "discount",
    discountType: "percentage",
    discountValue: 10,
    ...over,
  });

  const tests: [string, () => Promise<void>][] = [
    ["correct price is accepted and sent to PayU", async () => {
      const r = await order([{ productId: ROSES, price: 900 }]);
      assert.equal(r.status, 200);
      assert.equal(pricing().total, 1099);
      assert.equal(r.body.payuData.amount, "1099.00");
    }],
    ["price changed to 1 in the browser is refused", async () => {
      const r = await order([{ productId: ROSES, price: 1 }]);
      assert.equal(r.status, 409);
      assert.equal(saved, null);
      assert.equal(r.body.quote.items[0].price, 900);
      assert.equal(r.body.quote.total, 1099);
    }],
    ["paying again with the corrected prices works", async () => {
      const { quote } = (await order([{ productId: ROSES, price: 1 }])).body;
      const r = await order([{ productId: ROSES, price: quote.items[0].price }]);
      assert.equal(r.status, 200);
    }],
    ["delivery charge removed in the browser is refused", async () => {
      const r = await order([{ productId: ROSES, price: 900 }], { delivery: 0 });
      assert.equal(r.status, 409);
      assert.equal(saved, null);
      assert.equal(r.body.quote.deliveryCharge, 199);
    }],
    ["free delivery applies from the city's threshold", async () => {
      const r = await order([{ productId: TULIPS, variant: "Large", price: 5112.8 }], { delivery: 0 });
      assert.equal(r.status, 200);
      assert.equal(pricing().total, 5112.8);
    }],
    ["negative, zero, fractional and text quantities are refused", async () => {
      for (const quantity of [-1, 0, 0.5, "2" as unknown as number]) {
        const r = await order([
          { productId: ROSES, price: 900, quantity: 2 },
          { productId: CHOCOLATE, price: 250, quantity },
        ]);
        assert.equal(r.status, 400, `quantity ${quantity}`);
        assert.equal(saved, null);
      }
    }],
    ["variant price is used, with its own sale price", async () => {
      assert.equal((await order([{ productId: TULIPS, variant: "Small", price: 1800 }])).status, 200);
      assert.equal((await order([{ productId: TULIPS, variant: "Large", price: 1800 }])).status, 409);
    }],
    ["product names come from the store, not the browser", async () => {
      await order([{ productId: CHOCOLATE, price: 250, name: "Luxury hamper" }]);
      assert.equal((saved!.items as Row[])[0].productName, "Chocolate");
    }],
    ["unknown product, variant or inactive product is refused", async () => {
      for (const line of [
        { productId: "", price: 900 },
        { productId: "00000000000000000000ffff", price: 900 },
        { productId: { $ne: null } as unknown as string, price: 900 },
        { productId: RETIRED, price: 10 },
        { productId: TULIPS, variant: "Huge", price: 1800 },
        { productId: ROSES, variant: "Deluxe", price: 900 },
      ]) {
        const r = await order([line]);
        assert.equal(r.status, 400, JSON.stringify(line));
        assert.equal(saved, null);
      }
    }],
    ["pincode without delivery is refused", async () => {
      const r = await order([{ productId: ROSES, price: 900 }], { pincode: "999999", delivery: 0 });
      assert.equal(r.status, 400);
      assert.equal(saved, null);
    }],
    ["coupon is taken off the real subtotal", async () => {
      const r = await order([{ productId: TULIPS, variant: "Large", price: 5112.8 }], {
        delivery: 0, discount: 409, coupon: "PP8",
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.payuData.amount, "4703.80");
    }],
    ["discount without a valid coupon is refused", async () => {
      for (const code of [undefined, "FAKE"]) {
        const r = await order([{ productId: ROSES, price: 900 }], { discount: 800, coupon: code });
        assert.equal(r.status, 409);
        assert.equal(saved, null);
        assert.equal(r.body.quote.discount, 0);
      }
    }],
    ["percentage campaign: same price as the product page", async () => {
      sales = [sale()];
      // Simple product: off the regular price. Variant: off its own sale price.
      assert.equal((await order([{ productId: ROSES, price: 900 }])).status, 200);
      assert.equal((await order([{ productId: TULIPS, variant: "Small", price: 1620 }])).status, 200);
      assert.equal((await order([{ productId: TULIPS, variant: "Small", price: 1800 }])).status, 409);
    }],
    ["price-increase campaign is charged", async () => {
      sales = [sale({ adjustmentDirection: "hike", discountType: "fixed", discountValue: 100 })];
      assert.equal((await order([{ productId: ROSES, price: 1100 }])).status, 200);
      assert.equal((await order([{ productId: ROSES, price: 900 }])).status, 409);
    }],
    ["category campaign only changes its own products", async () => {
      sales = [sale({ applyTo: "specific", categories: [GIFTS], discountValue: 50 })];
      assert.equal((await order([{ productId: ROSES, price: 900 }])).status, 200);
      sales = [sale({ applyTo: "specific", categories: [FLOWERS], discountValue: 50 })];
      assert.equal((await order([{ productId: ROSES, price: 500 }])).status, 200);
      assert.equal((await order([{ productId: ROSES, price: 900 }])).status, 409);
    }],
    ["add-ons cost the same on cards, on their own page and at checkout", async () => {
      sales = [sale({ discountValue: 50 })];
      const chocolate = products[2] as unknown as Parameters<typeof applyActiveSale>[0];
      const page = applyActiveSale(chocolate, sales as unknown as ISale[]);
      assert.equal(page.effectivePrice, 250);
      assert.equal((await order([{ productId: CHOCOLATE, price: 250 }])).status, 200);
    }],
    ["variable product added without a variant (wishlist)", async () => {
      assert.equal((await order([{ productId: TULIPS, price: 1800 }])).status, 200);
      // In a campaign it costs what the product page asks for that variant.
      sales = [sale({ discountValue: 5 })];
      const r = await order([{ productId: TULIPS, price: 1800 }]);
      assert.equal(r.status, 409);
      assert.equal(r.body.quote.items[0].price, 1710);
      assert.equal((await order([{ productId: TULIPS, variant: "Small", price: 1710 }])).status, 200);
    }],
    ["ended campaign price is refused", async () => {
      sales = [sale({ discountValue: 50, endDateTime: new Date(1) })];
      assert.equal((await order([{ productId: ROSES, price: 500 }])).status, 409);
    }],
  ];

  let failed = 0;
  const { log, error, warn } = console;
  for (const [name, run] of tests) {
    sales = [];
    console.log = console.error = console.warn = () => {};
    let problem: unknown = null;
    try {
      await run();
    } catch (err) {
      problem = err;
      failed++;
    }
    Object.assign(console, { log, error, warn });
    log(`${problem ? "FAIL" : "ok  "} ${name}`);
    if (problem) log(`       ${String((problem as Error).message).replace(/\s+/g, " ").slice(0, 160)}`);
  }
  log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
}

main();
