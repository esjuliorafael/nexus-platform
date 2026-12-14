import React from "react";
import { KeyRound, Megaphone, RefreshCw, Send, UsersRound } from "lucide-react";
import { apiRaffles } from "../../api";
import type {
  Raffle,
  RaffleInvitationCampaign,
  RaffleInvitationOverview,
} from "../../types";
import { NexusCardBadge, NexusSectionBadge } from "../ui/NexusBadge";
import { NexusCardButton } from "../ui/NexusButton";
import { NexusConfirmModal } from "../ui/NexusConfirmModal";
import { NexusSectionCard } from "../ui/NexusCard";
import { NexusInlineNotice } from "../ui/NexusInlineNotice";
import { NexusSection } from "../ui/NexusSection";
import { RaffleCommunicationTestButton } from "./RaffleCommunicationTestButton";

interface Props {
  raffle: Raffle;
  canSendMessages: boolean;
  showToast: (message: string, type?: "success" | "error") => void;
  embedded?: boolean;
}

const statusLabel: Record<string, string> = {
  QUEUED: "En cola",
  PROCESSING: "Procesando",
  PARTIAL: "Parcial",
  SENT: "Enviada",
  FAILED: "Fallida",
  EMPTY: "Sin destinatarios",
};

const invitationTypeLabel: Record<
  Exclude<RaffleInvitationOverview["invitationType"], null>,
  string
> = {
  UPCOMING: "Invitación de próxima apertura",
  OPEN: "Invitación de rifa abierta",
  EARLY_ACCESS: "Invitación de acceso anticipado con código",
};

const campaignInvitationTypeLabel: Record<
  RaffleInvitationCampaign["invitationType"],
  string
> = {
  LEGACY: "Invitación anterior",
  UPCOMING: "Próxima apertura",
  OPEN: "Rifa abierta",
  EARLY_ACCESS: "Acceso anticipado con código",
};

const isActiveCampaign = (campaign: RaffleInvitationCampaign) =>
  !campaign.completedAt && ["QUEUED", "PROCESSING", "PARTIAL"].includes(campaign.status);

export const RaffleInvitationSection: React.FC<Props> = ({
  raffle,
  canSendMessages,
  showToast,
  embedded = false,
}) => {
  const [overview, setOverview] =
    React.useState<RaffleInvitationOverview | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [submitting, setSubmitting] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);

  const load = React.useCallback(async () => {
    try {
      setLoading(true);
      const invitationData = await apiRaffles.getInvitationOverview(raffle.id, {
        audiencePreset: "AUTHORIZED_PARTICIPANTS",
        frequencyWindowDays: 0,
      });
      setOverview(invitationData);
    } catch (error: any) {
      showToast(
        error?.response?.data?.message ||
          "No se pudo cargar la promoción de la rifa.",
        "error",
      );
    } finally {
      setLoading(false);
    }
  }, [raffle.id, showToast]);

  React.useEffect(() => {
    void load();
  }, [load]);

  React.useEffect(() => {
    if (
      !overview?.campaigns.some(isActiveCampaign)
    ) {
      return;
    }
    const timer = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(timer);
  }, [load, overview?.campaigns]);

  const createCampaign = async () => {
    if (submitting) return;
    try {
      setSubmitting(true);
      await apiRaffles.createInvitationCampaign(raffle.id, {
        audiencePreset: "AUTHORIZED_PARTICIPANTS",
        frequencyWindowDays: 0,
      });
      setConfirmOpen(false);
      showToast("Campaña de invitación iniciada");
      await load();
    } catch (error: any) {
      showToast(
        error?.response?.data?.message ||
          "No se pudo iniciar la campaña de invitación.",
        "error",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const retry = async (campaignId: string) => {
    if (submitting) return;
    try {
      setSubmitting(true);
      await apiRaffles.retryInvitationCampaign(raffle.id, campaignId);
      showToast("Invitaciones reintentables puestas en cola");
      await load();
    } catch (error: any) {
      showToast(
        error?.response?.data?.message || "No se pudo realizar el reintento.",
        "error",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const latest = overview?.campaigns[0] || null;
  const eligible = overview?.preview.summary.eligible || 0;
  const invitationType = overview?.invitationType ?? null;
  const invitationLabel = invitationType
    ? invitationTypeLabel[invitationType]
    : "No disponible en este estado";
  const requiresCodeReplacement =
    invitationType === "EARLY_ACCESS" &&
    raffle.earlyAccessConfigured &&
    !raffle.earlyAccessCodeAvailable;
  const hasActiveCampaign = Boolean(
    latest && isActiveCampaign(latest),
  );
  const failureCounts = latest?.failureCounts;
  const retryable = failureCounts?.RETRYABLE ?? 0;

  return (
    <>
      <NexusSection
        title="Promoción de la rifa"
        subtitle="Invita a participantes autorizados y conserva la trazabilidad de cada envío"
        icon={Megaphone}
        bare={embedded}
      >
        <div className="flex flex-col" style={{ gap: "var(--space-md)" }}>
          {requiresCodeReplacement && (
            <NexusInlineNotice
              variant="warning"
              title="Reemplaza el código de acceso anticipado"
              icon={KeyRound}
            >
              El código actual solo está guardado como verificador y no se puede
              recuperar para incluirlo en la invitación. Asigna uno nuevo en la
              configuración de la rifa antes de enviar la prueba o la campaña.
            </NexusInlineNotice>
          )}
          <NexusSectionCard
            icon={Megaphone}
            title="Promoción de la rifa"
            subtitle={`${invitationLabel}. Se enviará a contactos con consentimiento promocional.`}
            rightContent={
              <div
                className="flex w-full min-w-0 flex-col md:w-[18rem]"
                style={{ gap: "var(--space-sm)" }}
              >
                <NexusCardBadge variant="brand">
                  Audiencia autorizada
                </NexusCardBadge>
                <div
                  className="flex items-center justify-between md:justify-end"
                  style={{ gap: "var(--space-sm)" }}
                >
                  <UsersRound
                    className="text-brand-600"
                    style={{
                      width: "var(--size-inner-icon-card)",
                      height: "var(--size-inner-icon-card)",
                    }}
                  />
                  <span className="text-secondary font-semibold text-text-main tabular-nums">
                    {loading ? "..." : `${eligible} destinatarios`}
                  </span>
                  {latest && (
                    <NexusCardBadge
                      variant={
                        latest.status === "FAILED"
                          ? "danger"
                          : latest.status === "SENT"
                            ? "success"
                            : "warning"
                      }
                    >
                      {statusLabel[latest.status] || latest.status}
                    </NexusCardBadge>
                  )}
                </div>
              </div>
            }
            actions={
              canSendMessages ? (
                <div
                  className="flex w-full flex-col md:w-auto md:flex-row md:flex-wrap md:justify-end"
                  style={{ gap: "var(--space-sm)" }}
                >
                  {latest && retryable > 0 && (
                    <NexusCardButton
                      variant="secondary"
                      icon={RefreshCw}
                      disabled={submitting || loading}
                      onClick={() => void retry(latest.id)}
                    >
                      Reintentar ({retryable})
                    </NexusCardButton>
                  )}
                  <RaffleCommunicationTestButton
                    raffleId={raffle.id}
                    kind="RAFFLE_INVITATION"
                    showToast={showToast}
                    disabled={!invitationType || requiresCodeReplacement}
                  />
                  <NexusCardButton
                    variant="brand"
                    icon={Send}
                    className="w-full md:w-auto"
                    disabled={
                      loading ||
                      !invitationType ||
                      requiresCodeReplacement ||
                      eligible === 0 ||
                      submitting ||
                      hasActiveCampaign
                    }
                    onClick={() => setConfirmOpen(true)}
                  >
                    Enviar invitación
                  </NexusCardButton>
                </div>
              ) : undefined
            }
          />

          {latest && (
            <div
              className="flex flex-col border-t border-border-main pt-[var(--space-md)] sm:flex-row sm:items-center sm:justify-between"
              style={{ gap: "var(--space-md)" }}
            >
              <div className="flex flex-col" style={{ gap: "var(--space-xs)" }}>
                <div
                  className="flex flex-wrap items-center"
                  style={{ gap: "var(--space-sm)" }}
                >
                  <strong className="text-body text-text-main">
                    Última campaña
                  </strong>
                  <NexusSectionBadge
                    variant={
                      latest.status === "FAILED"
                        ? "danger"
                        : latest.status === "SENT"
                          ? "success"
                          : "warning"
                    }
                  >
                    {statusLabel[latest.status] || latest.status}
                  </NexusSectionBadge>
                </div>
                <span className="text-secondary text-text-muted">
                  {campaignInvitationTypeLabel[latest.invitationType]} ·{" "}
                  {latest.sentCount} enviadas ·{" "}
                  {latest.totalRecipients} destinatarios
                </span>
                <div className="flex flex-wrap text-secondary text-text-muted tabular-nums" style={{ gap: "var(--space-sm)" }}>
                  <span>{Math.max(0, latest.totalRecipients - latest.sentCount - latest.failedCount)} en proceso</span>
                  {failureCounts ? (
                    <>
                      <span>{retryable} reintentables</span>
                      <span>{failureCounts.REJECTED} rechazadas</span>
                      <span>{failureCounts.OMITTED} omitidas</span>
                      {failureCounts.NEEDS_REVIEW > 0 && <span>{failureCounts.NEEDS_REVIEW} por revisar</span>}
                    </>
                  ) : (
                    <span>{latest.failedCount} fallidas</span>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </NexusSection>

      <NexusConfirmModal
        isOpen={confirmOpen}
        title="Enviar invitación"
        message={`Se preparará “${invitationLabel}” para ${eligible} destinatario${eligible === 1 ? "" : "s"} de “${raffle.title}”. Se excluyen participantes vigentes y contactos ya incluidos en otra invitación de esta rifa. El envío respeta los horarios y límites de frecuencia.`}
        confirmLabel="Enviar invitación"
        cancelLabel="Cancelar"
        tone="brand"
        icon={Megaphone}
        onCancel={() => {
          if (!submitting) setConfirmOpen(false);
        }}
        onConfirm={() => void createCampaign()}
      />
    </>
  );
};
