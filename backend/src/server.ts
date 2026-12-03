import express, { Express } from "express";
import cors from "cors";
import dotenv from "dotenv";
import helmet from "helmet";
import path from "path";
import invoiceRoutes from "./routes/invoiceRoutes";
import authRoutes from "./routes/authRoutes";
import mpesaRoutes from "./routes/mpesaRoutes";
import contactRoutes from "./routes/contactRoutes";
import { authenticateUser } from "./middlewares/authMiddleware";
import { generalLimiter } from "./middlewares/rateLimiters";

// Load .env regardless of the working directory the server is started from
// (works for both src/ via ts-node and dist/ compiled output)
dotenv.config({ path: path.resolve(__dirname, "../.env") });
dotenv.config();

export const createApp = (): Express => {
  const app = express();

  app.use(helmet());
  // Explicit allowed origins via CORS_ORIGIN (comma-separated). Falls back to
  // "*" in development only so local frontends keep working.
  const allowedOrigins = (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  app.use(
    cors({
      origin: allowedOrigins.length ? allowedOrigins : "*",
    })
  );
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use("/api", generalLimiter);

  // Public API Routes
  app.use("/api/auth", authRoutes);
  app.use("/api/mpesa", mpesaRoutes);
  app.use("/api/contact", contactRoutes);

  // Healthcheck (public)
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", service: "ProcureGuard AI API", timestamp: new Date() });
  });

  // Protected invoice routes (Authentication). The daily scan quota is applied
  // only to the upload route inside invoiceRoutes, so reads keep working.
  const protectedInvoiceRoutes = express.Router();
  protectedInvoiceRoutes.use(authenticateUser);
  protectedInvoiceRoutes.use("/", invoiceRoutes);
  app.use("/api", protectedInvoiceRoutes);

  // 404 catch-all
  app.all("*", (_req, res) => {
    res.status(404).json({ error: "Not Found" });
  });

  return app;
};

// Only start the server if this file is executed directly (not imported by serverless)
if (require.main === module) {
  const PORT = process.env.PORT || 5000;
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`ProcureGuard AI Backend running on port ${PORT}`);
  });
}
