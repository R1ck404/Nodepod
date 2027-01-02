// Errors as OpenSSL gives them, which programs compare by code or message.

export interface OpensslError extends Error {
  code?: string;
  library?: string;
  reason?: string;
  opensslErrorStack?: string[];
}

const LIBRARIES = {
  asn1: { name: "asn1 encoding routines", code: "ASN1_" },
  bignum: { name: "bignum routines", code: "BN_" },
  decoder: { name: "DECODER routines", code: "" },
  dh: { name: "Diffie-Hellman routines", code: "DH_" },
  ec: { name: "elliptic curve routines", code: "EC_" },
  evp: { name: "digital envelope routines", code: "EVP_" },
  libcrypto: { name: "common libcrypto routines", code: "CRYPTO_" },
  pem: { name: "PEM routines", code: "PEM_" },
  provider: { name: "Provider routines", code: "" },
  rsa: { name: "rsa routines", code: "RSA_" },
} as const;

/** `number` is OpenSSL's, in hexadecimal. */
export function opensslError(number: string, library: keyof typeof LIBRARIES, reason: string, stack?: string[]): OpensslError {
  const { name, code } = LIBRARIES[library];
  const error = new Error(`error:${number}:${name}::${reason}`) as OpensslError;
  if (stack) error.opensslErrorStack = stack;
  error.library = name;
  error.reason = reason;
  error.code = `ERR_OSSL_${code}${reason.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
  return error;
}

export const unsupported = (): OpensslError => opensslError("0308010C", "evp", "unsupported");
export const undecodable = (): OpensslError => {
  const error = opensslError("1E08010C", "decoder", "unsupported");
  error.opensslErrorStack = [error.message];
  return error;
};
export const badDecrypt = (): OpensslError => opensslError("1C800064", "provider", "bad decrypt");
export const tooLargeForKey = (): OpensslError => opensslError("0200006E", "rsa", "data too large for key size");
/** Of a key that can't do what is asked of it. */
export const unsupportedKeyType = (): OpensslError =>
  opensslError("03000096", "evp", "operation not supported for this keytype");
export const unsupportedPadding = (): OpensslError =>
  opensslError("1C8000A5", "provider", "illegal or unsupported padding mode");
export const mismatchingParameters = (): OpensslError =>
  opensslError("1C8000CB", "provider", "mismatching domain parameters");
