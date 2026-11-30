import multer from "multer";

const MAX_PDF_BYTES = 48 * 1024 * 1024;

export const curriculumPdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1 },
  fileFilter(_req, file, cb) {
    const name = String(file.originalname || "").toLowerCase();
    const okType = file.mimetype === "application/pdf" || name.endsWith(".pdf");
    if (!okType) {
      cb(new Error("Envie um arquivo PDF (.pdf)."));
      return;
    }
    cb(null, true);
  },
});

/** Documentos do assistente: PDF, DOCX, TXT, MD, CSV (o tipo é validado de novo na extração). */
export const assistenteDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
  fileFilter(_req, file, cb) {
    const name = String(file.originalname || "").toLowerCase();
    if (!/\.(pdf|docx|txt|md|markdown|csv)$/.test(name)) {
      cb(new Error("Formato não suportado. Envie PDF, DOCX, TXT, MD ou CSV."));
      return;
    }
    cb(null, true);
  },
});
