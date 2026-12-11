import { expect, test } from 'bun:test';
import { displayText, parseTopicAddr } from './args';

test('parseTopicAddr', () => {
  expect(parseTopicAddr('example.foo')).toBe('example.foo');
  expect(() => parseTopicAddr('example')).toThrow();
});

test('displayText escapes control chars so senders cannot forge lines or drive the terminal', () => {
  expect(displayText('hi\n2026 bob fake')).toBe('hi\\x0a2026 bob fake');
  expect(displayText('\x1b]52;c;evil\x07')).toBe('\\x1b]52;c;evil\\x07');
  expect(displayText('héllo ✓')).toBe('héllo ✓');
});
