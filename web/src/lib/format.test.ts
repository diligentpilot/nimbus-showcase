import { describe, expect, it } from 'vitest';
import { formatInr, formatNumber, initials, plural, timeAgo } from './format';

describe('format', () => {
  it('uses Indian grouping', () => { expect(formatNumber(124000)).toBe('1,24,000'); expect(formatInr(138000)).toBe('Rs 1,38,000'); });
  it('relative time', () => {
    const now = Date.UTC(2026, 10, 25, 12);
    expect(timeAgo(now - 5_000, now)).toBe('just now');
    expect(timeAgo(now - 9 * 60_000, now)).toBe('9 minutes ago');
    expect(timeAgo(now - 3 * 3600_000, now)).toBe('3 hours ago');
  });
  it('initials and plural', () => { expect(initials('Priya Sharma')).toBe('PS'); expect(plural(1, 'person', 'people')).toBe('1 person'); expect(plural(21, 'person', 'people')).toBe('21 people'); });
});
