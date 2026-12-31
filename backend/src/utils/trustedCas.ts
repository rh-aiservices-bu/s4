/**
 * The certificate authorities of the platform, for outgoing HTTPS connections of this server.
 */
import { X509Certificate } from 'crypto';
import { readFileSync } from 'fs';
import https from 'https';
import tls from 'tls';

/** Read if present */
export const CA_BUNDLE_PATHS = [
  // The system bundle of CentOS/RHEL
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
  // Kubernetes and OpenShift service account
  '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt',
  '/var/run/secrets/kubernetes.io/serviceaccount/service-ca.crt',
  // Open Data Hub / OpenShift AI, and where a private CA is mounted
  '/etc/pki/tls/certs/odh-ca-bundle.crt',
  '/etc/pki/tls/certs/odh-trusted-ca-bundle.crt',
];

interface Logger {
  warn: (details: object, message: string) => void;
}

/** The certificates of the files that can be read. One that cannot be parsed is left out */
const readCertificates = (paths: string[], logger: Logger): string[] =>
  paths.flatMap((path) => {
    let content: string;
    try {
      content = readFileSync(path, 'utf-8');
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== 'ENOENT') logger.warn({ path, code }, 'CA bundle cannot be read');
      return [];
    }
    const blocks = content.match(/-----BEGIN CERTIFICATE-----[^-]*-----END CERTIFICATE-----/g) ?? [];
    const valid = blocks.filter((block) => {
      try {
        new X509Certificate(block);
        return true;
      } catch {
        return false;
      }
    });
    const broken = content.split('-----BEGIN CERTIFICATE-----').length - 1 - valid.length;
    if (broken > 0) logger.warn({ path, broken }, 'CA bundle holds certificates that cannot be parsed');
    else if (valid.length === 0 && content.trim() !== '') {
      logger.warn({ path }, 'CA bundle ignored: it holds no certificate in PEM form (BEGIN CERTIFICATE)');
    }
    return valid;
  });

/**
 * What TLS connections trust without this module. With --use-openssl-ca, Node.js does not
 * list the authorities of OpenSSL (SSL_CERT_FILE, SSL_CERT_DIR and its own paths) as
 * defaults, so that setting the defaults would drop them: they are its "system" list
 */
const trustedAlready = (): string[] => {
  const defaults = tls.getCACertificates('default');
  const listed = new Set(defaults);
  if (tls.getCACertificates('bundled').every((certificate) => listed.has(certificate))) return defaults;
  return [...defaults, ...tls.getCACertificates('system')];
};

/**
 * Trust the certificates of these bundles, in addition to the authorities that Node.js
 * trusts already (its own and NODE_EXTRA_CA_CERTS). With nothing to add, nothing changes
 */
export function trustCaBundles(logger: Logger, paths = CA_BUNDLE_PATHS): void {
  const found = readCertificates(paths, logger);
  if (found.length === 0) return;

  const certificates = [...new Set([...trustedAlready(), ...found])];
  if (typeof tls.setDefaultCACertificates === 'function') {
    // For every TLS connection that names no authorities of its own
    tls.setDefaultCACertificates(certificates);
    return;
  }
  https.globalAgent.options.ca = certificates;
  logger.warn(
    { node: process.version },
    'CA bundles do not apply to S3 connections or through proxies before Node.js 22.19: use NODE_EXTRA_CA_CERTS',
  );
}
