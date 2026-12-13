// Only infer a scheme for bare hosts. Retrying arbitrary schemes as HTTPS
// would silently turn e.g. ftp://example.test into the unrelated host "ftp".
export function normalizeOrigin(input: string): string {
  const raw = input.trim();
  if (!raw || /[\u0000-\u001f\u007f\\]/.test(raw)) return '';
  const explicit = /^https?:\/\//i.test(raw);
  const host = raw === '::1' ? '[::1]' : raw;
  if (!explicit && /^[a-z][a-z\d+.\-]*:/i.test(host)) {
    // A dotted host or localhost followed by a numeric port is ambiguous
    // with a scheme. Other explicit schemes, including opaque URLs, fail.
    if (!/^(?:localhost|[^/?#:]+\.[^/?#:]+):\d+(?:[/?#]|$)/i.test(host)) return '';
  }
  const local = /^(?:localhost|127(?:\.\d+){1,3}|0\.0\.0\.0|\[::1\]|[^/?#:]+\.local)(?:[/?#:]|$)/i.test(host);
  const address = explicit ? raw : `${local ? 'http' : 'https'}://${host}`;
  if (!/^https?:\/\/[^/?#]/i.test(address)) return '';
  try {
    const url = new URL(address);
    if (!url.hostname || url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}
