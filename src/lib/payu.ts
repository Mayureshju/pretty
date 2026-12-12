import crypto from "crypto";

const MERCHANT_KEY = process.env.PAYU_MERCHANT_KEY || "gtKFFx";
const MERCHANT_SALT = process.env.PAYU_MERCHANT_SALT || "eCwWELxi";
const PAYU_BASE_URL = process.env.PAYU_BASE_URL || "https://test.payu.in/_payment";
const BASE_URL = process.env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000";

export interface PayUParams {
  txnid: string;
  amount: string;
  productinfo: string;
  firstname: string;
  email: string;
  phone?: string;
  udf1?: string;
  udf2?: string;
  udf3?: string;
  udf4?: string;
  udf5?: string;
}

/**
 * Generate SHA-512 hash for PayU payment
 * Format: key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||salt
 */
export function generatePayUHash(params: PayUParams): string {
  const hashString = [
    MERCHANT_KEY,
    params.txnid,
    params.amount,
    params.productinfo,
    params.firstname,
    params.email,
    params.udf1 || "",
    params.udf2 || "",
    params.udf3 || "",
    params.udf4 || "",
    params.udf5 || "",
    "", "", "", "", "",
    MERCHANT_SALT,
  ].join("|");

  return crypto.createHash("sha512").update(hashString).digest("hex");
}

/**
 * Verify PayU response hash (reverse hash)
 * Format: salt|status||||||udf5|udf4|udf3|udf2|udf1|email|firstname|productinfo|amount|txnid|key
 * PayU puts the additional charges in front when it added any.
 */
export function verifyPayUResponse(params: Record<string, string>): boolean {
  const signed = [
    params.status,
    "", "", "", "", "",
    params.udf5 || "",
    params.udf4 || "",
    params.udf3 || "",
    params.udf2 || "",
    params.udf1 || "",
    params.email,
    params.firstname,
    params.productinfo,
    params.amount,
    params.txnid,
    params.key,
  ];

  // "|" separates the fields, so a value containing it could be re-split to
  // make a genuine hash vouch for a different order.
  if (signed.some((value) => value?.includes("|"))) return false;

  const reverseHashString = [MERCHANT_SALT, ...signed].join("|");
  const additionalCharges =
    params.additional_charges || params.additionalCharges;
  const candidates = [reverseHashString];
  if (additionalCharges) {
    candidates.push(`${additionalCharges}|${reverseHashString}`);
  }

  return candidates.some(
    (candidate) =>
      crypto.createHash("sha512").update(candidate).digest("hex") === params.hash
  );
}

export interface PayUTransaction {
  mihpayid: string;
  status: string;
  transaction_amount: string;
}

/**
 * Ask PayU for the real state of a transaction (Verify Payment API).
 * Returns null when PayU does not know the transaction.
 */
export async function fetchPayUTransaction(
  txnid: string
): Promise<PayUTransaction | null> {
  const command = "verify_payment";
  const host = PAYU_BASE_URL.includes("test.payu.in")
    ? "https://test.payu.in"
    : "https://info.payu.in";
  const hash = crypto
    .createHash("sha512")
    .update([MERCHANT_KEY, command, txnid, MERCHANT_SALT].join("|"))
    .digest("hex");

  const res = await fetch(`${host}/merchant/postservice.php?form=2`, {
    method: "POST",
    body: new URLSearchParams({ key: MERCHANT_KEY, command, var1: txnid, hash }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`PayU verify_payment returned ${res.status}`);

  const data = await res.json();
  if (!data?.transaction_details) {
    throw new Error(`PayU verify_payment failed: ${data?.msg || "no details"}`);
  }
  const txn = data.transaction_details[txnid];
  return txn && txn.status !== "Not Found" ? txn : null;
}

/**
 * Generate complete PayU form data for payment
 */
export function getPayUFormData(params: PayUParams) {
  const hash = generatePayUHash(params);

  return {
    key: MERCHANT_KEY,
    txnid: params.txnid,
    amount: params.amount,
    productinfo: params.productinfo,
    firstname: params.firstname,
    email: params.email,
    phone: params.phone || "",
    surl: `${BASE_URL}/api/payu/success`,
    furl: `${BASE_URL}/api/payu/failure`,
    hash,
    udf1: params.udf1 || "",
    udf2: params.udf2 || "",
    udf3: params.udf3 || "",
    udf4: params.udf4 || "",
    udf5: params.udf5 || "",
    action: PAYU_BASE_URL,
  };
}

/**
 * Generate unique transaction ID
 */
export function generateTxnId(): string {
  return `PP${Date.now()}${Math.random().toString(36).substring(2, 8)}`;
}
