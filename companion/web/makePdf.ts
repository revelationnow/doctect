import type { AppState } from '../../types';
import { computePageOrder, generatePDF } from '../../services/pdfService';

export interface MakePdfOptions {
  onProgress(done: number, total: number): void;
  onFontError(family: string, variant: string): void;
  signal: AbortSignal;
}

/** The same PDF the app exports. It lets the page breathe between PDF pages, and stops there when aborted. */
export async function makePdf(state: AppState, variantId: string, { onProgress, onFontError, signal }: MakePdfOptions): Promise<{ bytes: ArrayBuffer; pageCount: number }> {
  let rested = performance.now();
  const bytes = await generatePDF(state, {
    variantId, output: 'arraybuffer', onFontError,
    onPage: async (done, total) => {
      if (performance.now() - rested > 40) {
        onProgress(done, total);
        await new Promise(resolve => setTimeout(resolve));
        rested = performance.now();
      }
      signal.throwIfAborted();
    },
  }) as ArrayBuffer;
  return { bytes, pageCount: computePageOrder(state).length };
}
