// Irys's ANS-104 implementation needs synchronous SHA-2 while signing.
import { sha256, sha384, sha512 } from "https://esm.sh/@noble/hashes@1.8.0/sha2?bundle&target=es2022";
import { Buffer } from "https://esm.sh/buffer@6.0.3?bundle&target=es2022";
import * as browserCrypto from "https://esm.sh/node/crypto.mjs";
export * from "https://esm.sh/node/crypto.mjs";

const sha = { sha256, sha384, sha512 };

export function createHash(algorithm) {
  if (!Object.hasOwn(sha, algorithm)) throw new Error("Unsupported Irys hash " + algorithm);
  const hash = sha[algorithm].create();
  return {
    update(data, encoding) {
      hash.update(typeof data === "string" ? Buffer.from(data, encoding) : data);
      return this;
    },
    digest(encoding) {
      const bytes = Buffer.from(hash.digest());
      return encoding ? bytes.toString(encoding) : bytes;
    },
  };
}

export default { ...browserCrypto, createHash };
