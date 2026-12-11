CREATE TYPE "RaffleInvitationType" AS ENUM ('LEGACY', 'UPCOMING', 'OPEN', 'EARLY_ACCESS');

ALTER TABLE "raffle_invitation_campaigns"
  ADD COLUMN "invitation_type" "RaffleInvitationType" NOT NULL DEFAULT 'LEGACY';

CREATE INDEX "raffle_invitation_campaigns_invitation_type_idx"
  ON "raffle_invitation_campaigns"("raffle_id", "invitation_type", "created_at");
