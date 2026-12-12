/**
 * Verifies how PayU callbacks change an order: browser return (surl/furl),
 * server webhook, and the admin "Check payment with PayU" lookup.
 *
 * Runs the real route handlers and hash code. Orders live in memory and every
 * outgoing request is stubbed, so it never touches a database, PayU, email or
 * WhatsApp.
 *
 * Run with:  npm run verify:payu
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import sift from "sift";

const KEY = "testkey";
const SALT = "testsalt";

process.env.MONGO_URI = "mongodb://unused.invalid/test";
process.env.PAYU_MERCHANT_KEY = KEY;
process.env.PAYU_MERCHANT_SALT = SALT;
process.env.PAYU_BASE_URL = "https://test.payu.in/_payment";
delete process.env.RESEND_API_KEY;

const g = globalThis as unknown as Record<string, unknown>;
g.mongooseCache = { conn: {}, promise: null }; // connectDB() returns at once

const ORDER_ID = "6b1cdfe2609103d01a2231e4";

type Doc = Record<string, unknown> & {
  status: string;
  payment: { status: string; transactionId: string };
  invoice: { number?: string };
  statusHistory: { status: string; note?: string }[];
};

let doc: Doc | null = null;
let invoiceSeq = 0;
let notified = 0;
let ordersCounted = 0;
let metricsDown = false;

function seed(payment = "pending", status = "pending") {
  doc = {
    _id: ORDER_ID,
    orderNumber: "PP-TEST",
    customer: { name: "Test", email: "test@example.com" },
    items: [],
    shipping: {},
    pricing: { subtotal: 5113, discount: 409, shipping: 0, total: 4704 },
    payment: { status: payment, transactionId: "PPtxn1" },
    status,
    invoice: {},
    statusHistory: [],
  };
  invoiceSeq = 0;
  notified = 0;
  ordersCounted = 0;
  metricsDown = false;
}

function current(): Doc {
  assert.ok(doc, "order should exist");
  return doc;
}

function applyUpdate(target: Doc, update: Record<string, unknown>) {
  for (const [key, value] of Object.entries(update)) {
    if (key === "$push") {
      for (const [path, entry] of Object.entries(value as object)) {
        (target[path] as unknown[]).push(entry);
      }
    } else {
      const path = key.split(".");
      const last = path.pop()!;
      const parent = path.reduce(
        (o, k) => o[k] as Record<string, unknown>,
        target as Record<string, unknown>
      );
      parent[last] = value;
    }
  }
}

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

const find = (filter: Record<string, unknown>) =>
  doc && sift(filter)(doc) ? doc : null;

const update = (filter: Record<string, unknown>, change: Record<string, unknown>) => {
  const match = find(filter);
  if (match) applyUpdate(match, change);
  return match ? structuredClone(match) : null;
};

function payuResponse(
  overrides: Record<string, string> = {},
  opts: { badHash?: boolean } = {}
) {
  const p: Record<string, string> = {
    mihpayid: "403993715500000000",
    status: "success",
    key: KEY,
    txnid: "PPtxn1",
    amount: "4704.00",
    productinfo: "Pretty Petals Order",
    firstname: "Test",
    email: "test@example.com",
    udf1: ORDER_ID,
    ...overrides,
  };
  const parts = [
    SALT, p.status, "", "", "", "", "", "", "", "", "", p.udf1,
    p.email, p.firstname, p.productinfo, p.amount, p.txnid, p.key,
  ];
  if (p.additional_charges) parts.unshift(p.additional_charges);
  const hash = crypto.createHash("sha512").update(parts.join("|")).digest("hex");
  return { ...p, hash: opts.badHash ? "0".repeat(128) : hash };
}

async function main() {
  const server = createRequire(__filename)("next/server");
  server.after = () => {
    notified++;
  };

  const { default: Order, Counter } = await import("@/models/Order");
  const { default: GuestUser } = await import("@/models/GuestUser");
  Object.assign(Order, {
    findOne: (f: Record<string, unknown>) => query(() => structuredClone(find(f))),
    findById: (id: string) => query(() => structuredClone(find({ _id: id }))),
    findOneAndUpdate: (f: Record<string, unknown>, u: Record<string, unknown>) =>
      query(() => update(f, u)),
    findByIdAndUpdate: (id: string, u: Record<string, unknown>) =>
      query(() => update({ _id: id }, u)),
  });
  Object.assign(Counter, {
    findByIdAndUpdate: () => query(() => ({ seq: ++invoiceSeq })),
  });
  Object.assign(GuestUser, {
    findOneAndUpdate: () =>
      query(() => {
        if (metricsDown) throw new Error("metrics down");
        ordersCounted++;
      }),
  });

  let payuReply: unknown = null;
  g.fetch = async (url: string) => {
    assert.match(String(url), /^https:\/\/test\.payu\.in\//, "unexpected request");
    return Response.json(payuReply);
  };

  const { NextRequest } = await import("next/server");
  const routes = {
    webhook: (await import("@/app/api/payu/webhook/route")).POST,
    success: (await import("@/app/api/payu/success/route")).POST,
    failure: (await import("@/app/api/payu/failure/route")).POST,
  };
  const post = (route: keyof typeof routes, body: Record<string, string>) =>
    routes[route](
      new NextRequest(`https://shop.test/api/payu/${route}/`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body).toString(),
      })
    );

  const tests: [string, () => Promise<void>][] = [
    ["webhook alone confirms a paid order when the browser never returns", async () => {
      seed();
      const res = await post("webhook", payuResponse());
      assert.equal(res.status, 200);
      assert.equal(current().payment.status, "paid");
      assert.equal(current().status, "confirmed");
      assert.equal(notified, 1);
    }],
    ["webhook plus browser return: one email, one invoice number, counted once", async () => {
      seed();
      await post("webhook", payuResponse());
      const res = await post("success", payuResponse());
      assert.match(res.headers.get("location") || "", /order-confirmation/);
      assert.equal(notified, 1);
      assert.equal(invoiceSeq, 1);
      assert.equal(ordersCounted, 1);
    }],
    ["webhook and browser return at the same moment: still only once", async () => {
      seed();
      await Promise.all([
        post("webhook", payuResponse()),
        post("success", payuResponse()),
      ]);
      assert.equal(current().payment.status, "paid");
      assert.equal(current().invoice.number?.endsWith("-00001"), true);
      assert.equal(notified, 1);
      assert.equal(invoiceSeq, 1);
      assert.equal(ordersCounted, 1);
    }],
    ["confirmation is still sent when customer metrics fail", async () => {
      seed();
      metricsDown = true;
      const res = await post("webhook", payuResponse());
      assert.equal(res.status, 200);
      assert.equal(notified, 1);
    }],
    ["verified success after a failed attempt marks the order paid", async () => {
      seed("failed");
      await post("webhook", payuResponse());
      assert.equal(current().payment.status, "paid");
      assert.equal(current().status, "confirmed");
    }],
    ["late success keeps a delivered order delivered and sends no message", async () => {
      seed("pending", "delivered");
      await post("webhook", payuResponse());
      assert.equal(current().payment.status, "paid");
      assert.equal(current().status, "delivered");
      assert.equal(notified, 0);
    }],
    ["order confirmed by hand still gets its confirmation message", async () => {
      seed("pending", "confirmed");
      await post("webhook", payuResponse());
      assert.equal(current().payment.status, "paid");
      assert.equal(notified, 1);
    }],
    ["refunded order is never set back to paid", async () => {
      seed("refunded", "refunded");
      await post("webhook", payuResponse());
      assert.equal(current().payment.status, "refunded");
    }],
    ["failed webhook marks a pending order failed", async () => {
      seed();
      await post("webhook", payuResponse({ status: "failure" }));
      assert.equal(current().payment.status, "failed");
    }],
    ["failed webhook never undoes a paid order", async () => {
      seed("paid", "confirmed");
      const res = await post("webhook", payuResponse({ status: "failure" }));
      assert.equal(res.status, 200);
      assert.equal(current().payment.status, "paid");
    }],
    ["webhook with status pending leaves the order pending", async () => {
      seed();
      const res = await post("webhook", payuResponse({ status: "pending" }));
      assert.equal(res.status, 200);
      assert.equal(current().payment.status, "pending");
    }],
    ["webhook with a bad hash is rejected", async () => {
      seed();
      const res = await post("webhook", payuResponse({}, { badHash: true }));
      assert.equal(res.status, 400);
      assert.equal(current().payment.status, "pending");
    }],
    ["webhook hash with additional charges is accepted", async () => {
      seed();
      await post("webhook", payuResponse({ additional_charges: "10.00" }));
      assert.equal(current().payment.status, "paid");
    }],
    ["zero additional charges left out of the hash are accepted", async () => {
      seed();
      const unprefixed = payuResponse();
      await post("webhook", { ...unprefixed, additional_charges: "0.00" });
      assert.equal(current().payment.status, "paid");
    }],
    ["signed fields re-split to point at another order are rejected", async () => {
      seed();
      // A cheap order "A" whose email was entered as "<other order id>|x@y.z".
      const signed = payuResponse({ udf1: "A", email: `${ORDER_ID}|x@y.z` });
      const forged = { ...signed, udf1: ORDER_ID, udf2: "|A", email: "x@y.z" };
      assert.equal((await post("webhook", forged)).status, 400);
      await post("success", forged);
      assert.equal(current().payment.status, "pending");
    }],
    ["webhook for a payment that is not one of our orders returns 200", async () => {
      seed();
      assert.equal((await post("webhook", payuResponse({ udf1: "" }))).status, 200);
      assert.equal((await post("webhook", payuResponse({ udf1: "x" }))).status, 200);
      doc = null;
      assert.equal((await post("webhook", payuResponse())).status, 200);
    }],
    ["browser failure return marks a pending order failed", async () => {
      seed();
      await post("failure", payuResponse({ status: "failure" }));
      assert.equal(current().payment.status, "failed");
    }],
    ["forged browser failure changes nothing", async () => {
      for (const status of ["pending", "paid"]) {
        seed(status);
        await post("failure", payuResponse({ status: "failure" }, { badHash: true }));
        assert.equal(current().payment.status, status);
      }
    }],
    ["forged browser success changes nothing", async () => {
      for (const status of ["pending", "paid"]) {
        seed(status);
        const res = await post("success", payuResponse({}, { badHash: true }));
        assert.match(res.headers.get("location") || "", /verification_failed/);
        assert.equal(current().payment.status, status);
      }
    }],
    ["PayU lookup confirms only a successful payment of the right amount", async () => {
      const { syncPaymentFromPayU } = await import("@/lib/order-confirmation");
      const reply = (status: string, amount: string) => ({
        status: 1,
        transaction_details: {
          PPtxn1: { mihpayid: "4039", status, transaction_amount: amount },
        },
      });

      seed();
      payuReply = reply("success", "4704.00");
      assert.equal((await syncPaymentFromPayU(ORDER_ID)).result, "paid");
      assert.equal(current().payment.status, "paid");
      assert.equal(current().payment.transactionId, "4039");
      assert.equal(notified, 1);
      assert.equal((await syncPaymentFromPayU(ORDER_ID)).result, "already_paid");
      assert.equal(notified, 1);

      for (const amount of ["1.00", "", "n/a", undefined as unknown as string]) {
        seed();
        payuReply = reply("success", amount);
        assert.equal((await syncPaymentFromPayU(ORDER_ID)).result, "amount_mismatch");
        assert.equal(current().payment.status, "pending");
      }

      seed();
      payuReply = { status: 0, msg: "Invalid Hash." };
      await assert.rejects(syncPaymentFromPayU(ORDER_ID), /Invalid Hash/);

      for (const status of ["failure", "pending", "Not Found"]) {
        seed();
        payuReply = reply(status, "4704.00");
        assert.equal((await syncPaymentFromPayU(ORDER_ID)).result, "not_paid");
        assert.equal(current().payment.status, "pending");
      }
    }],
  ];

  let failed = 0;
  const { log, error, warn } = console;
  for (const [name, run] of tests) {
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
    if (problem) log(`       ${String((problem as Error).message).split("\n")[0]}`);
  }
  log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
}

main();
