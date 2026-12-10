import { describe, expect, it, vi } from 'vitest';
import { relativeDate } from './Inbox';

describe('relativeDate', () => {
  it('does not describe a future timestamp as upcoming', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
      expect(relativeDate('2026-12-10T12:00:05.000Z')).not.toContain('in');
    } finally {
      vi.useRealTimers();
    }
  });
});
