ALTER TABLE "raffles"
  ADD COLUMN "early_access_code_encrypted" TEXT;

ALTER TABLE "raffle_invitation_campaigns"
  ADD COLUMN "access_code_encrypted" TEXT;
