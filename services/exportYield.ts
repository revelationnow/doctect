/** An `onPage` callback for generatePDF that returns to the event loop every 40 ms, so a long export leaves the page
 * usable and lets a save running beside it make progress. `onPercent` is told how far the export is each time. */
export function yieldBetweenPages(onPercent?: (percent: number) => void) {
  let yieldedAt = performance.now();
  return async (done: number, total: number): Promise<void> => {
    if (performance.now() - yieldedAt < 40) return;
    onPercent?.(Math.floor((done / total) * 100));
    await new Promise(resolve => setTimeout(resolve));
    yieldedAt = performance.now();
  };
}
