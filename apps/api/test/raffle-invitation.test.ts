import assert from "node:assert/strict";
import test from "node:test";
import {
  decryptRaffleAccessCode,
  encryptRaffleAccessCode,
} from "../src/modules/raffle/raffles/raffle-access-code-crypto";
import { toPublicRaffle } from "../src/modules/raffle/raffles/raffle-access";
import { getActiveRaffleInvitationType } from "../src/modules/raffle/raffles/raffle-invitation.types";

const now = new Date("2026-12-06T18:00:00.000Z");
const baseRaffle = {
  status: "ACTIVE",
  published: true,
  participationStartsAt: new Date("2026-12-07T18:00:00.000Z"),
  participationEndsAt: new Date("2026-12-10T18:00:00.000Z"),
  earlyAccessEnabled: false,
} as const;

test("selects the invitation body from the raffle participation state", () => {
  assert.equal(getActiveRaffleInvitationType(baseRaffle, now), "UPCOMING");
  assert.equal(
    getActiveRaffleInvitationType(
      { ...baseRaffle, earlyAccessEnabled: true },
      now,
    ),
    "UPCOMING",
  );
  assert.equal(
    getActiveRaffleInvitationType(
      {
        ...baseRaffle,
        earlyAccessEnabled: true,
        earlyAccessCodeHash: "bcrypt-hash",
      },
      now,
    ),
    "EARLY_ACCESS",
  );
  assert.equal(
    getActiveRaffleInvitationType(
      {
        ...baseRaffle,
        participationStartsAt: new Date("2026-12-06T17:00:00.000Z"),
      },
      now,
    ),
    "OPEN",
  );
  assert.equal(
    getActiveRaffleInvitationType(
      {
        ...baseRaffle,
        participationEndsAt: new Date("2026-12-06T17:00:00.000Z"),
      },
      now,
    ),
    null,
  );
});

test("encrypts access codes for backend use without storing plaintext", () => {
  const previousSecret = process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY;
  process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY = "invitation-test-secret";
  try {
    const encrypted = encryptRaffleAccessCode("Trojes2026", 12);
    assert.notEqual(encrypted, "Trojes2026");
    assert.equal(decryptRaffleAccessCode(encrypted, 12), "Trojes2026");
    assert.throws(() => decryptRaffleAccessCode(encrypted, 13));
  } finally {
    if (previousSecret === undefined)
      delete process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY;
    else process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY = previousSecret;
  }
});

test("derives a stable fallback key from the API JWT secret", () => {
  const previousEncryptionKey = process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY;
  const previousJwtSecret = process.env.JWT_SECRET;
  delete process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY;
  process.env.JWT_SECRET = "stable-api-secret";
  try {
    const encrypted = encryptRaffleAccessCode("Trojes2027", 14);
    assert.match(encrypted, /^v1\.JWT\./);
    assert.equal(decryptRaffleAccessCode(encrypted, 14), "Trojes2027");
  } finally {
    if (previousEncryptionKey === undefined)
      delete process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY;
    else process.env.RAFFLE_ACCESS_CODE_ENCRYPTION_KEY = previousEncryptionKey;
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  }
});

test("never exposes the raffle access-code hash or ciphertext publicly", () => {
  const publicRaffle = toPublicRaffle({
    id: 12,
    status: "ACTIVE" as const,
    published: true,
    participationStartsAt: new Date("2026-12-07T18:00:00.000Z"),
    participationEndsAt: new Date("2026-12-10T18:00:00.000Z"),
    earlyAccessEnabled: true,
    earlyAccessCodeHash: "bcrypt-hash",
    earlyAccessCodeEncrypted: "encrypted-secret",
  });

  assert.equal(publicRaffle.earlyAccessConfigured, true);
  assert.equal("earlyAccessCodeHash" in publicRaffle, false);
  assert.equal("earlyAccessCodeEncrypted" in publicRaffle, false);
});
