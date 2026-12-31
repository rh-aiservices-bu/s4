/**
 * Security utilities for sanitizing user input
 */

/**
 * Sanitize filename for use in HTTP headers
 * Prevents CRLF injection and header manipulation attacks
 *
 * @param fileName - Raw filename from user input or S3 keys
 * @returns Sanitized filename safe for use in HTTP headers
 *
 * @example
 * sanitizeFileName("file.txt") // "file.txt"
 * sanitizeFileName("test\r\nX-Evil: true") // "test__X-Evil_ true"
 * sanitizeFileName('file";.jpg') // "file_.jpg"
 */
export function sanitizeFileName(fileName: string): string {
  return fileName
    .replace(/[\r\n]/g, '_') // Remove CRLF characters (prevent header injection)
    .replace(/[";]/g, '_') // Replace quotes and semicolons (prevent header parsing issues)
    .replace(/\\/g, '_') // Replace backslashes (prevent path traversal)
    .slice(0, 255); // Limit length to prevent buffer issues
}

/**
 * Build a Content-Disposition value for downloading a file under any name
 *
 * Header values are limited to printable characters, so the name is sent twice (RFC 6266): an ASCII
 * approximation in `filename`, and the exact name percent-encoded in `filename*`, which clients prefer.
 */
export function attachmentDisposition(fileName: string): string {
  const fallback = sanitizeFileName(fileName).replace(/[^\x20-\x7e]/g, '_');
  // encodeURIComponent leaves these four as they are, but RFC 8187 does not allow them
  const reserved: Record<string, string> = { "'": '%27', '(': '%28', ')': '%29', '*': '%2A' };
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (char) => reserved[char]);
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
