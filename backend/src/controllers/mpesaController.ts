import { Request, Response } from "express";
import crypto from "crypto";
import prisma, { getPrisma } from "../config/db";
import { sendStkPush, formatPhoneNumber } from "../services/mpesaService";
import { AuthenticatedRequest, PLAN_LIMITS } from "../middlewares/authMiddleware";

// Initiate STK Push
export const initiatePayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { phoneNumber, plan } = req.body;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ error: "Authentication required to initiate payment" });
    }

    if (!phoneNumber || !plan) {
      return res.status(400).json({ error: "Phone number and plan are required" });
    }

    const selectedPlan = plan.toUpperCase();
    if (!["PRO", "ENTERPRISE"].includes(selectedPlan)) {
      return res.status(400).json({ error: "Invalid plan selected for M-Pesa payment" });
    }

    const amount = selectedPlan === "PRO" ? 10 : 20;

    const result = await sendStkPush(userId, phoneNumber, amount, selectedPlan as "PRO" | "ENTERPRISE");

    return res.json(result);
  } catch (error: any) {
    console.error("STK Push error:", error);
    return res.status(502).json({ error: "We couldn't start the M-Pesa payment. Please try again." });
  }
};

/**
 * Marks a PENDING transaction as paid and upgrades the user, exactly once.
 * Returns false if the transaction was already processed.
 */
const completePayment = async (
  checkoutRequestId: string,
  receiptNumber: string,
  resultDesc: string
): Promise<boolean> => {
  return getPrisma().$transaction(async (tx) => {
    const claimed = await tx.mpesaTransaction.updateMany({
      where: { checkoutRequestId, status: "PENDING" },
      data: { status: "SUCCESS", mpesaReceiptNumber: receiptNumber, resultDesc },
    });
    if (claimed.count === 0) return false;

    const transaction = await tx.mpesaTransaction.findUniqueOrThrow({ where: { checkoutRequestId } });
    await tx.user.update({
      where: { id: transaction.userId },
      data: { subscriptionPlan: transaction.plan, subscriptionStatus: "ACTIVE" },
    });
    return true;
  });
};

/** Constant-time check of the secret embedded in the callback URL path. */
const isAuthorizedCallback = (token: string | undefined): boolean => {
  const secret = process.env.MPESA_CALLBACK_SECRET;
  if (!secret) {
    // Without a configured secret the endpoint is forgeable: allow it only outside production.
    if (process.env.NODE_ENV === "production") {
      console.error("[M-Pesa] MPESA_CALLBACK_SECRET is not set; rejecting callback in production.");
      return false;
    }
    return true;
  }
  if (!token) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(secret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Daraja Webhook Callback (posted by Safaricom to MPESA_CALLBACK_URL/<secret>)
export const handleMpesaCallback = async (req: Request, res: Response) => {
  try {
    if (!isAuthorizedCallback(req.params.token)) {
      console.warn("[M-Pesa] Rejected callback with missing/invalid token from", req.ip);
      return res.status(403).json({ ResultCode: 1, ResultDesc: "Forbidden" });
    }

    const stkCallback = req.body?.Body?.stkCallback;
    if (!stkCallback) {
      return res.status(400).json({ ResultCode: 1, ResultDesc: "Invalid callback payload" });
    }

    const checkoutRequestId = stkCallback.CheckoutRequestID;
    const resultCode = stkCallback.ResultCode;
    const resultDesc = stkCallback.ResultDesc;
    console.log(`[M-Pesa] Callback for ${checkoutRequestId}: ResultCode=${resultCode}`);

    const transaction = await prisma.mpesaTransaction.findUnique({
      where: { checkoutRequestId },
    });

    if (!transaction) {
      console.warn("Transaction not found for checkoutRequestId:", checkoutRequestId);
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (transaction.status !== "PENDING") {
      // Duplicate delivery: already processed.
      return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
    }

    if (resultCode === 0) {
      const metaItems: Array<{ Name: string; Value?: unknown }> = stkCallback.CallbackMetadata?.Item || [];
      const meta = (name: string) => metaItems.find((i) => i.Name === name)?.Value;

      const paidAmount = Number(meta("Amount"));
      const receiptNumber = String(meta("MpesaReceiptNumber") || "");

      if (!Number.isFinite(paidAmount) || paidAmount < transaction.amount || !receiptNumber) {
        console.error(
          `[M-Pesa] Callback for ${checkoutRequestId} failed validation (amount=${paidAmount}, expected=${transaction.amount}, receipt=${receiptNumber || "none"})`
        );
        await prisma.mpesaTransaction.updateMany({
          where: { checkoutRequestId, status: "PENDING" },
          data: { status: "FAILED", resultDesc: "Callback failed amount/receipt validation" },
        });
        return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
      }

      const upgraded = await completePayment(checkoutRequestId, receiptNumber, resultDesc || "Success");
      if (upgraded) {
        console.log(`✅ Subscription upgraded to ${transaction.plan} for user ${transaction.userId}`);
      }
    } else {
      // Payment Failed / Cancelled
      await prisma.mpesaTransaction.updateMany({
        where: { checkoutRequestId, status: "PENDING" },
        data: {
          status: "FAILED",
          resultDesc: resultDesc || "Payment failed or cancelled by user",
        },
      });
      console.log(`❌ M-Pesa payment failed for checkoutRequestId: ${checkoutRequestId}`);
    }

    return res.json({ ResultCode: 0, ResultDesc: "Accepted" });
  } catch (error: any) {
    console.error("Error processing M-Pesa callback:", error);
    return res.status(500).json({ ResultCode: 1, ResultDesc: "Internal Server Error" });
  }
};

// Query status of a payment (polled by frontend skeleton)
export const checkPaymentStatus = async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { checkoutRequestId } = req.params;

    const transaction = await prisma.mpesaTransaction.findUnique({
      where: { checkoutRequestId },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            subscriptionPlan: true,
            subscriptionStatus: true,
            dailyScanCount: true,
            lastScanDate: true,
          },
        },
      },
    });

    if (!transaction) {
      return res.status(404).json({ error: "Transaction not found" });
    }

    if (transaction.userId !== req.user?.id) {
      return res.status(404).json({ error: "Transaction not found" });
    }

    return res.json({
      checkoutRequestId: transaction.checkoutRequestId,
      status: transaction.status,
      receiptNumber: transaction.mpesaReceiptNumber,
      plan: transaction.plan,
      amount: transaction.amount,
      user: {
        ...transaction.user,
        maxDailyScans: PLAN_LIMITS[transaction.user.subscriptionPlan] || 3,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ error: "Failed to check transaction status" });
  }
};

// Simulation endpoint for Demo/Testing (disabled in production)
export const simulateSuccessfulPayment = async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (process.env.NODE_ENV === "production") {
      return res.status(403).json({ error: "Simulation is disabled in production" });
    }

    const { checkoutRequestId } = req.body;

    const transaction = await prisma.mpesaTransaction.findUnique({
      where: { checkoutRequestId },
    });

    if (!transaction) {
      return res.status(404).json({ error: "Transaction not found" });
    }

    if (transaction.userId !== req.user?.id) {
      return res.status(404).json({ error: "Transaction not found" });
    }

    const receiptNumber = `NLJ${Math.floor(10000000 + Math.random() * 90000000)}`;
    await completePayment(checkoutRequestId, receiptNumber, "Simulated successful M-Pesa Sandbox Payment");

    const updatedUser = await prisma.user.findUniqueOrThrow({
      where: { id: transaction.userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        subscriptionPlan: true,
        subscriptionStatus: true,
        dailyScanCount: true,
        lastScanDate: true,
      },
    });

    return res.json({
      message: `Simulated M-Pesa payment success for plan ${transaction.plan}`,
      status: "SUCCESS",
      receiptNumber,
      user: {
        ...updatedUser,
        maxDailyScans: PLAN_LIMITS[updatedUser.subscriptionPlan] || 3,
      },
    });
  } catch (error: any) {
    console.error("Simulation error:", error);
    return res.status(500).json({ error: "Simulation failed" });
  }
};
