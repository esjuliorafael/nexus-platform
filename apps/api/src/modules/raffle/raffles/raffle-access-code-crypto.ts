import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

type KeySource = "DEDICATED" | "JWT";

function getKey(source: KeySource) {
  const secret =
    source === "DEDICATED"
      ? process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY
      : process.env.JWT_SECRET;
  if (!secret?.trim()) throw new Error("RAFFLE_ACCESS_CODE_KEY_UNAVAILABLE");
  return createHash("sha256")
    .update("nexus:raffle-access-code:v1:")
    .update(secret.trim())
    .digest();
}

export function encryptRaffleAccessCode(code: string, raffleId: number) {
  const source: KeySource = process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY?.trim()
    ? "DEDICATED"
    : "JWT";
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(source), iv);
  cipher.setAAD(Buffer.from(`raffle-access-code:v1:${raffleId}`));
  const ciphertext = Buffer.concat([
    cipher.update(code, "utf8"),
    cipher.final(),
  ]);
  return [
    "v1",
    source,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptRaffleAccessCode(
  encrypted: string,
  raffleId: number,
) {
  const [version, source, ivValue, tagValue, ciphertextValue] =
    encrypted.split(".");
  if (
    version !== "v1" ||
    (source !== "DEDICATED" && source !== "JWT") ||
    !ivValue ||
    !tagValue ||
    !ciphertextValue
  ) {
    throw new Error("RAFFLE_ACCESS_CODE_CIPHERTEXT_INVALID");
  }
  const decipher = createDecipheriv(
    "aes-256-gcm",
    getKey(source),
    Buffer.from(ivValue, "base64url"),
  );
  decipher.setAAD(Buffer.from(`raffle-access-code:v1:${raffleId}`));
  try {
    decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextValue, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("RAFFLE_ACCESS_CODE_DECRYPTION_FAILED");
  }
}
