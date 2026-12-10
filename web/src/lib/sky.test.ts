import { describe, expect, it } from 'vitest';
import { appSkyDark, appSkyLight, parsePeriod, periodFor, welcomePalette } from './sky';
// @ts-expect-error plain .mjs without types
import * as pal from '../../scripts/sky-palette.mjs';
// @ts-expect-error plain .mjs without types
import * as tok from '../../scripts/tokens.mjs';
import { tokens } from '@/styles/tokens.generated';

describe('palette mirrors', () => {
  it('src/lib/sky.ts equals scripts/sky-palette.mjs', () => {
    expect(appSkyLight).toEqual(pal.appSkyLight);
    expect(appSkyDark).toEqual(pal.appSkyDark);
    expect(welcomePalette).toEqual(pal.welcome);
  });
  it('generated tokens equal scripts/tokens.mjs (run `npm run tokens` if this fails)', () => {
    expect(tokens.light).toEqual(tok.light);
    expect(tokens.dark).toEqual(tok.dark);
  });
});

describe('time of day', () => {
  it('maps IST hours to periods', () => {
    expect(periodFor(new Date('2026-11-25T00:30:00Z'))).toBe('morning'); // 06:00 IST
    expect(periodFor(new Date('2026-11-25T06:30:00Z'))).toBe('day'); // 12:00
    expect(periodFor(new Date('2026-11-25T12:30:00Z'))).toBe('evening'); // 18:00
    expect(periodFor(new Date('2026-11-25T17:30:00Z'))).toBe('night'); // 23:00
  });
  it('parses ?sky= including the old names', () => {
    expect(parsePeriod('day')).toBe('day');
    expect(parsePeriod('dusk')).toBe('evening');
    expect(parsePeriod('dawn')).toBe('morning');
    expect(parsePeriod('nope')).toBeNull();
  });
  it('every period has a three-stop sky in both themes', () => {
    for (const p of ['morning', 'day', 'evening', 'night'] as const) { expect(appSkyLight[p]).toHaveLength(3); expect(appSkyDark[p]).toHaveLength(3); }
  });
});
