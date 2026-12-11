import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

let canvasForPdfjs;

/**
 * Load the canvas backend from PDF.js's own dependency location. PDF.js uses
 * that package's Path2D globals internally, so its rendering context must come
 * from the same canvas version even when AppNote uses a newer direct version.
 */
export function getPdfjsCanvas() {
  if (!canvasForPdfjs) {
    const pdfjsEntry = fileURLToPath(
      import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'),
    );
    const requireFromPdfjs = createRequire(pdfjsEntry);
    canvasForPdfjs = requireFromPdfjs('@napi-rs/canvas');
  }
  return canvasForPdfjs;
}
