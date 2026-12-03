import { Request, Response } from "express";
import crypto from "crypto";
import path from "path";
import { prisma } from "../config/db";
import { auditInvoiceWithGemini } from "../services/geminiService";
import { releaseScanSlot } from "../middlewares/authMiddleware";

export const uploadAndAuditInvoice = async (req: Request, res: Response) => {
  const authenticatedUser = (req as any).user;
  if (!authenticatedUser?.id) {
    return res.status(401).json({
      error: "UNAUTHORIZED",
      message: "Please sign in to upload invoices.",
    });
  }
  const userId: string = authenticatedUser.id;

  // enforceDailyScanQuota has already reserved a slot for this request.
  // Refund it on every path that doesn't produce a saved audit.
  let slotConsumed = false;

  try {
    const file = (req as any).file;
    if (!file) {
      return res.status(400).json({ error: "No invoice file uploaded." });
    }

    const { buffer, mimetype, originalname } = file;

    // 1. Analyze document with the AI providers (Gemini, then OpenAI fallback)
    const auditResult = await auditInvoiceWithGemini(buffer, mimetype, originalname);

    // Reject non-invoice uploads (e.g., photos of animals, scenery, random objects)
    if (auditResult.isInvoice === false) {
      return res.status(400).json({
        error: auditResult.summaryNotes || "The uploaded file does not appear to be a valid invoice, receipt, or procurement document. Please upload a clear invoice document.",
      });
    }

    // Extract provider info for audit trail & UI display
    const providerTag = auditResult.providerUsed
      ? `[Audited via ${auditResult.providerUsed.toUpperCase()} AI Engine] `
      : "";
    const integrityTag = auditResult._integrityNote ? ` [Integrity check: ${auditResult._integrityNote}]` : "";

    // Store a hash-based filename — never the raw client-supplied name
    const ext = path.extname(originalname || "").toLowerCase().slice(0, 10);
    const storedName = `${crypto.randomUUID()}${ext}`;

    // 2. Save Audit Results to Database via Prisma
    const invoice = await prisma.invoice.create({
      data: {
        userId,
        invoiceNumber: auditResult.invoiceNumber || `INV-${Date.now()}`,
        vendorName: auditResult.vendorName || "Unknown Supplier",
        fileUrl: `/uploads/${storedName}`,
        totalAmountKes: Number(auditResult.totalAmountKes) || 0,
        overallRiskScore: Number(auditResult.overallRiskScore) || 0,
        riskLevel: auditResult.riskLevel || "MEDIUM",
        summaryNotes: `${providerTag}${auditResult.summaryNotes || "No summary notes provided."}${integrityTag}`,
        // A suspicious flagged-item ratio forces manual review even if the score is low
        status: auditResult.overallRiskScore > 30 || auditResult._integrityNote ? "FLAGGED" : "CLEAN",
        items: {
          create: (auditResult.items || []).map((item: any) => ({
            description: item.description || "Uncategorized Item",
            quantity: Number(item.quantity) || 1,
            invoicedUnitPriceKes: Number(item.invoicedUnitPriceKes) || 0,
            marketUnitPriceKes: Number(item.marketUnitPriceKes) || 0,
            inflationPercentage: Number(item.inflationPercentage) || 0,
            isFlagged: Boolean(item.isFlagged),
            flagReason: item.flagReason || null,
            riskLevel: item.riskLevel || "LOW",
          })),
        },
      },
      include: {
        items: true,
      },
    });

    slotConsumed = true;
    return res.status(201).json({ success: true, invoice });
  } catch (error) {
    console.error("Audit Processing Error:", error);
    return res.status(502).json({
      error: "We couldn't analyse this invoice right now. Please try again in a few minutes.",
    });
  } finally {
    if (!slotConsumed) {
      await releaseScanSlot(userId);
    }
  }
};

export const getInvoices = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({
        error: "UNAUTHORIZED",
        message: "Please sign in to view your invoices.",
      });
    }
    const invoices = await prisma.invoice.findMany({
      where: { userId },
      include: { items: true },
      orderBy: { createdAt: "desc" },
    });
    return res.json(invoices);
  } catch (error) {
    console.error("Error fetching invoices:", error);
    return res.status(500).json({ error: "Failed to fetch invoices." });
  }
};

export const getInvoiceById = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { id } = req.params;
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!invoice || invoice.userId !== userId) {
      return res.status(404).json({ error: "Invoice not found" });
    }
    return res.json(invoice);
  } catch (error) {
    console.error("Error fetching invoice:", error);
    return res.status(500).json({ error: "Failed to fetch invoice details." });
  }
};

export const updateInvoiceStatus = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { id } = req.params;
    const { status } = req.body;

    if (!["CLEAN", "FLAGGED", "RESOLVED"].includes(status)) {
      return res.status(400).json({ error: "Invalid status value" });
    }

    const existing = await prisma.invoice.findUnique({ where: { id } });
    if (!existing || existing.userId !== userId) {
      return res.status(404).json({ error: "Invoice not found" });
    }

    const updated = await prisma.invoice.update({
      where: { id },
      data: { status },
      include: { items: true },
    });

    return res.json({ success: true, invoice: updated });
  } catch (error) {
    console.error("Error updating invoice status:", error);
    return res.status(500).json({ error: "Failed to update invoice status." });
  }
};

export const getBenchmarks = async (_req: Request, res: Response) => {
  try {
    const benchmarks = await prisma.benchmarkPrice.findMany({
      orderBy: { category: "asc" },
    });
    return res.json(benchmarks);
  } catch (error) {
    console.error("Error fetching benchmarks:", error);
    return res.status(500).json({ error: "Failed to fetch market benchmarks." });
  }
};

export const createBenchmark = async (req: Request, res: Response) => {
  try {
    const { itemName, category, averageMarketPriceKes, maxAllowedPriceKes } = req.body;
    if (!itemName || !category || averageMarketPriceKes == null || maxAllowedPriceKes == null) {
      return res.status(400).json({ error: "itemName, category, averageMarketPriceKes and maxAllowedPriceKes are required." });
    }
    const benchmark = await prisma.benchmarkPrice.create({
      data: {
        itemName,
        category,
        averageMarketPriceKes: Number(averageMarketPriceKes),
        maxAllowedPriceKes: Number(maxAllowedPriceKes),
      },
    });
    return res.status(201).json({ success: true, benchmark });
  } catch (error) {
    console.error("Error creating benchmark:", error);
    return res.status(500).json({ error: "Failed to create market benchmark." });
  }
};

export const updateBenchmark = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { itemName, category, averageMarketPriceKes, maxAllowedPriceKes } = req.body;
    const updated = await prisma.benchmarkPrice.update({
      where: { id },
      data: {
        ...(itemName !== undefined && { itemName }),
        ...(category !== undefined && { category }),
        ...(averageMarketPriceKes !== undefined && { averageMarketPriceKes: Number(averageMarketPriceKes) }),
        ...(maxAllowedPriceKes !== undefined && { maxAllowedPriceKes: Number(maxAllowedPriceKes) }),
      },
    });
    return res.json({ success: true, benchmark: updated });
  } catch (error) {
    console.error("Error updating benchmark:", error);
    return res.status(500).json({ error: "Failed to update market benchmark." });
  }
};

export const deleteBenchmark = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.benchmarkPrice.delete({ where: { id } });
    return res.json({ success: true });
  } catch (error) {
    console.error("Error deleting benchmark:", error);
    return res.status(500).json({ error: "Failed to delete market benchmark." });
  }
};

export const getSettings = async (_req: Request, res: Response) => {
  try {
    const settings = await prisma.setting.findMany();
    const map: Record<string, string> = {};
    settings.forEach((s) => { map[s.key] = s.value; });
    return res.json(map);
  } catch (error) {
    console.error("Error fetching settings:", error);
    return res.status(500).json({ error: "Failed to fetch settings." });
  }
};

export const updateSettings = async (req: Request, res: Response) => {
  try {
    const entries = req.body && typeof req.body === "object" ? req.body : {};
    for (const key of Object.keys(entries)) {
      const value = typeof entries[key] === "string" ? entries[key] : JSON.stringify(entries[key]);
      await prisma.setting.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      });
    }
    const settings = await prisma.setting.findMany();
    const map: Record<string, string> = {};
    settings.forEach((s) => { map[s.key] = s.value; });
    return res.json({ success: true, settings: map });
  } catch (error) {
    console.error("Error updating settings:", error);
    return res.status(500).json({ error: "Failed to update settings." });
  }
};
