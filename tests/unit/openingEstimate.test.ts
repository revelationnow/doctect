import { beforeEach, describe, expect, it } from 'vitest';
import { BAR_LIMIT, countProjectRecords, describeTimeLeft, estimateOpeningMs, openingProgress, recordOpeningTime } from '../../services/openingEstimate';

beforeEach(() => window.localStorage.clear());

describe('opening estimate', () => {
  it('counts nodes and the elements of every variant', () => {
    const template = (count: number) => ({ elements: Array.from({ length: count }, () => ({})) });
    expect(countProjectRecords({ nodes: { a: {}, b: {} }, variants: { x: { templates: { t: template(3), u: template(1) } }, y: { templates: { t: template(5) } } } } as never)).toBe(11);
  });

  it('starts from the measured default and then learns this machine, averaging later opens in', () => {
    expect(estimateOpeningMs(10_000)).toBe(11_000);
    recordOpeningTime(10_000, 40_500);
    expect(estimateOpeningMs(10_000)).toBe(40_500);
    recordOpeningTime(10_000, 20_500);
    expect(estimateOpeningMs(10_000)).toBe(30_500);
  });

  it('ignores small opens, impossible times and a corrupt stored rate', () => {
    recordOpeningTime(50, 9000); recordOpeningTime(10_000, 200); recordOpeningTime(10_000, NaN);
    expect(estimateOpeningMs(10_000)).toBe(11_000);
    for (const value of ['nonsense', '-4', 'Infinity', '0']) {
      window.localStorage.setItem('doctect-opening-rate', value);
      expect(estimateOpeningMs(10_000)).toBe(11_000);
    }
  });

  it('limits what one extreme open can teach', () => {
    recordOpeningTime(2000, 3_600_000);
    expect(estimateOpeningMs(1000)).toBe(30_500);
  });

  it('moves the bar forward at every moment and never to the end', () => {
    const values = Array.from({ length: 400 }, (_, i) => openingProgress(i * 500, 10_000));
    expect(values[0]).toBe(0);
    expect(openingProgress(10_000, 10_000)).toBeCloseTo(0.9);
    values.slice(1).forEach((value, i) => expect(value).toBeGreaterThan(values[i]));
    expect(values.at(-1)).toBeLessThan(BAR_LIMIT);
  });

  it.each([[0, 120_000, 'About 2 minutes left'], [0, 60_000, 'About a minute left'], [0, 17_000, 'About 15 seconds left'], [9000, 17_000, 'About 10 seconds left'],
    [12_000, 17_000, 'A few seconds left'], [16_500, 17_000, 'Almost ready'], [20_000, 17_000, 'Almost ready'], [30_000, 17_000, 'Taking a little longer than usual']])(
    'at %d ms of %d ms says "%s"', (elapsed, estimate, text) => expect(describeTimeLeft(elapsed, estimate)).toBe(text));
});
