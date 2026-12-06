import { constants, createHash, verify } from 'node:crypto';
import type { Subscriber } from '../store/types.js';
import { ReturnCode } from './return-codes.js';
import { aesDecrypt, base64Decode, inflate, rsaUnwrapKey } from './crypto.js';
import { parseXml } from './xml-parser.js';
import { extractPublicKeyFromCertBase64 } from './xml-signature.js';

export interface UploadSignatureInput {
  subscriber: Subscriber;
  /** SignatureData from the upload initialisation: base64, AES-encrypted (transaction key), zlib-compressed S002 document. */
  signatureDataB64: string | undefined;
  /** The RSA-wrapped transaction key from DataEncryptionInfo (also encrypts the SignatureData). */
  wrappedTransactionKey: string;
  bankEncryptionPrivateKey: string;
  /** DataDigest and its SignatureVersion attribute from the upload initialisation. */
  dataDigestB64: string | undefined;
  dataDigestVersion: string | undefined;
  /** The decrypted, decompressed order data as delivered by the client. */
  orderData: Buffer;
}

/**
 * Hash that the A005/A006 signature and the DataDigest are computed over: SHA-256 of the order data with CR, LF and
 * the EOF marker 0x1A removed (EBICS spec, "Electronic signatures" chapter).
 */
export function signatureHash(orderData: Buffer): Buffer {
  const kept: number[] = [];
  for (const byte of orderData) {
    if (byte !== 0x0d && byte !== 0x0a && byte !== 0x1a) kept.push(byte);
  }
  return createHash('sha256').update(Buffer.from(kept)).digest();
}

/**
 * Verify the signature of an upload the way a bank does it once the last order-data segment has arrived.
 * Every upload carries one, EBICS T subscribers included: for T it is only a transport signature, but it must be
 * valid all the same. Returns EBICS_OK or the technical return code the bank would answer with.
 */
export function verifyUploadSignature(input: UploadSignatureInput): ReturnCode {
  const { subscriber } = input;

  // The signer must be a subscriber with a signature key on record.
  const certificate = subscriber.keys?.signatureCertificate?.replace(/\s/g, '');
  const keyVersion = subscriber.keys?.signatureVersion;
  if (!certificate || !keyVersion) {
    return ReturnCode.EBICS_SIGNER_UNKNOWN;
  }

  if (!input.signatureDataB64) {
    return ReturnCode.EBICS_INVALID_SIGNATURE_FILE_FORMAT;
  }

  // SignatureData = base64(AES(zlib(UserSignatureData))) under the same transaction key as the order data.
  let signatures: ParsedOrderSignature[];
  try {
    const transactionKey = rsaUnwrapKey(base64Decode(input.wrappedTransactionKey), input.bankEncryptionPrivateKey);
    const xml = inflate(aesDecrypt(base64Decode(input.signatureDataB64), transactionKey)).toString('utf8');
    signatures = parseUserSignatureData(xml);
  } catch {
    return ReturnCode.EBICS_INVALID_SIGNATURE_FILE_FORMAT;
  }
  if (signatures.length === 0) {
    return ReturnCode.EBICS_INVALID_SIGNATURE_FILE_FORMAT;
  }

  // The signature must belong to this subscriber: a PartnerID that differs from the request header has its own
  // code (technical, 091120); an unknown UserID means the signatory is not a valid subscriber (091304).
  if (signatures.some((s) => s.partnerId !== subscriber.partnerId)) {
    return ReturnCode.EBICS_PARTNER_ID_MISMATCH;
  }
  const own = signatures.find((s) => s.userId === subscriber.userId);
  if (!own) {
    return ReturnCode.EBICS_SIGNER_UNKNOWN;
  }

  // Version of the signature, of the DataDigest and of the key on record must agree.
  if (own.signatureVersion !== keyVersion || input.dataDigestVersion !== keyVersion) {
    return ReturnCode.EBICS_SIGNATURE_VERIFICATION_FAILED;
  }

  // The DataDigest must be the hash of the order data that was actually delivered.
  const hash = signatureHash(input.orderData);
  if (!input.dataDigestB64 || !hash.equals(base64Decode(input.dataDigestB64))) {
    return ReturnCode.EBICS_SIGNATURE_VERIFICATION_FAILED;
  }

  // A006: RSASSA-PSS, SHA-256, MGF1(SHA-256), salt length 32, over the hash value.
  if (keyVersion !== 'A006') {
    return ReturnCode.EBICS_SIGNATURE_VERIFICATION_FAILED;
  }
  try {
    const publicKey = extractPublicKeyFromCertBase64(certificate);
    const valid = verify(
      'sha256',
      hash,
      { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
      base64Decode(own.signatureValue),
    );
    return valid ? ReturnCode.EBICS_OK : ReturnCode.EBICS_SIGNATURE_VERIFICATION_FAILED;
  } catch {
    return ReturnCode.EBICS_SIGNATURE_VERIFICATION_FAILED;
  }
}

interface ParsedOrderSignature {
  signatureVersion: string;
  signatureValue: string;
  partnerId: string;
  userId: string;
}

function parseUserSignatureData(xml: string): ParsedOrderSignature[] {
  const doc = parseXml(xml);
  const text = (parent: Element, name: string): string => {
    const nodes = parent.getElementsByTagNameNS('*', name);
    return nodes.length > 0 ? (nodes.item(0)?.textContent ?? '').trim() : '';
  };
  const result: ParsedOrderSignature[] = [];
  const elements = doc.getElementsByTagNameNS('*', 'OrderSignatureData');
  for (let i = 0; i < elements.length; i++) {
    const element = elements.item(i) as unknown as Element;
    const parsed = {
      signatureVersion: text(element, 'SignatureVersion'),
      signatureValue: text(element, 'SignatureValue').replace(/\s/g, ''),
      partnerId: text(element, 'PartnerID'),
      userId: text(element, 'UserID'),
    };
    if (!parsed.signatureVersion || !parsed.signatureValue || !parsed.partnerId || !parsed.userId) {
      throw new Error('incomplete OrderSignatureData');
    }
    result.push(parsed);
  }
  return result;
}
