export type ChannelTemplateScope = "STORE" | "RAFFLES";

export type ChannelTemplateType =
  | "RESERVATION"
  | "PAYMENT_CONFIRMED"
  | "PAYMENT_REFUNDED"
  | "PAYMENT_RECOVERY"
  | "PAYMENT_INSTRUCTIONS"
  | "ORDER_ITEM_CHANGED"
  | "RESTORED"
  | "REMINDER"
  | "RELEASE"
  | "OPENING"
  | "DRAW_REMINDER"
  | "DATE_CHANGE"
  | "RAFFLE_INVITATION"
  | "RAFFLE_INVITATION_UPCOMING"
  | "RAFFLE_INVITATION_OPEN"
  | "RAFFLE_EARLY_ACCESS"
  | "PARTICIPANT_COUPON"
  | "RESULT_WINNER"
  | "RESULT_PARTICIPANTS"
  | "PARTICIPATION_LOOKUP_CODE"
  | "PARTICIPATION_LINK_MANUAL"
  | "MARKETING_SUBSCRIBED"
  | "MARKETING_UNSUBSCRIBED";

export type ChannelTemplateVersion =
  | "LEGACY"
  | "SIMPLIFIED"
  | "SIMPLIFIED_TICKET";

export type ChannelTemplateDefinition = {
  type: ChannelTemplateType;
  key: string;
  label: string;
  variables: string[];
  defaultContent?: string;
  baseKey?: string;
  isTemporaryFallback?: boolean;
  simplifiedOnly?: boolean;
};

export type ChannelTemplateGroup = {
  key: string;
  scope: ChannelTemplateScope;
  label: string;
  description: string;
  templates: ChannelTemplateDefinition[];
};

export type ChannelTemplateSection = {
  scope: ChannelTemplateScope;
  label: string;
  description: string;
  groups: ChannelTemplateGroup[];
};

const BANK_TEMPLATE_VARIABLES = [
  "{{bank_name}}",
  "{{bank_beneficiary}}",
  "{{bank_account}}",
  "{{bank_clabe}}",
  "{{bank_card}}",
];

export const CHANNEL_TEMPLATE_GROUPS: ChannelTemplateGroup[] = [
  {
    key: "store-reservations",
    scope: "STORE",
    label: "Apartado y seguimiento",
    description:
      "Creación, seguimiento, liberación y restauración de apartados.",
    templates: [
      {
        type: "RESERVATION",
        key: "whatsapp_global_store_res",
        label: "Apartado de orden",
        variables: [
          "{{greeting}}",
          "{{customer_name}}",
          "{{order_id}}",
          "{{item_list}}",
          "{{amount}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{time_store}}",
        ],
      },
      {
        type: "ORDER_ITEM_CHANGED",
        key: "whatsapp_global_store_item_changed",
        label: "Cambio de producto en orden",
        variables: [
          "{{customer_name}}",
          "{{order_id}}",
          "{{previous_product}}",
          "{{replacement_product}}",
          "{{due}}",
          "{{order_url}}",
        ],
        simplifiedOnly: true,
      },
      {
        type: "REMINDER",
        key: "whatsapp_global_store_reminder",
        label: "Recordatorio de pago",
        variables: [
          "{{greeting}}",
          "{{customer_name}}",
          "{{order_id}}",
          "{{item_list}}",
          "{{amount}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{time_remaining}}",
        ],
      },
      {
        type: "RELEASE",
        key: "whatsapp_global_store_rel",
        label: "Liberación de orden",
        variables: ["{{customer_name}}", "{{order_id}}", "{{item_list}}"],
      },
      {
        type: "RESTORED",
        key: "whatsapp_global_store_restored",
        label: "Apartado restaurado",
        variables: [
          "{{greeting}}",
          "{{customer_name}}",
          "{{order_id}}",
          "{{item_list}}",
          "{{amount}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{time_store}}",
        ],
      },
    ],
  },
  {
    key: "store-payments",
    scope: "STORE",
    label: "Pagos",
    description:
      "Desenlaces confirmados y recuperación de cobros no concretados.",
    templates: [
      {
        type: "PAYMENT_CONFIRMED",
        key: "whatsapp_global_store_pay",
        label: "Pago confirmado",
        variables: [
          "{{customer_name}}",
          "{{order_id}}",
          "{{item_list}}",
          "{{amount}}",
        ],
      },
      {
        type: "PAYMENT_INSTRUCTIONS",
        key: "whatsapp_global_store_payment_instructions",
        label: "Instrucciones de pago",
        variables: [
          "{{order_id}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{amount}}",
          "{{time_store}}",
          "{{order_url}}",
        ],
        simplifiedOnly: true,
      },
      {
        type: "PAYMENT_REFUNDED",
        key: "whatsapp_global_store_refunded",
        label: "Devolución de pago",
        variables: [
          "{{customer_name}}",
          "{{order_id}}",
          "{{item_list}}",
          "{{refund_amount}}",
          "{{refund_id}}",
          "{{refunded_at}}",
        ],
      },
      {
        type: "PAYMENT_RECOVERY",
        key: "whatsapp_global_store_payment_recovery",
        label: "Pago no concretado",
        variables: [
          "{{customer_name}}",
          "{{item_list}}",
          "{{amount}}",
          "{{expires_at}}",
          "{{recovery_url}}",
        ],
      },
    ],
  },
  {
    key: "raffle-opening",
    scope: "RAFFLES",
    label: "Apertura solicitada",
    description:
      "Aviso para personas que pidieron conocer el inicio de la participación.",
    templates: [
      {
        type: "OPENING",
        key: "whatsapp_global_raffle_opening",
        label: "Aviso de apertura",
        variables: ["{{raffle_name}}", "{{opening_date}}", "{{raffle_url}}"],
      },
    ],
  },
  {
    key: "raffle-participations",
    scope: "RAFFLES",
    label: "Participaciones",
    description: "Apartado, seguimiento y liberación de boletos.",
    templates: [
      {
        type: "RESERVATION",
        key: "whatsapp_global_raffle_res",
        label: "Apartado de boletos",
        variables: [
          "{{customer_name}}",
          "{{ticket_list}}",
          "{{raffle_name}}",
          "{{amount}}",
          "{{part_info}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{time_raffle}}",
        ],
      },
      {
        type: "RESTORED",
        key: "whatsapp_global_raffle_restored",
        label: "Apartado de boletos restaurado",
        variables: [
          "{{customer_name}}",
          "{{ticket_list}}",
          "{{raffle_name}}",
          "{{amount}}",
          "{{part_info}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{time_raffle}}",
        ],
      },
      {
        type: "REMINDER",
        key: "whatsapp_global_raffle_reminder",
        label: "Recordatorio de pago",
        variables: [
          "{{customer_name}}",
          "{{ticket_list}}",
          "{{raffle_name}}",
          "{{amount}}",
          "{{part_info}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{time_remaining}}",
        ],
      },
      {
        type: "RELEASE",
        key: "whatsapp_global_raffle_rel",
        label: "Liberación de boletos",
        variables: ["{{customer_name}}", "{{ticket_list}}", "{{raffle_name}}"],
      },
    ],
  },
  {
    key: "raffle-payments",
    scope: "RAFFLES",
    label: "Pagos",
    description:
      "Desenlaces confirmados y recuperación de cobros no concretados.",
    templates: [
      {
        type: "PAYMENT_CONFIRMED",
        key: "whatsapp_global_raffle_pay",
        label: "Pago confirmado",
        variables: [
          "{{customer_name}}",
          "{{ticket_list}}",
          "{{raffle_name}}",
          "{{amount}}",
          "{{part_info}}",
        ],
      },
      {
        type: "PAYMENT_INSTRUCTIONS",
        key: "whatsapp_global_raffle_payment_instructions",
        label: "Instrucciones de pago",
        variables: [
          "{{raffle_name}}",
          ...BANK_TEMPLATE_VARIABLES,
          "{{amount}}",
          "{{time_raffle}}",
          "{{participation_url}}",
        ],
        simplifiedOnly: true,
      },
      {
        type: "PAYMENT_RECOVERY",
        key: "whatsapp_global_raffle_payment_recovery",
        label: "Pago no concretado",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{ticket_list}}",
          "{{amount}}",
          "{{part_info}}",
          "{{expires_at}}",
          "{{recovery_url}}",
        ],
      },
      {
        type: "PAYMENT_REFUNDED",
        key: "whatsapp_global_raffle_refunded",
        label: "Devolución de participación",
        variables: [
          "{{customer_name}}",
          "{{ticket_list}}",
          "{{raffle_name}}",
          "{{refund_amount}}",
          "{{part_info}}",
          "{{refund_id}}",
          "{{refunded_at}}",
        ],
      },
    ],
  },
  {
    key: "raffle-results",
    scope: "RAFFLES",
    label: "Resultados",
    description:
      "Comunicación a ganadores y participantes después de la resolución.",
    templates: [
      {
        type: "DRAW_REMINDER",
        key: "whatsapp_global_raffle_draw_reminder",
        label: "Recordatorio de la rifa",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{raffle_date}}",
          "{{ticket_list}}",
          "{{participation_rule}}",
          "{{prize_list}}",
          "{{winning_rule}}",
        ],
      },
      {
        type: "DATE_CHANGE",
        key: "whatsapp_global_raffle_date_change",
        label: "Cambio de fecha de la rifa",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{raffle_date}}",
          "{{status_note}}",
          "{{participation_url}}",
        ],
        defaultContent:
          "Hola, {{customer_name}}. 📅\n\nLa fecha de la rifa “{{raffle_name}}” cambió.\n\n🗓️ Nueva fecha y hora:\n{{raffle_date}}\n\n{{status_note}}\n\n🔎 Consulta el detalle completo de tu participación en el botón Ver participación.\n\n{{participation_url}}\n\nGracias por participar.",
      },
      {
        type: "RESULT_WINNER",
        key: "whatsapp_global_raffle_winner",
        label: "Ganador de la rifa",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{prize_list}}",
          "{{winning_number_list}}",
          "{{ticket_list}}",
          "{{raffle_url}}",
        ],
      },
      {
        type: "RESULT_PARTICIPANTS",
        key: "whatsapp_global_raffle_results",
        label: "Resultados de la rifa",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{result_list}}",
          "{{raffle_url}}",
        ],
      },
    ],
  },
  {
    key: "raffle-verification",
    scope: "RAFFLES",
    label: "Consulta",
    description: "Enlace privado para consultar tus participaciones.",
    templates: [
      {
        type: "PARTICIPATION_LOOKUP_CODE",
        key: "whatsapp_global_raffle_participation_lookup",
        label: "Consulta de participación",
        variables: ["{{participation_url}}"],
        simplifiedOnly: true,
        defaultContent: `\u{1F50E} Recibimos tu solicitud para consultar tus participaciones.\n\nConsulta tus boletos y su estado desde el botón Ver participación:\n\n{{participation_url}}`,
      },
      {
        type: "PARTICIPATION_LINK_MANUAL",
        key: "whatsapp_global_raffle_participation_link_manual",
        label: "Enlace privado de participación",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{participation_url}}",
        ],
        simplifiedOnly: true,
        defaultContent: `Hola, {{customer_name}}. Te compartimos el enlace privado para consultar tu participación en la rifa "{{raffle_name}}".\n\nRevisa tus boletos y su estado desde el botón Ver participación:\n\n{{participation_url}}`,
      },
    ],
  },
  {
    key: "raffle-preferences",
    scope: "RAFFLES",
    label: "Preferencias de WhatsApp",
    description: "Confirmaciones automáticas al activar o detener novedades.",
    templates: [
      {
        type: "MARKETING_SUBSCRIBED",
        key: "whatsapp_global_marketing_subscribed",
        label: "Confirmación de alta",
        variables: ["{{customer_name}}"],
      },
      {
        type: "MARKETING_UNSUBSCRIBED",
        key: "whatsapp_global_marketing_unsubscribed",
        label: "Confirmación de baja",
        variables: ["{{customer_name}}"],
      },
    ],
  },
  {
    key: "raffle-promotion",
    scope: "RAFFLES",
    label: "Promoción",
    description:
      "Invitaciones según la disponibilidad de la rifa y promociones autorizadas.",
    templates: [
      {
        type: "RAFFLE_INVITATION_UPCOMING",
        key: "whatsapp_global_raffle_invitation_upcoming",
        label: "Invitación: próxima apertura",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{raffle_description}}",
          "{{raffle_extra}}",
          "{{opening_date}}",
          "{{ticket_price}}",
          "{{raffle_url}}",
        ],
        defaultContent: `¡Hola, {{customer_name}}! 🎟️

La “{{raffle_name}}” abrirá pronto.

ℹ️ {{raffle_description}}

{{raffle_extra}}

📅 Apertura pública: {{opening_date}}
💰 Precio por boleto: \${{ticket_price}} MXN

🔎 Consulta los detalles y conoce los premios desde este enlace:

{{raffle_url}}`,
      },
      {
        type: "RAFFLE_INVITATION_OPEN",
        key: "whatsapp_global_raffle_invitation_open",
        label: "Invitación: rifa abierta",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{raffle_description}}",
          "{{raffle_extra}}",
          "{{ticket_price}}",
          "{{raffle_url}}",
        ],
        defaultContent: `¡Hola, {{customer_name}}! 🎟️

La “{{raffle_name}}” ya está abierta. ¡Te invitamos a participar!

ℹ️ {{raffle_description}}

{{raffle_extra}}

💰 Precio por boleto: \${{ticket_price}} MXN

🔎 Conoce los premios y selecciona tus boletos desde este enlace:

{{raffle_url}}`,
      },
      {
        type: "RAFFLE_EARLY_ACCESS",
        key: "whatsapp_global_raffle_early_access",
        label: "Invitación con acceso anticipado",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{raffle_description}}",
          "{{raffle_extra}}",
          "{{opening_date}}",
          "{{ticket_price}}",
          "{{access_code}}",
          "{{raffle_url}}",
        ],
        defaultContent: `¡Hola, {{customer_name}}! 🎟️

Tienes acceso anticipado a la “{{raffle_name}}”.

ℹ️ {{raffle_description}}

{{raffle_extra}}

📅 Apertura pública: {{opening_date}}
💰 Precio por boleto: \${{ticket_price}} MXN

🔑 Código de acceso anticipado: {{access_code}}

🔎 Abre la rifa desde este enlace, ingresa el código y selecciona tus boletos antes de la apertura pública:

{{raffle_url}}`,
      },
      {
        type: "PARTICIPANT_COUPON",
        key: "whatsapp_global_raffle_participant_coupon",
        label: "Cupón para participantes",
        variables: [
          "{{customer_name}}",
          "{{raffle_name}}",
          "{{message}}",
          "{{coupon_code}}",
          "{{coupon_amount}}",
          "{{instructions}}",
          "{{coupon_expires_at}}",
        ],
      },
    ],
  },
];

const RAFFLE_TICKET_TEMPLATE_TYPES = new Set<ChannelTemplateType>([
  "RESERVATION",
  "RESTORED",
  "REMINDER",
  "RELEASE",
  "PAYMENT_CONFIRMED",
  "PAYMENT_RECOVERY",
  "PAYMENT_REFUNDED",
  "DRAW_REMINDER",
  "RESULT_WINNER",
]);

const SIMPLIFIED_STORE_TEMPLATE_CONTENT: Partial<
  Record<ChannelTemplateType, string>
> = {
  RESERVATION: `¡Hola, {{customer_name}}! ✅

Recibimos tu orden #{{order_id}}.

💰 Total: \${{amount}} MXN
⏳ Plazo de pago: {{time_store}}

🏦 Si pagarás por depósito o transferencia, responde PAGOS para recibir los datos bancarios de esta orden.

🔎 Consulta los productos, el estado de tu orden y las instrucciones de pago en el botón Ver orden.

{{order_url}}`,
  PAYMENT_INSTRUCTIONS: `Para completar el pago de tu orden #{{order_id}}, usa los siguientes datos:

🏦 Datos para el pago:
Banco: {{bank_name}}
Beneficiario: {{bank_beneficiary}}
No. cuenta: {{bank_account}}
CLABE: {{bank_clabe}}
Tarjeta: {{bank_card}}

💰 Total pendiente: \${{amount}} MXN
⏳ Tiempo disponible para pagar: {{time_store}}

📎 Después de realizar el pago, envía tu comprobante por este medio.

🔎 Consulta el detalle de tu pedido en este enlace:

{{order_url}}`,
  RELEASE: `Hola, {{customer_name}}. \u26a0\uFE0F

Tu apartado de la orden #{{order_id}} fue liberado porque concluy\u00f3 el plazo de pago.

La orden ya no est\u00e1 reservada.

Si realizaste el pago, escr\u00edbenos por este medio para revisar tu caso.

🔎 Consulta el estado y los detalles de tu orden en el bot\u00f3n Ver orden:

{{order_url}}`,
  RESTORED: `¡Hola, {{customer_name}}! 🔄

El apartado de tu orden #{{order_id}} fue restaurado correctamente. ✅

💰 Total pendiente: \${{amount}} MXN
🕒 Plazo de pago: {{time_store}}

🔎 Consulta el estado y las instrucciones de pago en el bot\u00f3n Ver orden:

{{order_url}}`,
  REMINDER: `¡Hola, {{customer_name}}! ⏳

Tu orden #{{order_id}} contin\u00faa pendiente de pago.

💰 Total pendiente: \${{amount}} MXN
⏱️ Tiempo restante: {{time_remaining}}

🔎 Consulta el estado y las instrucciones de pago en el bot\u00f3n Ver orden:

{{order_url}}`,
  PAYMENT_CONFIRMED: `¡Hola, {{customer_name}}! ✅

El pago de tu orden #{{order_id}} fue confirmado correctamente.

💰 Total pagado: \${{amount}} MXN

🔎 Consulta el estado y los detalles de tu orden en el bot\u00f3n Ver orden:

{{order_url}}`,
  PAYMENT_REFUNDED: `Hola, {{customer_name}}. ↩️

La devoluci\u00f3n de tu orden #{{order_id}} fue procesada correctamente.

💰 Monto devuelto: \${{refund_amount}} MXN

🔎 Consulta los detalles de tu orden en el bot\u00f3n Ver orden:

{{order_url}}`,
  PAYMENT_RECOVERY: `Hola, {{customer_name}}. ⚠️

No pudimos confirmar el pago de tu orden.
No se realiz\u00f3 ning\u00fan cobro.

⏳ Puedes reintentar antes de {{expires_at}} en el bot\u00f3n Reintentar pago:

{{recovery_url}}`,
  ORDER_ITEM_CHANGED: `Hola, {{customer_name}}. Actualizamos tu orden #{{order_id}} a solicitud tuya.

{{previous_product}} fue sustituido por {{replacement_product}}.

{{due}}

Consulta los detalles actualizados en el botón Ver orden:

{{order_url}}`,
};

const SIMPLIFIED_STORE_TEMPLATE_VARIABLES: Partial<
  Record<ChannelTemplateType, string[]>
> = {
  RESERVATION: [
    "{{customer_name}}",
    "{{order_id}}",
    "{{amount}}",
    "{{time_store}}",
    "{{order_url}}",
  ],
  PAYMENT_INSTRUCTIONS: [
    "{{order_id}}",
    "{{bank_name}}",
    "{{bank_beneficiary}}",
    "{{bank_account}}",
    "{{bank_clabe}}",
    "{{bank_card}}",
    "{{amount}}",
    "{{time_store}}",
    "{{order_url}}",
  ],
  RESTORED: [
    "{{customer_name}}",
    "{{order_id}}",
    "{{amount}}",
    "{{time_store}}",
    "{{order_url}}",
  ],
  REMINDER: [
    "{{customer_name}}",
    "{{order_id}}",
    "{{amount}}",
    "{{time_remaining}}",
    "{{order_url}}",
  ],
  RELEASE: ["{{customer_name}}", "{{order_id}}", "{{order_url}}"],
  PAYMENT_CONFIRMED: [
    "{{customer_name}}",
    "{{order_id}}",
    "{{amount}}",
    "{{order_url}}",
  ],
  PAYMENT_REFUNDED: [
    "{{customer_name}}",
    "{{order_id}}",
    "{{refund_amount}}",
    "{{order_url}}",
  ],
  PAYMENT_RECOVERY: [
    "{{customer_name}}",
    "{{amount}}",
    "{{expires_at}}",
    "{{recovery_url}}",
  ],
  ORDER_ITEM_CHANGED: [
    "{{customer_name}}",
    "{{order_id}}",
    "{{previous_product}}",
    "{{replacement_product}}",
    "{{due}}",
    "{{order_url}}",
  ],
};

const variantKey = (
  type: ChannelTemplateType,
  variant: "simple" | "opportunities",
) => `whatsapp_global_raffle_${type.toLowerCase()}_${variant}`;

const raffleCloudTemplateDefaults: Partial<
  Record<ChannelTemplateType, string>
> = {
  RESERVATION: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Tu participaci\u00f3n en la \u201c{{raffle_name}}\u201d qued\u00f3 apartada correctamente. \u2705

\u{1F3AB} Boletos seleccionados:

{{ticket_list}}

Total pendiente: \${{amount}} MXN

\u23f3 Tienes {{time_raffle}} para realizar tu dep\u00f3sito o transferencia y enviarnos el comprobante por este medio.

\u{1F3E6} Informaci\u00f3n para tu pago:

Banco: {{bank_name}}
Beneficiario: {{bank_beneficiary}}
No. Cuenta: {{bank_account}}
CLABE: {{bank_clabe}}
Tarjeta: {{bank_card}}

Cuando recibamos tu comprobante, nuestro equipo validar\u00e1 el pago para confirmar tu participaci\u00f3n.

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}

\u00a1Gracias por participar y mucha suerte! \u{1F340}`,
  RESTORED: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Tu participaci\u00f3n en la \u201c{{raffle_name}}\u201d fue restaurada correctamente. \u2705

\u{1F3AB} Boletos seleccionados:

{{ticket_list}}

Total pendiente: \${{amount}} MXN

\u23f3 Tienes {{time_raffle}} para realizar tu dep\u00f3sito o transferencia.

\u{1F3E6} Informaci\u00f3n para tu pago:

Banco: {{bank_name}}
Beneficiario: {{bank_beneficiary}}
No. Cuenta: {{bank_account}}
CLABE: {{bank_clabe}}
Tarjeta: {{bank_card}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}`,
  REMINDER: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Te recordamos que tu participaci\u00f3n en la \u201c{{raffle_name}}\u201d sigue pendiente de pago.

\u{1F3AB} Boletos seleccionados:

{{ticket_list}}

Total pendiente: \${{amount}} MXN

\u23f3 Tiempo restante: {{time_remaining}}

\u{1F3E6} Informaci\u00f3n para tu pago:

Banco: {{bank_name}}
Beneficiario: {{bank_beneficiary}}
No. Cuenta: {{bank_account}}
CLABE: {{bank_clabe}}
Tarjeta: {{bank_card}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}`,
  RELEASE: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

El plazo de pago de tu participaci\u00f3n en la \u201c{{raffle_name}}\u201d termin\u00f3 y los boletos fueron liberados.

\u{1F3AB} Boletos liberados:

{{ticket_list}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}`,
  PAYMENT_CONFIRMED: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Tu pago para la \u201c{{raffle_name}}\u201d fue confirmado correctamente. \u2705

\u{1F3AB} Boletos participantes:

{{ticket_list}}

Total pagado: \${{amount}} MXN

Tus n\u00fameros ya est\u00e1n participando en la rifa.

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}

\u00a1Muchas gracias y mucha suerte! \u{1F340}\u2728`,
  PAYMENT_RECOVERY: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

No pudimos confirmar el pago para la \u201c{{raffle_name}}\u201d. No se realiz\u00f3 ning\u00fan cobro.

\u{1F3AB} Boletos seleccionados:

{{ticket_list}}

Total: \${{amount}} MXN

Puedes reintentar el pago antes de {{expires_at}}:

{{recovery_url}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}`,
  PAYMENT_REFUNDED: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

La devoluci\u00f3n de tu participaci\u00f3n en la \u201c{{raffle_name}}\u201d fue procesada correctamente.

\u{1F3AB} Boletos involucrados:

{{ticket_list}}

Monto devuelto: \${{refund_amount}} MXN
Referencia: {{refund_id}}
Fecha: {{refunded_at}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}`,
  DRAW_REMINDER: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Hoy se define el resultado de la \u201c{{raffle_name}}\u201d. \u{1F340}

\u{1F3AB} Tus boletos participantes:

{{ticket_list}}

\u{1F3C6} Premios en juego:

{{prize_list}}

\u{1F4C5} Resultado de la rifa:

{{participation_rule}}

{{winning_rule}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}

\u00a1Mucha suerte! \u2728`,
  PARTICIPANT_COUPON: `\u00a1Hola, {{customer_name}}! \u{1F381}

{{message}}

Cupón: {{coupon_code}}
Descuento: {{coupon_amount}}

{{instructions}}

Válido hasta {{coupon_expires_at}}.

\u00a1Gracias por participar en {{raffle_name}}!`,
  RESULT_WINNER: `\u00a1Hola, {{customer_name}}! \u{1F3C6}

\u00a1Felicidades! Ganaste en la \u201c{{raffle_name}}\u201d.

Premio(s):

{{prize_list}}

Resultado(s):

{{winning_number_list}}

\u{1F3AB} Boleto(s) ganador(es):

{{ticket_list}}

Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}

Nos comunicaremos contigo para coordinar la entrega.`,
};

const getRaffleCloudTemplateDefault = (
  type: ChannelTemplateType,
  variant: "simple" | "opportunities",
) => {
  const base = raffleCloudTemplateDefaults[type] || "";
  if (variant === "simple") return base;

  const opportunityRule =
    "Cada boleto participa con {{opportunity_count}} n\u00fameros: el n\u00famero que eliges y {{additional_opportunity_count}} oportunidades adicionales.";

  return base.replace(
    "{{ticket_list}}",
    `{{ticket_list}}\n\n${opportunityRule}`,
  );
};

const SIMPLIFIED_RAFFLE_TEMPLATE_CONTENT: Partial<
  Record<ChannelTemplateType, string>
> = {
  RAFFLE_INVITATION_UPCOMING: `¡Hola, {{customer_name}}! 🎟️

La “{{raffle_name}}” abrirá pronto.

ℹ️ {{raffle_description}}

{{raffle_extra}}

📅 Apertura pública: {{opening_date}}
💰 Precio por boleto: \${{ticket_price}} MXN

🔎 Consulta los detalles y conoce los premios desde este enlace:

{{raffle_url}}`,
  RAFFLE_INVITATION_OPEN: `¡Hola, {{customer_name}}! 🎟️

La “{{raffle_name}}” ya está abierta. ¡Te invitamos a participar!

ℹ️ {{raffle_description}}

{{raffle_extra}}

💰 Precio por boleto: \${{ticket_price}} MXN

🔎 Conoce los premios y selecciona tus boletos desde este enlace:

{{raffle_url}}`,
  RAFFLE_EARLY_ACCESS: `¡Hola, {{customer_name}}! 🎟️

Tienes acceso anticipado a la “{{raffle_name}}”.

ℹ️ {{raffle_description}}

{{raffle_extra}}

📅 Apertura pública: {{opening_date}}
💰 Precio por boleto: \${{ticket_price}} MXN

🔑 Código de acceso anticipado: {{access_code}}

🔎 Abre la rifa desde este enlace, ingresa el código y selecciona tus boletos antes de la apertura pública:

{{raffle_url}}`,
  PARTICIPANT_COUPON: `\u00a1Hola, {{customer_name}}! \u{1F381}

{{message}}

Cupón: {{coupon_code}}
Descuento: {{coupon_amount}}

{{instructions}}

Válido hasta {{coupon_expires_at}}.

\u00a1Gracias por participar en {{raffle_name}}!`,
  PARTICIPATION_LOOKUP_CODE: `\u{1F50E} Recibimos tu solicitud para consultar tus participaciones.

Consulta tus boletos y su estado desde el bot\u00f3n Ver participaci\u00f3n:

{{participation_url}}`,
  PARTICIPATION_LINK_MANUAL: `Hola, {{customer_name}}. Te compartimos el enlace privado para consultar tu participación en la rifa "{{raffle_name}}".

Revisa tus boletos y su estado desde el botón Ver participación:

{{participation_url}}`,
  PAYMENT_INSTRUCTIONS: `Te compartimos la información para completar el pago de tu participación en "{{raffle_name}}":

🏦 Datos para el pago:
Banco: {{bank_name}}
Beneficiario: {{bank_beneficiary}}
No. cuenta: {{bank_account}}
CLABE: {{bank_clabe}}
Tarjeta: {{bank_card}}

💳 Total pendiente: \${{amount}} MXN
⏳ Realiza el pago dentro de {{time_raffle}}.

📎 Después de realizar el pago, envíanos tu comprobante por este medio.
🔎 Consulta tus boletos y el estado de tu participación en el botón Ver participación.

{{participation_url}}`,
  RESERVATION: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Tu participaci\u00f3n qued\u00f3 apartada correctamente. \u2705

{{part_info}}

\u{1F4B0} Total pendiente: \${{amount}} MXN

\u23f3 Tienes {{time_raffle}} para realizar tu dep\u00f3sito o transferencia y enviarnos el comprobante por este medio.

\u{1F50E} Consulta el detalle completo de tu participaci\u00f3n y las instrucciones en el bot\u00f3n Ver participaci\u00f3n:

{{participation_url}}

\u00a1Gracias por participar!`,
  RESTORED: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Tu participaci\u00f3n fue restaurada correctamente. \u2705

{{part_info}}

\u{1F4B0} Total pendiente: \${{amount}} MXN

\u23f3 Tienes {{time_raffle}} para realizar tu dep\u00f3sito o transferencia.

\u{1F50E} Consulta el detalle completo de tu participaci\u00f3n en Ver participaci\u00f3n:

{{participation_url}}

\u00a1Gracias por participar!`,
  REMINDER: `\u00a1Hola, {{customer_name}}! \u23f3

Tu participaci\u00f3n contin\u00faa apartada y pendiente de pago.

{{part_info}}

\u{1F4B0} Total pendiente: \${{amount}} MXN

\u{1F3E6} Informaci\u00f3n para tu pago:

Banco: {{bank_name}}
Beneficiario: {{bank_beneficiary}}
No. Cuenta: {{bank_account}}
CLABE: {{bank_clabe}}
Tarjeta: {{bank_card}}

\u23f0 Tiempo restante: {{time_remaining}}

\u{1F50E} Consulta el detalle completo de tu participaci\u00f3n en Ver participaci\u00f3n:

{{participation_url}}`,
  DRAW_REMINDER: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Te recordamos que la rifa \u201c{{raffle_name}}\u201d se realizar\u00e1 el:

\u{1F4C5} {{raffle_date}}

Tu participaci\u00f3n contin\u00faa registrada para este sorteo. \u{1F340}

\u{1F50E} Consulta el detalle de tu participaci\u00f3n en Ver participaci\u00f3n:

{{participation_url}}

\u00a1Mucha suerte!`,
  RAFFLE_INVITATION: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Te invitamos a participar en la \u201c{{raffle_name}}\u201d.

\u2139\uFE0F {{raffle_description}}

{{raffle_extra}}

\u{1F4C5} Apertura: {{opening_date}}
\u{1F4B0} Precio por boleto: \${{ticket_price}} MXN

\u{1F50E} Consulta los detalles, conoce los premios y selecciona tus boletos.

{{raffle_url}}`,
  RELEASE: `Hola, {{customer_name}}. \u{1F513}

Tu participaci\u00f3n fue liberada porque concluy\u00f3 el tiempo disponible para confirmar el pago. \u23f3

\u{1F50E} Si todav\u00eda quieres participar, consulta tu participaci\u00f3n para revisar si puede restaurarse o visita la rifa para elegir nuevos boletos:

{{participation_url}}

Si necesitas ayuda, escr\u00edbenos por este medio.`,
  PAYMENT_CONFIRMED: `\u00a1Hola, {{customer_name}}! \u{1F39F}\u{FE0F}

Tu pago fue confirmado correctamente. \u2705

{{part_info}}

\u{1F4B3} Total pagado: \${{amount}} MXN

\u{1F50E} Consulta el detalle completo de tu participaci\u00f3n en Ver participaci\u00f3n:

{{participation_url}}

\u00a1Gracias por participar!`,
  PAYMENT_RECOVERY: `Hola, {{customer_name}}. \u26a0\uFE0F

No pudimos confirmar el pago. No se realiz\u00f3 ning\u00fan cobro.

{{part_info}}

\u{1F504} Puedes reintentar antes de {{expires_at}} usando el bot\u00f3n Reintentar pago:

{{recovery_url}}
`,
  PAYMENT_REFUNDED: `Hola, {{customer_name}}. \u21a9\uFE0F

La devoluci\u00f3n de tu participaci\u00f3n fue procesada correctamente.

{{part_info}}

\u{1F4B0} Monto devuelto: \${{refund_amount}} MXN
\u{1F4C4} Referencia: {{refund_id}}

\u{1F50E} Consulta el detalle de tu participaci\u00f3n:

{{participation_url}}`,
  RESULT_WINNER: `\u00a1Felicidades, {{customer_name}}! \u{1F3C6}

El resultado de tu participaci\u00f3n en "{{raffle_name}}" ya est\u00e1 disponible.

Tu participaci\u00f3n result\u00f3 ganadora. \u2705

\u{1F50E} Consulta el lugar, el premio y el n\u00famero ganador en el bot\u00f3n Ver participaci\u00f3n:

{{participation_url}}`,
  RESULT_PARTICIPANTS: `Hola, {{customer_name}}. \ud83d\udce3

Los resultados de la rifa "{{raffle_name}}" ya fueron publicados. \u2705

Consulta el resultado oficial y los n\u00fameros ganadores en el bot\u00f3n Ver resultados:

{{raffle_url}}

Gracias por participar.`,
};

const SIMPLIFIED_TEMPLATE_VARIABLES: Partial<
  Record<ChannelTemplateType, string[]>
> = {
  PARTICIPATION_LOOKUP_CODE: ["{{participation_url}}"],
  PARTICIPATION_LINK_MANUAL: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{participation_url}}",
  ],
  PAYMENT_INSTRUCTIONS: [
    "{{raffle_name}}",
    ...BANK_TEMPLATE_VARIABLES,
    "{{amount}}",
    "{{time_raffle}}",
    "{{participation_url}}",
  ],
  RESERVATION: [
    "{{customer_name}}",
    "{{amount}}",
    "{{part_info}}",
    "{{time_raffle}}",
    "{{participation_url}}",
  ],
  RESTORED: [
    "{{customer_name}}",
    "{{amount}}",
    "{{part_info}}",
    "{{time_raffle}}",
    "{{participation_url}}",
  ],
  REMINDER: [
    "{{customer_name}}",
    "{{amount}}",
    "{{part_info}}",
    ...BANK_TEMPLATE_VARIABLES,
    "{{time_remaining}}",
    "{{participation_url}}",
  ],
  DRAW_REMINDER: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{raffle_date}}",
    "{{participation_url}}",
  ],
  RAFFLE_INVITATION: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{raffle_description}}",
    "{{raffle_extra}}",
    "{{opening_date}}",
    "{{ticket_price}}",
    "{{access_code}}",
    "{{raffle_url}}",
  ],
  RAFFLE_INVITATION_UPCOMING: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{raffle_description}}",
    "{{raffle_extra}}",
    "{{opening_date}}",
    "{{ticket_price}}",
    "{{raffle_url}}",
  ],
  RAFFLE_INVITATION_OPEN: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{raffle_description}}",
    "{{raffle_extra}}",
    "{{ticket_price}}",
    "{{raffle_url}}",
  ],
  RAFFLE_EARLY_ACCESS: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{raffle_description}}",
    "{{raffle_extra}}",
    "{{opening_date}}",
    "{{ticket_price}}",
    "{{access_code}}",
    "{{raffle_url}}",
  ],
  PARTICIPANT_COUPON: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{message}}",
    "{{coupon_code}}",
    "{{coupon_amount}}",
    "{{instructions}}",
    "{{coupon_expires_at}}",
  ],
  RELEASE: ["{{customer_name}}", "{{participation_url}}"],
  PAYMENT_CONFIRMED: [
    "{{customer_name}}",
    "{{amount}}",
    "{{part_info}}",
    "{{participation_url}}",
  ],
  PAYMENT_RECOVERY: [
    "{{customer_name}}",
    "{{part_info}}",
    "{{expires_at}}",
    "{{recovery_url}}",
  ],
  PAYMENT_REFUNDED: [
    "{{customer_name}}",
    "{{refund_amount}}",
    "{{part_info}}",
    "{{refund_id}}",
    "{{participation_url}}",
  ],
  RESULT_WINNER: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{participation_url}}",
  ],
  RESULT_PARTICIPANTS: [
    "{{customer_name}}",
    "{{raffle_name}}",
    "{{raffle_url}}",
  ],
};

export const getTemplateStorageKey = (
  template: ChannelTemplateDefinition,
  version: ChannelTemplateVersion,
) => (version === "LEGACY" ? template.key : `${template.key}_simplified`);

export const getTemplateActiveVersionKey = (
  template: ChannelTemplateDefinition,
  provider: "EVOLUTION" | "CLOUD",
  ownerKey: string,
) =>
  `${template.key}_active_version_${provider.toLowerCase()}_${ownerKey === "principal" ? "principal" : ownerKey.replace(/^channel:/, "channel_")}`;

export const getTemplateVariantContent = (
  template: ChannelTemplateDefinition,
  version: ChannelTemplateVersion,
  scope?: ChannelTemplateScope,
) =>
  version !== "LEGACY"
    ? scope === "RAFFLES"
      ? SIMPLIFIED_RAFFLE_TEMPLATE_CONTENT[template.type] || ""
      : scope === "STORE"
        ? SIMPLIFIED_STORE_TEMPLATE_CONTENT[template.type] || ""
        : ""
    : template.simplifiedOnly
      ? ""
      : template.defaultContent || "";

export const getTemplateVariantVariables = (
  template: ChannelTemplateDefinition,
  version: ChannelTemplateVersion,
  scope?: ChannelTemplateScope,
) => {
  if (version !== "LEGACY" && (scope === "RAFFLES" || scope === "STORE")) {
    const simplifiedVariables =
      scope === "RAFFLES"
        ? SIMPLIFIED_TEMPLATE_VARIABLES[template.type]
        : SIMPLIFIED_STORE_TEMPLATE_VARIABLES[template.type];
    if (simplifiedVariables) return simplifiedVariables;
    return [];
  }
  const content = getTemplateVariantContent(template, version, scope);
  if (!content) return template.variables;
  const variables = Array.from(
    content.matchAll(/\{\{([a-z][a-z0-9_]*)\}\}/g),
    (match) => `{{${match[1]}}}`,
  );
  return variables.filter(
    (variable, index) => variables.indexOf(variable) === index,
  );
};

export const getChannelTemplateEditorContent = (
  template: ChannelTemplateDefinition,
  config: Record<string, string>,
  version: ChannelTemplateVersion = "LEGACY",
  scope?: ChannelTemplateScope,
) => {
  const saved = config[getTemplateStorageKey(template, version)]?.trim();
  const content = saved || getTemplateVariantContent(template, version, scope);
  if (version !== "LEGACY") return content;
  return content.replace(
    /\n*Consulta el detalle de tu participaci[^\n]*:\s*\n\s*\{\{participation_url\}\}\s*/i,
    "",
  );
};

const TEMPLATE_ORDER_BY_GROUP: Record<string, ChannelTemplateType[]> = {
  "store-reservations": [
    "RESERVATION",
    "PAYMENT_INSTRUCTIONS",
    "ORDER_ITEM_CHANGED",
    "RESTORED",
    "REMINDER",
    "RELEASE",
  ],
  "store-payments": [
    "PAYMENT_CONFIRMED",
    "PAYMENT_RECOVERY",
    "PAYMENT_REFUNDED",
  ],
  "raffle-participations": ["RESERVATION", "RESTORED", "REMINDER", "RELEASE"],
  "raffle-payments": [
    "PAYMENT_CONFIRMED",
    "PAYMENT_RECOVERY",
    "PAYMENT_REFUNDED",
  ],
  "raffle-results": ["DRAW_REMINDER", "RESULT_WINNER", "RESULT_PARTICIPANTS"],
  "raffle-verification": [
    "PARTICIPATION_LOOKUP_CODE",
    "PARTICIPATION_LINK_MANUAL",
  ],
  "raffle-preferences": ["MARKETING_SUBSCRIBED", "MARKETING_UNSUBSCRIBED"],
  "raffle-promotion": [
    "RAFFLE_INVITATION_UPCOMING",
    "RAFFLE_INVITATION_OPEN",
    "RAFFLE_EARLY_ACCESS",
    "PARTICIPANT_COUPON",
  ],
};

const TEMPLATE_GROUP_ORDER: Record<ChannelTemplateScope, string[]> = {
  STORE: ["store-reservations", "store-payments"],
  RAFFLES: [
    "raffle-opening",
    "raffle-participations",
    "raffle-payments",
    "raffle-results",
    "raffle-verification",
    "raffle-preferences",
    "raffle-promotion",
  ],
};

const orderTemplateGroups = (scope: ChannelTemplateScope) =>
  CHANNEL_TEMPLATE_GROUPS.filter(
    (group) => group.scope === scope && group.templates.length > 0,
  )
    .sort(
      (left, right) =>
        TEMPLATE_GROUP_ORDER[scope].indexOf(left.key) -
        TEMPLATE_GROUP_ORDER[scope].indexOf(right.key),
    )
    .map((group) => {
      const order = TEMPLATE_ORDER_BY_GROUP[group.key] || [];
      return {
        ...group,
        templates: [...group.templates].sort(
          (left, right) => order.indexOf(left.type) - order.indexOf(right.type),
        ),
      };
    });

export const CHANNEL_TEMPLATE_SECTIONS: ChannelTemplateSection[] = [
  {
    scope: "STORE",
    label: "Tienda",
    description: "Órdenes, apartados y pagos de productos.",
    groups: orderTemplateGroups("STORE"),
  },
  {
    scope: "RAFFLES",
    label: "Rifas",
    description:
      "Apertura, participaciones, pagos, resultados y preferencias de rifas.",
    groups: orderTemplateGroups("RAFFLES"),
  },
];
