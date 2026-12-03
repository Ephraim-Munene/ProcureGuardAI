import { Router } from "express";
import {
  initiatePayment,
  handleMpesaCallback,
  checkPaymentStatus,
  simulateSuccessfulPayment,
} from "../controllers/mpesaController";
import { authenticateUser } from "../middlewares/authMiddleware";

const router = Router();

// STK Push request
router.post("/stkpush", authenticateUser, initiatePayment);

// Daraja Webhook Callback. Safaricom posts to MPESA_CALLBACK_URL/<MPESA_CALLBACK_SECRET>;
// the controller verifies the token (required when NODE_ENV=production).
router.post("/callback/:token?", handleMpesaCallback);

// Polling status
router.get("/status/:checkoutRequestId", authenticateUser, checkPaymentStatus);

// Simulation route for Sandbox / Demo
router.post("/simulate", authenticateUser, simulateSuccessfulPayment);

export default router;
