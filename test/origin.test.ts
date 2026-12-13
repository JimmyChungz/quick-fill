import { describe, it, expect } from 'vitest';
import { normalizeOrigin } from '../src/lib/origin';

describe('normalizeOrigin', () => {
  it('keeps an https URL as https', () => {
    expect(normalizeOrigin('https://example.com')).toBe('https://example.com');
    expect(normalizeOrigin('https://example.com/path?x=1')).toBe('https://example.com');
  });

  it('upgrades a bare https-looking host to https://', () => {
    expect(normalizeOrigin('github.com')).toBe('https://github.com');
    expect(normalizeOrigin('www.example.com')).toBe('https://www.example.com');
  });

  it('keeps localhost on http', () => {
    expect(normalizeOrigin('localhost')).toBe('http://localhost');
    expect(normalizeOrigin('localhost:8080')).toBe('http://localhost:8080');
    expect(normalizeOrigin('http://localhost:3000')).toBe('http://localhost:3000');
  });

  it('keeps 127.0.0.1 / .local on http', () => {
    expect(normalizeOrigin('127.0.0.1')).toBe('http://127.0.0.1');
    expect(normalizeOrigin('127.0.0.1:3000/path')).toBe('http://127.0.0.1:3000');
    expect(normalizeOrigin('mybox.local')).toBe('http://mybox.local');
  });

  it('returns empty string for blank input', () => {
    expect(normalizeOrigin('')).toBe('');
    expect(normalizeOrigin('   ')).toBe('');
  });

  it.each([
    'not a url at all !!!', 'javascript:alert(1)', 'javascript:80', 'data:text/plain,test',
    'ftp://files.example', 'file:///tmp/example', 'mailto:user@example.test',
    'chrome-extension://abc', 'custom+scheme://example.test', 'blob:https://example.test/id',
    'https:/example.test', 'http://', 'https://user:secret@example.test', 'alice@example.test',
    '//example.test', 'example.test:99999', 'https://exa\nmple.test',
  ])('rejects invalid or non-web inputs without retrying them as a hostname (%s)', raw => {
    expect(normalizeOrigin(raw)).toBe('');
  });

  it.each([
    ['[::1]:8080/login', 'http://[::1]:8080'],
    ['::1', 'http://[::1]'],
    ['app.example.test:8443/login', 'https://app.example.test:8443'],
    ['HTTPS://Localhost:8443/login', 'https://localhost:8443'],
    ['localhost.example.test:8000', 'https://localhost.example.test:8000'],
    ['dev.local:4200', 'http://dev.local:4200'],
  ])('normalizes %s to %s', (raw, expected) => {
    expect(normalizeOrigin(raw)).toBe(expected);
  });
});
