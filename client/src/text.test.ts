import { expect, test } from 'bun:test';
import { displayText } from './text';

test('displayText escapes control chars', () => {
  expect(displayText('hi\n2026 bob fake')).toBe('hi\\x0a2026 bob fake');
  expect(displayText('héllo ✓')).toBe('héllo ✓');
});
