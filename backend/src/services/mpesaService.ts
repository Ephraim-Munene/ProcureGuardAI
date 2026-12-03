import axios from "axios";
import prisma from "../config/db";

// MPESA_ENV=production switches to the live Daraja API. Anything else = sandbox.
const IS_LIVE = process.env.MPESA_ENV === "production";
const DARAJA_BASE_URL = IS_LIVE ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
const IS_PRODUCTION_APP = process.env.NODE_ENV === "production";

// Safaricom's public sandbox test credentials are only used as defaults in sandbox mode.
const SANDBOX_PASSKEY = "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919";
const SANDBOX_SHORTCODE = "174379";

const CONSUMER_KEY = process.env.MPESA_CONSUMER_KEY || "";
const CONSUMER_SECRET = process.env.MPESA_CONSUMER_SECRET || "";
const PASSKEY = process.env.MPESA_PASSKEY || (IS_LIVE ? "" : SANDBOX_PASSKEY);
const SHORTCODE = process.env.MPESA_SHORTCODE || (IS_LIVE ? "" : SANDBOX_SHORTCODE);
const CALLBACK_BASE_URL = (
  process.env.MPESA_CALLBACK_URL || "https://procure-guard-ai.vercel.app/api/mpesa/callback"
).replace(/\/+$/, "");
// The secret is appended to the callback path so only Safaricom (who received
// the URL in the STK request) can hit it. See handleMpesaCallback.
const CALLBACK_URL = process.env.MPESA_CALLBACK_SECRET
  ? `${CALLBACK_BASE_URL}/${encodeURIComponent(process.env.MPESA_CALLBACK_SECRET)}`
  : CALLBACK_BASE_URL;

if (IS_LIVE && (!PASSKEY || !SHORTCODE || !CONSUMER_KEY || !CONSUMER_SECRET)) {
  console.error("[M-Pesa] MPESA_ENV=production but Daraja credentials are incomplete.");
}

/** Daraja timestamps are expected in Kenyan time (EAT, UTC+3), format YYYYMMDDHHmmss. */
const darajaTimestamp = (): string => {
  const eat = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    eat.getUTCFullYear().toString() +
    pad(eat.getUTCMonth() + 1) +
    pad(eat.getUTCDate()) +
    pad(eat.getUTCHours()) +
    pad(eat.getUTCMinutes()) +
    pad(eat.getUTCSeconds())
  );
};

// Helper to format phone number to 254XXXXXXXXX
export const formatPhoneNumber = (phone: string): string => {
  let cleaned = phone.replace(/\D/g, "");
  if (cleaned.startsWith("0")) {
    cleaned = "254" + cleaned.substring(1);
  } else if (cleaned.startsWith("254")) {
    // already 254...
  } else if (cleaned.length === 9) {
    cleaned = "254" + cleaned;
  }
  return cleaned;
};

// Generate Daraja OAuth Access Token
export const getDarajaToken = async (): Promise<string | null> => {
  try {
    if (!CONSUMER_KEY || !CONSUMER_SECRET || CONSUMER_KEY === "your_daraja_consumer_key") {
      return null;
    }
    const auth = Buffer.from(`${CONSUMER_KEY}:${CONSUMER_SECRET}`).toString("base64");
    const response = await axios.get(
      `${DARAJA_BASE_URL}/oauth/v1/generate?grant_type=client_credentials`,
      {
        headers: {
          Authorization: `Basic ${auth}`,
        },
        timeout: 10000,
      }
    );
    return response.data.access_token || null;
  } catch (error: any) {
    console.warn("Daraja OAuth failed:", error?.message);
    return null;
  }
};

// Initiate STK Push
export const sendStkPush = async (
  userId: string,
  phoneNumber: string,
  amount: number,
  plan: "PRO" | "ENTERPRISE"
) => {
  const formattedPhone = formatPhoneNumber(phoneNumber);
  const timestamp = darajaTimestamp();

  const password = Buffer.from(`${SHORTCODE}${PASSKEY}${timestamp}`).toString("base64");
  const token = await getDarajaToken();

  let checkoutRequestId: string | null = null;
  let merchantRequestId: string | null = null;
  let responseMessage = "STK Push sent. Check your phone to complete the payment.";

  if (token) {
    try {
      const payload = {
        BusinessShortCode: SHORTCODE,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: formattedPhone,
        PartyB: SHORTCODE,
        PhoneNumber: formattedPhone,
        CallBackURL: CALLBACK_URL,
        AccountReference: "ProcureGuardAI",
        TransactionDesc: `License Tier Activation: ${plan}`,
      };

      const res = await axios.post(
        `${DARAJA_BASE_URL}/mpesa/stkpush/v1/processrequest`,
        payload,
        {
          headers: {
            Authorization: `Bearer ${token}`,
          },
          timeout: 15000,
        }
      );

      if (res.data && res.data.CheckoutRequestID) {
        checkoutRequestId = res.data.CheckoutRequestID;
        merchantRequestId = res.data.MerchantRequestID;
        responseMessage = res.data.CustomerMessage || responseMessage;
      }
    } catch (err: any) {
      console.warn("Daraja STK push failed:", err?.response?.data || err?.message);
    }
  }

  if (!checkoutRequestId) {
    // In production a failed STK push is a failure. Never record a locally
    // invented ID there: it could be "completed" without a real payment.
    if (IS_PRODUCTION_APP) {
      throw new Error("M-Pesa STK push could not be initiated");
    }
    // Dev/demo only: create a mock pending transaction for /api/mpesa/simulate.
    checkoutRequestId = `WS_MOCK_${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    merchantRequestId = `MR_MOCK_${Date.now()}`;
    responseMessage = "Daraja unavailable — created a mock pending transaction (development only).";
  }

  // Record pending transaction in DB
  const transaction = await prisma.mpesaTransaction.create({
    data: {
      userId,
      checkoutRequestId,
      merchantRequestId,
      phoneNumber: formattedPhone,
      amount,
      plan,
      status: "PENDING",
    },
  });

  return {
    success: true,
    checkoutRequestId: transaction.checkoutRequestId,
    phoneNumber: formattedPhone,
    amount,
    plan,
    message: responseMessage,
  };
};
