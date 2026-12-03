import { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import prisma from "../config/db";

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    name: string;
    role: string;
    subscriptionPlan: string;
    subscriptionStatus: string;
    dailyScanCount: number;
    lastScanDate: string;
  };
}

if (!process.env.JWT_SECRET) {
  throw new Error("JWT_SECRET environment variable is required");
}
const JWT_SECRET = process.env.JWT_SECRET;

export const PLAN_LIMITS: Record<string, number> = {
  FREE: 3,
  PRO: 50,
  ENTERPRISE: 500,
};

export const authenticateUser = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        error: "UNAUTHORIZED",
        message: "Please sign in to continue.",
      });
    }

    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, JWT_SECRET) as any;

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
    });

    if (!user) {
      return res.status(401).json({
        error: "UNAUTHORIZED",
        message: "Your session is no longer valid. Please sign in again.",
      });
    }

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Your session has expired. Please sign in again.",
    });
  }
};

/**
 * Restricts a route to admin roles (SUPERADMIN). Must run after authenticateUser.
 */
export const requireAdmin = (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  if (!req.user) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Please sign in to continue.",
    });
  }

  if (req.user.role !== "SUPERADMIN" && req.user.role !== "ADMIN") {
    return res.status(403).json({
      error: "FORBIDDEN",
      message: "You don't have permission to perform this action.",
    });
  }

  next();
};

/**
 * Atomically reserves one scan slot for today before the (paid) AI call runs.
 * Apply only to the upload route. If the audit later fails or the document is
 * rejected, the controller must call releaseScanSlot() to refund the slot.
 * Fails closed: on a DB error the request is refused rather than let through.
 */
export const enforceDailyScanQuota = async (
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized operation" });
    }

    const user = req.user;
    const todayStr = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
    const maxScans = PLAN_LIMITS[user.subscriptionPlan] ?? PLAN_LIMITS.FREE;

    // Roll the counter over to today (conditional, so concurrent requests can't
    // reset a counter another request has already started incrementing).
    await prisma.user.updateMany({
      where: { id: user.id, NOT: { lastScanDate: todayStr } },
      data: { dailyScanCount: 0, lastScanDate: todayStr },
    });

    // Reserve a slot only if one is still free. A single conditional UPDATE is
    // atomic in Postgres, so parallel uploads cannot exceed the limit.
    const reserved = await prisma.user.updateMany({
      where: { id: user.id, lastScanDate: todayStr, dailyScanCount: { lt: maxScans } },
      data: { dailyScanCount: { increment: 1 } },
    });

    if (reserved.count === 0) {
      return res.status(403).json({
        error: "QUOTA_REACHED",
        message: `You've used all ${maxScans} scans included in your plan for today. Upgrade your plan to keep scanning.`,
        plan: user.subscriptionPlan,
        limit: maxScans,
        used: maxScans,
      });
    }

    next();
  } catch (error) {
    console.error("Quota enforcement error:", error);
    return res.status(503).json({
      error: "SERVICE_UNAVAILABLE",
      message: "We couldn't check your scan allowance right now. Please try again shortly.",
    });
  }
};

/** Refunds a slot reserved by enforceDailyScanQuota (never drops below 0). */
export const releaseScanSlot = async (userId: string) => {
  try {
    await prisma.user.updateMany({
      where: { id: userId, dailyScanCount: { gt: 0 } },
      data: { dailyScanCount: { decrement: 1 } },
    });
  } catch (error) {
    console.error("Failed to release scan slot:", error);
  }
};
