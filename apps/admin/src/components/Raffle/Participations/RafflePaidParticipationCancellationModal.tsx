import { useEffect, useState } from "react";
import { CircleX } from "lucide-react";
import {
  RafflePaidCancellationReason,
  RaffleParticipation,
} from "../../../types";
import { NexusAutonomousButton } from "../../ui/NexusButton";
import { NexusModal, NexusModalActions } from "../../ui/NexusModal";
import { NexusSelect, NexusTextarea } from "../../ui/NexusInputs";

const cancellationReasons: Array<{
  value: RafflePaidCancellationReason;
  label: string;
}> = [
  { value: "PAYMENT_NOT_RECEIVED", label: "Pago no recibido" },
  { value: "OPERATIONAL_PROTECTION", label: "Operación interna o de prueba" },
  { value: "DATA_ENTRY_ERROR", label: "Error de captura" },
  { value: "DUPLICATE", label: "Registro duplicado" },
  { value: "REFUND_OR_RETURN", label: "Devolución ya realizada" },
  { value: "OTHER", label: "Otro" },
];

interface RafflePaidParticipationCancellationModalProps {
  isOpen: boolean;
  participation: RaffleParticipation | null;
  isSubmitting: boolean;
  onClose: () => void;
  onConfirm: (data: {
    reason: RafflePaidCancellationReason;
    note: string | null;
  }) => void;
}

export function RafflePaidParticipationCancellationModal({
  isOpen,
  participation,
  isSubmitting,
  onClose,
  onConfirm,
}: RafflePaidParticipationCancellationModalProps) {
  const [reason, setReason] = useState<RafflePaidCancellationReason>(
    "PAYMENT_NOT_RECEIVED",
  );
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!isOpen) return;
    setReason("PAYMENT_NOT_RECEIVED");
    setNote("");
  }, [isOpen, participation?.id]);

  if (!participation) return null;

  const noteIsRequired = reason === "OTHER" || reason === "REFUND_OR_RETURN";
  const financialReconciliationRequired =
    participation.financialStatus !== "NOT_RECOGNIZED";
  const canSubmit =
    !isSubmitting &&
    !financialReconciliationRequired &&
    (!noteIsRequired || note.trim().length > 0);
  const currency = new Intl.NumberFormat("es-MX", {
    style: "currency",
    currency: "MXN",
  }).format(participation.total);

  return (
    <NexusModal
      isOpen={isOpen}
      onClose={onClose}
      title="Cancelar participación pagada"
      eyebrow="Liberar boletos"
      icon={CircleX}
      iconTone="danger"
      size="standard"
      zIndex={270}
      footer={
        <NexusModalActions className="w-full flex-col sm:flex-row">
          <NexusAutonomousButton
            type="button"
            variant="secondary"
            disabled={isSubmitting}
            onClick={onClose}
            className="w-full sm:flex-1"
          >
            Volver
          </NexusAutonomousButton>
          <NexusAutonomousButton
            type="button"
            variant="danger"
            disabled={!canSubmit}
            isLoading={isSubmitting}
            onClick={() =>
              onConfirm({
                reason,
                note: note.trim() || null,
              })
            }
            className="w-full sm:flex-1"
          >
            Cancelar y liberar boletos
          </NexusAutonomousButton>
        </NexusModalActions>
      }
    >
      <div className="flex flex-col" style={{ gap: "var(--space-md)" }}>
        <p className="text-secondary text-text-muted">
          Esta acción libera los boletos, pero no mueve ni devuelve dinero.
          Úsala si no se recibió el pago o si la devolución ya se completó y
          quedó registrada como no reconocida.
        </p>

        {financialReconciliationRequired && (
          <div
            role="alert"
            className="border border-amber-300 bg-amber-50 text-secondary text-amber-900"
            style={{
              borderRadius: "var(--radius-inner-visual)",
              padding: "var(--space-md)",
            }}
          >
            Primero ajusta el estado financiero a <strong>No reconocida</strong>
            y registra el motivo. Esto evita liberar una participación cuyo
            pago todavía se considera recibido.
          </div>
        )}

        <dl className="divide-y divide-border-main border-y border-border-main">
          <div className="flex flex-col py-[var(--space-sm)]">
            <dt className="text-metadata-label text-text-muted">Rifa</dt>
            <dd className="text-metadata-value text-text-main">
              {participation.raffleTitle}
            </dd>
          </div>
          <div className="grid grid-cols-1 gap-[var(--space-sm)] py-[var(--space-sm)] sm:grid-cols-2">
            <div>
              <dt className="text-metadata-label text-text-muted">
                Participante
              </dt>
              <dd className="text-metadata-value text-text-main">
                {participation.customerName}
              </dd>
            </div>
            <div>
              <dt className="text-metadata-label text-text-muted">
                Boleto(s) · total registrado
              </dt>
              <dd className="text-metadata-value text-text-main">
                {participation.ticketNumbers.join(", ")} · {currency}
              </dd>
            </div>
          </div>
        </dl>

        <NexusSelect
          label="Motivo de cancelación"
          value={reason}
          onChange={(event) =>
            setReason(event.target.value as RafflePaidCancellationReason)
          }
        >
          {cancellationReasons.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </NexusSelect>

        <NexusTextarea
          label={noteIsRequired ? "Nota de auditoría (obligatoria)" : "Nota de auditoría (opcional)"}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={500}
          rows={3}
          required={noteIsRequired}
          helperText={reason === "REFUND_OR_RETURN"
            ? "Anota la referencia o los datos de la devolución ya realizada."
            : "Quedará en el historial de actividad de la participación."}
        />
      </div>
    </NexusModal>
  );
}
