# Política de comunicaciones de Nexus · v1

**Alcance actual:** clasificación de los tipos Cloud, validación previa en rifas y reglas de despacho para los trabajos de WhatsApp. La clasificación es interna: no sustituye la categoría aprobada por Meta.

## Aplicación en el despachador

- El worker difiere campañas hasta la próxima ventana y vuelve a comprobar vigencia y consentimiento. Las confirmaciones y otros avisos transaccionales no esperan. Las pruebas solicitadas por el operador no cuentan para la cuota promocional.
- Para las ventanas se usa la zona configurada en el servicio (`TZ`), con Ciudad de México como alternativa. Está pendiente guardar la zona por tenant y por destinatario.
- Redis separa cuotas por tenant y teléfono normalizado. Reserva el cupo y el turno antes de llamar al emisor, incluso entre campañas concurrentes. Los reintentos del mismo destinatario no ocupan otra entrada; un resultado ambiguo conserva la reserva. No hay reconstrucción del historial anterior al despliegue.
- Las invitaciones apartan su lugar para ese teléfono y rifa al crear la campaña, independientemente de la variante. Los reintentos se hacen sobre esa campaña y no habilitan otra invitación.
- Los trabajos nuevos aplican reintentos de su categoría solo ante fallos del proveedor que se pueden identificar como temporales y no entregados. Una red caída después de escribir la petición no se trata como fallo seguro. Los trabajos ya encolados conservan las opciones con que se crearon.
- Pendientes de otras fases: política visible y ajustes por tenant, retirada de `PAGOS` tras verificar entrega en producción, auditoría completa por intento y tratamiento de envíos que no pasan por el worker.

## Disponibilidad previa en rifas

- Antes de encolar una prueba, crear o reintentar campañas de invitación, cupones, resultados y avisos, comprobar la configuración del emisor. Repetir al despachar avisos programados. La API devuelve 409 con código y motivo cuando no hay ruta utilizable.
- En Cloud, comprobar la versión activa y el estado de la asignación local, no el de una candidata pendiente de activación. Para pruebas y nuevas invitaciones comprobar también los parámetros de muestra y la portada de invitación. No se contacta al proveedor en esta validación: no garantiza conectividad ni entrega.
- Invitaciones y cupones conservan el proveedor seleccionado, con respaldo del canal principal. Se admite Evolution cuando se configura como única ruta o no hay ruta Cloud configurada. Revalidar las preferencias por destinatario antes de enviar; una compensación no requiere alta promocional pero respeta bajas.
- Pendientes en la vista previa: estimación de duración y desglose de exclusiones por horario y frecuencia. No confundir estas comprobaciones con una prueba real de WhatsApp.

## Fuente y evolución

La fuente ejecutable es [communication-policy.ts](../../apps/api/src/services/whatsapp/communication-policy.ts). [whatsapp-delivery-policy.ts](../../apps/api/src/services/whatsapp/whatsapp-delivery-policy.ts) usa la clase de transporte del registro para elegir proveedor. Una campaña puede ser operativa: transporte, intención y prioridad de cola son decisiones distintas.

1. Toda nueva comunicación se identifica por evento, no por redacción, idioma, canal, versión simplificada, imagen ni nombre remoto. Registrar su intención, disparador, destinatarios, exclusiones, vigencia, deduplicación y comportamiento ante fallos. Si reutiliza un tipo con otra finalidad, añadir el contexto obligatorio al resolver y cubrir ambos casos.
2. No inferir categorías del texto. Un tipo Cloud nuevo exige entrada en el catálogo por TypeScript; un tipo desconocido en el selector se rechaza. Las respuestas directas y canales futuros deben incorporar su propia comprobación antes de incorporarse al flujo. Probar los tipos y contextos en [la suite Cloud](../../apps/api/test/whatsapp-cloud-template.test.ts).
3. Un cambio editorial mantiene el evento y las reglas. Verificar variables, botones, aprobación y activación por canal antes de cambiar la versión efectiva. Si cambia la finalidad, revisar también consentimiento y audiencia.
4. Una categoría nueva requiere revisar si basta una excepción por intención. Si no, definir prioridad, horario, elegibilidad, límites, reintentos, proveedores permitidos y pruebas. Versionar política y documento juntos. La categoría nunca la crea el tenant.
5. En la integración del despachador, registrar versión efectiva, decisión y motivo por intento, sin códigos privados. Revalidar estado, plazo y bajas antes de entregar, incluso tras espera o reintento.

## Reglas de Nexus

Horarios locales, inicio incluido y fin excluido. Cuando estén disponibles las zonas individuales, usar la del destinatario y luego la del tenant. No deducirla únicamente de la lada. Reintentos en segundos desde el fallo anterior; no incluyen el intento inicial.

| Intención | Prioridad | Horario | Reintentos |
| --- | --- | --- | --- |
| Transaccional | Crítica | 24 h | 15, 60, 300, 900 |
| Operativa | Alta | 08:00 a 21:00 | 60, 300, 900 |
| Bajo demanda | Alta | 24 h | 10, 30 |
| Promocional | Normal | 10:00 a 19:00 | 300, 1800 |

- Transaccional: apartado, restauración, instrucciones automáticas, sustitución, liberación, confirmación, recuperación y devolución en los módulos aplicables.
- Operativa: recordatorio de pago, apertura solicitada, recordatorio del sorteo, cambio de fecha, resultados, ganadores y cupón compensatorio. Respetar bajas en cupones. Un aviso urgente fuera de horario requiere una excepción explícita y auditable, no automática.
- Bajo demanda: consulta, envío manual del enlace, alta y baja. Mientras exista PAGOS, su respuesta también pertenece aquí.
- Promocional: invitaciones y demás cupones. Exigir consentimiento vigente. Máximo por tenant y teléfono normalizado: 1 en 24 h, 2 en 7 días, 6 en 30 días móviles. Una sola invitación por rifa entre todas sus variantes; excluir participaciones vigentes. Reservar cupo de manera atómica entre campañas; un reintento del mismo envío no consume otro cupo.
- Intervalos de campaña por emisor: Kapso 5 s para promoción, 3 s para operativas y 2 s para ganadores; Evolution 30 s. No bloquear avisos individuales detrás de lotes. Si la ventana cierra, diferir solo si el contenido seguirá vigente. No cambiar silenciosamente de proveedor en promociones.
- Recordatorio de pago: respetar el vencimiento real y la anticipación configurada. Si cae en descanso, adelantar al último horario admisible, dejando al menos 4 h desde el apartado y 2 h antes de vencer. Si no hay margen, omitir. No extender el plazo.
- Instrucciones: tienda y rifas encolan el seguimiento al confirmar entrega o lectura del apartado normal o restaurado y esperan al menos 5 s, según la misma configuración. Antes de enviar revalidan destinatario, transferencia pendiente y datos bancarios. Tienda comprueba además saldo, vigencia y restauraciones posteriores. No dispara por tarjeta ni sustitución. La deduplicación usa el aviso original, incluso si el proveedor falla y el apartado usa un canal alternativo. El envío automático usa la plantilla de instrucciones; no usa el respaldo de respuesta libre de `PAGOS`.
- Solo reintentar errores temporales con fallo de entrega conocido. Ante aceptación o resultado ambiguo, conciliar antes de repetir. Detener por baja aplicable, vencimiento, cambio de estado, número inválido o plantilla no disponible.
- Las invitaciones de rifa concilian los recibos de Kapso y Evolution por intento. El panel distingue fallos reintentables, rechazos, omisiones y casos por revisar. Un rechazo definitivo del proveedor no dispara respaldo automático ni se incluye en el reintento masivo.
- Antes de confirmar campañas: validar ruta, proveedor, plantilla activa y aprobada, variables, consentimiento, exclusiones, horario y duración. Mostrar destinatarios finales, motivo de bloqueos y opción de prueba sin iniciar el lote.

## Retirada de PAGOS

1. Antes del despliegue verificar que Instrucciones de pago de tienda esté activa y aprobada en la ruta Cloud del tenant, o configurada en Evolution según corresponda.
2. En producción, con un pedido propio de prueba, corroborar entrega del apartado, un solo seguimiento en el historial y recepción del mensaje con saldo y banco correctos. Repetir con un apartado restaurado. Los pedidos anteriores al despliegue no se encolan retroactivamente.
3. Después de validar, editar Apartado de orden en las variantes Cloud y Evolution para quitar la mención de `PAGOS`, aprobar y activar la versión Cloud nueva y retirar el comando de ambos receptores. El enlace **Ver orden** seguirá ofreciendo los datos de pago de los pedidos elegibles.

## Gobierno y persistencia previstos

| Responsable | Puede decidir | No puede modificar |
| --- | --- | --- |
| Plataforma Nexus | Clasificación, prioridades, máximos, mínimos, protección contra duplicados y reglas de reintento mediante versión de código | No delegar al editor de texto la finalidad de un evento |
| Superadmin en contexto de tenant | Configurar canales, activar plantillas aprobadas, acotar ventanas y frecuencia, administrar permisos y consultar auditoría | No anular bajas, restricciones de plataforma ni aprobación del proveedor |
| Administrador autorizado del tenant | Ver política efectiva y origen de cada valor, ajustar zona, anticipación, ventanas más estrechas y límites menores; probar, programar o enviar según permiso | No ampliar ventanas, acelerar campañas ni elevar máximos |
| Operador de consulta | Ver reglas y motivos de omisión según acceso | No cambiar políticas ni iniciar campañas |

En una fase posterior, guardar solo ajustes validados por tenant en settings de la base de tienda, compartidos por tienda y rifas. No duplicar los ajustes existentes de vencimiento y recordatorio. Sin ajuste se hereda Nexus. Validar límites en servidor al guardar y al resolver. Auditar autor, fecha, valor anterior y nuevo; permitir restaurar los predeterminados. Proponer en Admin: Sistema > Comunicaciones > Política de envíos. No hay migración ni interfaz nueva en la fase 1.
