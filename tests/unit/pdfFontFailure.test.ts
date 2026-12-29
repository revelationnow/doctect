import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppState } from '../../types';
import { generatePDF } from '../../services/pdfService';
import { loadProjectState } from '../../services/loadProjectState';
import { blankPresetData } from '../../services/blank_preset';

const project = () => loadProjectState(structuredClone(blankPresetData)).state as AppState;

describe('fonts that cannot be loaded', () => {
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

    it('are reported once each, and the PDF is still made', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const onFontError = vi.fn();
        const pdf = await generatePDF(project(), { output: 'arraybuffer', onFontError }) as ArrayBuffer;
        const reported = onFontError.mock.calls.map(call => call.join(' '));
        expect(reported).toContain('helvetica normal');
        expect(new Set(reported).size).toBe(reported.length);
        expect(new TextDecoder('latin1').decode(pdf.slice(0, 5))).toBe('%PDF-');
        expect(consoleError).toHaveBeenCalled();
    });

    it('do not stop an export that did not ask to be told', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        await expect(generatePDF(project(), { output: 'arraybuffer' })).resolves.toBeInstanceOf(ArrayBuffer);
    });
});
