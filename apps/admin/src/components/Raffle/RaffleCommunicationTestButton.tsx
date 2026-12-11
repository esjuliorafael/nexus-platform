import React from "react";
import { FlaskConical } from "lucide-react";
import { apiRaffles } from "../../api";
import type {
  RaffleCommunicationTestTarget,
  RaffleParticipantCouponPurpose,
} from "../../types";
import { NexusCardButton } from "../ui/NexusButton";
import { NexusConfirmModal } from "../ui/NexusConfirmModal";

type CommunicationKind =
  | "DRAW_REMINDER"
  | "DATE_CHANGE"
  | "RAFFLE_INVITATION"
  | "PARTICIPANT_COUPON";

interface Props {
  raffleId: string;
  kind: CommunicationKind;
  showToast: (message: string, type?: "success" | "error") => void;
  disabled?: boolean;
  data?: {
    couponId?: number;
    purpose?: RaffleParticipantCouponPurpose;
    message?: string;
    instructions?: string;
  };
  className?: string;
}

const unavailableReason = (target: RaffleCommunicationTestTarget) => {
  if (target.reason === "MULTIPLE_ACTIVE_SUPERADMINS") {
    return "La prueba requiere un único superadmin activo.";
  }
  if (target.reason === "SUPERADMIN_PHONE_MISSING") {
    return "Agrega un teléfono al perfil del superadmin.";
  }
  if (target.reason === "SUPERADMIN_PHONE_INVALID") {
    return "El teléfono del superadmin no es válido.";
  }
  return "No hay un superadmin activo disponible para la prueba.";
};

export const RaffleCommunicationTestButton: React.FC<Props> = ({
  raffleId,
  kind,
  showToast,
  disabled = false,
  data,
  className = "",
}) => {
  const [target, setTarget] =
    React.useState<RaffleCommunicationTestTarget | null>(null);
  const [loadingTarget, setLoadingTarget] = React.useState(true);
  const [loadingError, setLoadingError] = React.useState(false);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const [sending, setSending] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    setLoadingTarget(true);
    setLoadingError(false);
    apiRaffles
      .getCommunicationTestTarget(raffleId)
      .then((response) => {
        if (active) setTarget(response);
      })
      .catch(() => {
        if (active) setLoadingError(true);
      })
      .finally(() => {
        if (active) setLoadingTarget(false);
      });
    return () => {
      active = false;
    };
  }, [raffleId]);

  const requiresMarketingConsent =
    kind === "RAFFLE_INVITATION" ||
    (kind === "PARTICIPANT_COUPON" && data?.purpose !== "DATE_CHANGE");
  const consentMissing =
    requiresMarketingConsent && !target?.marketingConsentGranted;
  const blocked =
    disabled ||
    loadingTarget ||
    sending ||
    !target?.available ||
    consentMissing;

  const sendTest = async () => {
    if (blocked || !target) return;
    try {
      setSending(true);
      await apiRaffles.sendCommunicationTest(raffleId, kind, data);
      setConfirmOpen(false);
      showToast(
        "Prueba en cola; la entrega depende del canal de WhatsApp.",
        "success",
      );
    } catch (error: any) {
      showToast(
        error?.response?.data?.message || "No se pudo encolar la prueba.",
        "error",
      );
    } finally {
      setSending(false);
    }
  };

  const detail = loadingTarget
    ? "Validando destinatario de prueba..."
    : loadingError
      ? "No se pudo validar el destinatario de prueba."
      : !target?.available
        ? unavailableReason(target!)
        : consentMissing
          ? "El superadmin no tiene consentimiento para recibir promociones."
          : `Prueba a ${target.displayName} · ${target.maskedPhone}`;

  return (
    <>
      <div
        className={`flex min-w-0 flex-col ${className}`}
        style={{ gap: "var(--space-xs)" }}
      >
        <NexusCardButton
          type="button"
          variant="secondary"
          icon={FlaskConical}
          className="w-full md:w-auto"
          disabled={blocked || loadingError}
          onClick={() => setConfirmOpen(true)}
        >
          Enviar prueba
        </NexusCardButton>
        <span className="text-label text-text-muted" aria-live="polite">
          {detail}
        </span>
      </div>

      <NexusConfirmModal
        isOpen={confirmOpen}
        title="¿Enviar WhatsApp de prueba?"
        message={`Se enviará un mensaje real a ${target?.displayName || "el superadmin"} (${target?.maskedPhone || "destino no disponible"}). ${kind === "RAFFLE_INVITATION" ? "La invitación usará la modalidad correspondiente al estado actual de la rifa." : "La prueba no iniciará ni modificará una campaña."}`}
        confirmLabel="Enviar prueba"
        cancelLabel="Cancelar"
        tone="warning"
        icon={FlaskConical}
        isLoading={sending}
        onCancel={() => {
          if (!sending) setConfirmOpen(false);
        }}
        onConfirm={() => void sendTest()}
      />
    </>
  );
};
