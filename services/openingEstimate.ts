import type { AppState } from '../types';
import { readBrowserPreference, writeBrowserPreference } from './browserPreferences';

/** Gallery View First: how long storing a gallery project should take here. The storage worker reports no progress, so
 * this estimate, from the number of stored records and this machine's own past speed, drives the bar and its wording. */
const FIXED_MS = 500;
const DEFAULT_MS_PER_RECORD = 1.05;
const RATE_LIMITS = { min: 0.05, max: 30 };
/** Opens of fewer records are mostly fixed cost and say little about the rate. */
const MIN_RECORDS_TO_LEARN = 2000;
/** Below this the viewer would only flash past. */
export const VIEWER_MIN_ESTIMATE_MS = 3000;
export const BAR_AT_ESTIMATE = 0.9;
export const BAR_LIMIT = 0.98;

const clampRate = (rate: number) => Math.min(RATE_LIMITS.max, Math.max(RATE_LIMITS.min, rate));

const learnedRate = (): number | undefined => {
  const stored = Number(readBrowserPreference('doctect-opening-rate'));
  return Number.isFinite(stored) && stored > 0 ? clampRate(stored) : undefined;
};

/** Nodes plus elements across every variant: what the workspace stores one record each for. */
export function countProjectRecords(state: Pick<AppState, 'nodes' | 'variants'>): number {
  let records = Object.keys(state.nodes).length;
  for (const variant of Object.values(state.variants)) {
    for (const template of Object.values(variant.templates)) records += template.elements.length;
  }
  return records;
}

export const estimateOpeningMs = (records: number): number => FIXED_MS + records * (learnedRate() ?? DEFAULT_MS_PER_RECORD);

export function recordOpeningTime(records: number, elapsedMs: number): void {
  if (records < MIN_RECORDS_TO_LEARN || !(elapsedMs > FIXED_MS)) return;
  const measured = clampRate((elapsedMs - FIXED_MS) / records), known = learnedRate();
  writeBrowserPreference('doctect-opening-rate', String(known === undefined ? measured : (known + measured) / 2));
}

/** 0 to 1. Steady up to the estimate, then ever slower: it neither stops, runs backwards, nor claims to be done. */
export function openingProgress(elapsedMs: number, estimateMs: number): number {
  const ratio = Math.max(0, elapsedMs) / estimateMs;
  if (ratio <= 1) return ratio * BAR_AT_ESTIMATE;
  return BAR_LIMIT - (BAR_LIMIT - BAR_AT_ESTIMATE) / ratio;
}

export function describeTimeLeft(elapsedMs: number, estimateMs: number): string {
  const seconds = (estimateMs - elapsedMs) / 1000;
  if (seconds >= 90) return `About ${Math.round(seconds / 60)} minutes left`;
  if (seconds >= 50) return 'About a minute left';
  if (seconds >= 8) return `About ${Math.max(10, Math.round(seconds / 5) * 5)} seconds left`;
  if (seconds > 1) return 'A few seconds left';
  return elapsedMs <= estimateMs * 1.3 ? 'Almost ready' : 'Taking a little longer than usual';
}
