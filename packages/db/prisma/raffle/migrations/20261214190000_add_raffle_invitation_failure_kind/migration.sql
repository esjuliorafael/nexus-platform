ALTER TABLE "raffle_invitation_recipients" ADD COLUMN "failure_kind" TEXT;
CREATE INDEX "raffle_invitation_recipients_message_log_id_idx" ON "raffle_invitation_recipients"("message_log_id");
