/**
 * Checks that a request really comes from Alexa, as Amazon requires for skills
 * hosted outside AWS Lambda ("Verify that the request was sent by Alexa"):
 *  1. the certificate URL is https://s3.amazonaws.com/echo.api/… (port 443);
 *  2. the certificate chain is valid now, its leaf names echo-api.amazon.com,
 *     and it ends in a root that Node trusts;
 *  3. the Signature-256 header is a valid SHA-256/RSA signature of the raw body;
 *  4. the request timestamp is within 150 seconds;
 *  5. (if ALEXA_SKILL_ID is set) the request is for this skill.
 */
import { X509Certificate, createVerify } from 'node:crypto';
import { rootCertificates } from 'node:tls';

const ROOTS = rootCertificates.map((pem) => { try { return new X509Certificate(pem); } catch { return null; } }).filter(Boolean);
const certCache = new Map();

export function validCertUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol.toLowerCase() !== 'https:') return false;
  if (u.hostname.toLowerCase() !== 's3.amazonaws.com') return false;
  if (u.port && u.port !== '443') return false;
  // URL() already resolved "." and ".." segments.
  return u.pathname.startsWith('/echo.api/');
}

function splitPem(text) {
  return (String(text).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [])
    .map((pem) => new X509Certificate(pem));
}

async function chainFor(url) {
  const hit = certCache.get(url);
  if (hit && hit.expires > Date.now()) return hit.chain;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cert download ${res.status}`);
  const chain = splitPem(await res.text());
  if (!chain.length) throw new Error('empty chain');
  certCache.set(url, { chain, expires: Date.now() + 60 * 60 * 1000 });
  return chain;
}

export function chainIsTrusted(chain, now = Date.now()) {
  for (const c of chain) {
    if (Date.parse(c.validFrom) > now || Date.parse(c.validTo) < now) return false;
  }
  const leaf = chain[0];
  const san = String(leaf.subjectAltName || '');
  if (!/DNS:echo-api\.amazon\.com(,|$)/.test(san)) return false;
  for (let i = 0; i < chain.length - 1; i++) {
    if (!chain[i].verify(chain[i + 1].publicKey)) return false;
  }
  const top = chain[chain.length - 1];
  return ROOTS.some((r) => {
    try {
      return (r.subject === top.issuer && top.verify(r.publicKey)) || r.fingerprint256 === top.fingerprint256;
    } catch { return false; }
  });
}

/**
 * @param {Buffer} rawBody exact bytes received
 * @param {object} headers lower-cased request headers
 * @param {object} body parsed JSON
 * @returns {Promise<string|null>} null when valid, otherwise the reason
 */
export async function verifyAlexaRequest(rawBody, headers, body, { skillId = process.env.ALEXA_SKILL_ID, now = Date.now() } = {}) {
  const certUrl = headers['signaturecertchainurl'];
  const sig = headers['signature-256'];
  if (!certUrl || !sig) return 'missing signature headers';
  if (!validCertUrl(certUrl)) return 'bad certificate url';
  let chain;
  try { chain = await chainFor(certUrl); } catch (e) { return `certificate: ${e.message}`; }
  if (!chainIsTrusted(chain, now)) return 'untrusted certificate';
  const v = createVerify('RSA-SHA256');
  v.update(rawBody);
  if (!v.verify(chain[0].publicKey, Buffer.from(String(sig), 'base64'))) return 'bad signature';
  const ts = Date.parse(body?.request?.timestamp || '');
  if (!Number.isFinite(ts) || Math.abs(now - ts) > 150 * 1000) return 'stale timestamp';
  if (skillId) {
    const app = body?.session?.application?.applicationId || body?.context?.System?.application?.applicationId;
    if (app !== skillId) return 'wrong skill';
  }
  return null;
}
