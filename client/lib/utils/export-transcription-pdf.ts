import { jsPDF } from "jspdf";

export type PdfTranscriptionLine = {
  lineNumber: number;
  image: Blob | string;
  text: string;
};

type ExportTranscriptionPdfOptions = {
  title: string;
  fullPageImage: Blob | string;
  lines: PdfTranscriptionLine[];
};

const pageWidth = 210;
const pageHeight = 297;
const margin = 14;
const contentWidth = pageWidth - margin * 2;
const textCanvasWidth = 1400;
const textPadding = 24;
const textLineHeight = 38;

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Could not read an image for PDF export."));
    };
    reader.onerror = () => reject(new Error("Could not read an image for PDF export."));
    reader.readAsDataURL(blob);
  });
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Could not load an image for PDF export."));
    image.src = source;
  });
}

async function imageAsDataUrl(source: Blob | string): Promise<string> {
  if (typeof source === "string") return source;
  if (source.type === "image/png" || source.type === "image/jpeg") {
    return readBlobAsDataUrl(source);
  }

  const objectUrl = URL.createObjectURL(source);
  try {
    const image = await loadImage(objectUrl);
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not prepare an image for PDF export.");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function getImageFormat(dataUrl: string): "JPEG" | "PNG" {
  const mimeType = /^data:image\/(jpeg|png);/i.exec(dataUrl)?.[1]?.toLowerCase();
  if (mimeType === "jpeg") return "JPEG";
  if (mimeType === "png") return "PNG";
  throw new Error("An image format is not supported for PDF export.");
}

function fitImage(image: HTMLImageElement, maxWidth: number, maxHeight: number) {
  const scale = Math.min(maxWidth / image.naturalWidth, maxHeight / image.naturalHeight);
  const width = image.naturalWidth * scale;
  const height = image.naturalHeight * scale;
  return { width, height };
}

function wrapText(text: string, context: CanvasRenderingContext2D, maxWidth: number) {
  const lines: string[] = [];

  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    if (!paragraph) {
      lines.push("");
      continue;
    }

    let currentLine = "";
    for (const word of paragraph.trim().split(/\s+/)) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (context.measureText(candidate).width <= maxWidth) {
        currentLine = candidate;
        continue;
      }

      if (currentLine) lines.push(currentLine);
      currentLine = "";
      for (const character of Array.from(word)) {
        const candidateCharacter = currentLine + character;
        if (context.measureText(candidateCharacter).width > maxWidth && currentLine) {
          lines.push(currentLine);
          currentLine = character;
        } else {
          currentLine = candidateCharacter;
        }
      }
    }
    lines.push(currentLine);
  }

  return lines.length ? lines : [""];
}

function renderText(lines: string[]) {
  const canvas = document.createElement("canvas");
  canvas.width = textCanvasWidth;
  canvas.height = textPadding * 2 + lines.length * textLineHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare transcription text for PDF export.");

  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#17202a";
  context.font = "26px Arial, sans-serif";
  context.textBaseline = "top";
  context.direction = /[\u0590-\u08ff\ufb1d-\ufeff]/i.test(lines.join("")) ? "rtl" : "ltr";
  context.textAlign = "start";
  const x = context.direction === "rtl" ? canvas.width - textPadding : textPadding;
  lines.forEach((line, index) => {
    context.fillText(line, x, textPadding + index * textLineHeight);
  });
  return canvas.toDataURL("image/png");
}

function getSafeFilename(title: string) {
  const filename = title
    .replace(/\.[^.]+$/, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/\.+$/, "")
    .trim();
  return `${filename || "transcription"}.pdf`;
}

export async function downloadTranscriptionPdf({
  title,
  fullPageImage,
  lines,
}: ExportTranscriptionPdfOptions) {
  const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
  pdf.setProperties({ title });

  const fullPageData = await imageAsDataUrl(fullPageImage);
  const fullPage = await loadImage(fullPageData);
  const fullPageSize = fitImage(fullPage, contentWidth, pageHeight - margin * 2);
  pdf.addImage(
    fullPageData,
    getImageFormat(fullPageData),
    (pageWidth - fullPageSize.width) / 2,
    (pageHeight - fullPageSize.height) / 2,
    fullPageSize.width,
    fullPageSize.height,
    undefined,
    "FAST",
  );

  for (const line of lines) {
    const cropData = await imageAsDataUrl(line.image);
    const crop = await loadImage(cropData);
    pdf.addPage();
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(18);
    pdf.text(`Line ${line.lineNumber}`, margin, 20);

    const cropSize = fitImage(crop, contentWidth, 125);
    const cropTop = 28;
    pdf.addImage(
      cropData,
      getImageFormat(cropData),
      margin + (contentWidth - cropSize.width) / 2,
      cropTop,
      cropSize.width,
      cropSize.height,
      undefined,
      "FAST",
    );

    const transcriptionTop = cropTop + cropSize.height + 12;
    pdf.setFontSize(12);
    pdf.text("Transcription", margin, transcriptionTop);
    const textTop = transcriptionTop + 6;

    const measureCanvas = document.createElement("canvas");
    const measureContext = measureCanvas.getContext("2d");
    if (!measureContext) throw new Error("Could not measure transcription text for PDF export.");
    measureContext.font = "26px Arial, sans-serif";
    const wrappedLines = wrapText(line.text || "—", measureContext, textCanvasWidth - textPadding * 2);
    const firstPageHeight = pageHeight - margin - textTop;
    let firstPageLineCount = Math.floor(
      (firstPageHeight * textCanvasWidth / contentWidth - textPadding * 2) / textLineHeight,
    );
    firstPageLineCount = Math.max(1, firstPageLineCount);

    let lineOffset = 0;
    let pageLineCount = firstPageLineCount;
    while (lineOffset < wrappedLines.length) {
      if (lineOffset > 0) {
        pdf.addPage();
        pdf.setFont("helvetica", "bold");
        pdf.setFontSize(14);
        pdf.text(`Line ${line.lineNumber} (continued)`, margin, 20);
        pageLineCount = Math.floor(
          ((pageHeight - margin - 29) * textCanvasWidth / contentWidth - textPadding * 2) / textLineHeight,
        );
        pageLineCount = Math.max(1, pageLineCount);
      }

      const pageTextLines = wrappedLines.slice(lineOffset, lineOffset + pageLineCount);
      const textData = renderText(pageTextLines);
      const textHeight = (textPadding * 2 + pageTextLines.length * textLineHeight) *
        contentWidth / textCanvasWidth;
      const textImageTop = lineOffset === 0 ? textTop : 29;
      pdf.addImage(
        textData,
        "PNG",
        margin,
        textImageTop,
        contentWidth,
        textHeight,
        undefined,
        "FAST",
      );
      lineOffset += pageTextLines.length;
    }
  }

  pdf.save(getSafeFilename(title));
}
