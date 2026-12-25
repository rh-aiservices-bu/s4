/** Plain words for the reasons that Node.js gives when it refuses a certificate */
const REASONS: Record<string, string> = {
  SELF_SIGNED_CERT_IN_CHAIN: 'it is signed by a certificate authority that is not trusted',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'it is self-signed and not trusted',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE:
    'its issuer is unknown: the certificate authority is not trusted, or an intermediate certificate is missing',
  UNABLE_TO_GET_ISSUER_CERT: 'the certificate authority that signed it is not trusted',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'the certificate authority that signed it is not trusted',
  CERT_UNTRUSTED: 'it is not trusted',
  CERT_HAS_EXPIRED: 'it has expired',
  CERT_NOT_YET_VALID: 'it is not valid yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'it was issued for another name or address',
};

/**
 * @returns what to tell the user if a connection failed on a certificate, else undefined.
 * The text is fixed: nothing of the error, the URL or a proxy is quoted
 */
export const describeCertificateError = (error: unknown): { error: string; message: string } | undefined => {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code !== 'string' || !Object.prototype.hasOwnProperty.call(REASONS, code)) return undefined;
  return {
    error: code,
    message: `The certificate of the server, or of the proxy, was refused: ${REASONS[code]} (${code}).`,
  };
};
