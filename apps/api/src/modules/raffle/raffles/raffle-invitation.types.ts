import type { Raffle } from "@prisma/client-raffle";
import { getRaffleParticipationState } from "./raffle-access";

export type RaffleInvitationType =
  | "LEGACY"
  | "UPCOMING"
  | "OPEN"
  | "EARLY_ACCESS";

export type ActiveRaffleInvitationType = Exclude<
  RaffleInvitationType,
  "LEGACY"
>;

export function getActiveRaffleInvitationType(
  raffle: Pick<
    Raffle,
    | "status"
    | "published"
    | "participationStartsAt"
    | "participationEndsAt"
    | "earlyAccessEnabled"
  > & { earlyAccessCodeHash?: string | null },
  now = new Date(),
): ActiveRaffleInvitationType | null {
  const state = getRaffleParticipationState(raffle, now);
  if (state === "UNAVAILABLE" || state === "CLOSED") return null;
  if (state === "OPEN") return "OPEN";
  if (state === "EARLY_ACCESS") {
    return raffle.earlyAccessCodeHash ? "EARLY_ACCESS" : "UPCOMING";
  }
  return "UPCOMING";
}

export function getRaffleInvitationTemplateType(type: RaffleInvitationType) {
  switch (type) {
    case "UPCOMING":
      return "RAFFLE_INVITATION_UPCOMING" as const;
    case "OPEN":
      return "RAFFLE_INVITATION_OPEN" as const;
    case "EARLY_ACCESS":
      return "RAFFLE_EARLY_ACCESS" as const;
    default:
      return "RAFFLE_INVITATION" as const;
  }
}
