# Instructivo — Conector "Ferco Planificación" en Claude

**Para:** planificadores de despacho y coordinación de transporte
**Versión del conector:** 0.4 · **Centros:** HUB Escuintla (138), CEDI Zona 5 (01) y CEDI Toto (67). Lo que puedes hacer en cada uno está en la sección 8.

---

## 1. ¿Qué es?

Es un conector que permite planificar rutas y despachos **conversando con Claude**, usando los datos reales de Picking Management, SAP y Lisa.

Con él puedes:

- Ver el **backlog sin cuadro** (OV, TR y RMA listas para despachar que todavía no tienen cuadro de ruta).
- Ver la **cola de cuadros**, la **capacidad del día** y el **ritmo de picking**.
- **Validar** una propuesta de cuadros antes de crearla (capacidad del camión, paradas, reglas del 22T).
- **Crear cuadros**, agregar o quitar documentos, y cambiar prioridad o fecha. Todo cambio pide confirmación antes de aplicarse.

El backlog se actualiza **cada 15 minutos**. Claude siempre indica la hora del corte que está usando.

---

## 2. Requisitos (una sola vez)

1. **Usuario en Picking Management** con tu correo de Microsoft (`@ferco.com.gt`) registrado.
   Lo da de alta un administrador en **Admin → Usuarios**:
   - Campo **Correo**: tu correo de Microsoft.
   - Casilla **"Planificación con Claude"**: para leer información.
   - Casilla **"Priorización"**: solo si también vas a hacer cambios (crear cuadros, prioridades, fechas).
   - Centro asignado: el tuyo (**HUB Escuintla**, **.001 CEDI Zona 5** o **.067 CEDI Toto**).
2. **Cuenta de Claude** de la organización Ferco.

---

## 3. Conectarse

1. En Claude ve a **Configuración → Conectores** y elige **Ferco Planificación**.
   Si no aparece, pide al administrador de Claude que agregue el conector con esta URL: `https://picking-mcp.ferco.com.gt/mcp`.
2. Pulsa **Conectar** e inicia sesión con tu cuenta de **Microsoft** de Ferco. Acepta el permiso.
3. Para comprobar que funciona, escribe en un chat nuevo:
   > ¿Quién soy en el conector de planificación?

   Claude debe responder con tu nombre, tu rol y tu centro, con lo que el conector puede hacer ahí.

---

## 4. Uso diario: ejemplos de preguntas

Escribe en lenguaje normal. Claude elige qué consulta hacer. Si tienes más de un centro, dilo en la pregunta ("…de Zona 5", "…de Toto").

En **Zona 5 y Toto** funcionan: ver el backlog, revisar un documento, validar y crear cuadros, y seguir el robot. Las demás preguntas de estas tablas son solo del HUB (sección 8).

### Ver la situación
| Quiero… | Escribe por ejemplo |
|---|---|
| Ver qué falta planificar | "Muéstrame el backlog sin cuadro de Toto, agrupado por destino" |
| Solo tiendas o solo última milla | "Backlog sin cuadro solo de traslados a tiendas" |
| Ver la cola de picking | "¿Cómo está la cola de cuadros de hoy?" |
| Saber si llegamos al corte | "¿Cuántas toneladas tenemos para hoy contra la capacidad del día?" |
| Ver el ritmo | "Ritmo de picking de los últimos 7 días" |
| Revisar un cuadro | "Detalle del cuadro 38709" |
| Revisar un documento | "¿En qué cuadro está la OV 123456?" |
| Escalamientos abiertos | "¿Qué escalamientos hay pendientes?" |

### Planificar
| Quiero… | Escribe por ejemplo |
|---|---|
| Proponer cuadros | "Arma cuadros para las tiendas de occidente con camiones de 12T y valídalos" |
| Validar mi propuesta | "Valida este plan: cuadro 1 con OV 111, 222 en 10T; cuadro 2…" |
| Ordenar el día | "Propón el orden de picking de hoy" |
| Crear los cuadros | "Crea los cuadros validados" |
| Cambiar prioridad o fecha | "Pasa el cuadro 38712 a prioridad 1 para mañana" |
| Marcar como comprometido | "Marca el cuadro 38712 como comprometido, motivo: cliente confirmó recepción" |
| Agregar o quitar documentos | "Agrega la OV 333 al cuadro 38709" / "Quita la TR 444 del cuadro 38709" |

---

## 5. Cómo funcionan los cambios (confirmación en dos pasos)

Ningún cambio se aplica directamente:

1. Pides el cambio y Claude te muestra una **vista previa**: qué se va a hacer, con qué kilos y qué advertencias hay.
2. **Revísala.** Si está bien, responde **"confirmo"**. Si no, pide el ajuste.
3. Al confirmar, el cambio se aplica y se registra en la **auditoría**, con tu correo, la fecha y la operación.

Notas:

- **Crear cuadros** carga los cuadros en la tabla de staging y lanza el robot de importación a SAP. Los cuadros aparecen en SAP en unos minutos. Para seguirlos, pregunta "¿Cómo va el robot de rutas?".
- **Prioridad y fecha:** si otra persona cambió el cuadro mientras lo revisabas, Claude avisa y no sobreescribe.
- **Desmarcar "comprometido"** solo lo puede hacer un administrador.

---

## 6. Reglas que Claude valida automáticamente

- Peso dentro de la capacidad del camión y número máximo de paradas. La carga útil es el 95 % de la capacidad nominal. Cada centro tiene sus camiones:

| Camión | HUB: carga / paradas | Zona 5: carga / paradas | Toto: carga / paradas |
|---|---|---|---|
| 1.5T | — | 1.425 t / 6 | 1.425 t / 14 |
| 3.5T | 3.325 t / 5 | 3.325 t / 7 | 3.325 t / 10 |
| 5T | 4.75 t / 5 | 4.75 t / 6 | 4.75 t / 9 |
| 6T | — | 5.7 t / 5 | — |
| 8T | — | 7.6 t / 9 | 7.6 t / 10 |
| 10T | 9.5 t / 3 | 9.5 t / 16 | 9.5 t / 8 |
| 12T | 11.4 t / 3 | 11.4 t / 5 | 11.4 t / 6 |
| 15T | 14.25 t / 3 | — | 14.25 t / 8 |
| 22T | 20.9 t / 1 cliente | 20.9 t / 19 | 20.9 t / 5 |

  En Zona 5 y Toto las paradas salen de cómo se armaron los cuadros en SAP los últimos 60 días. Si un límite no cuadra con la operación, avisa a BI y se ajusta.
- Documento que ya está en otro cuadro, que ya no está en el backlog o que ya se mandó a crear en las últimas 24 h → error.
- RMA en un cuadro nuevo y casos especiales de TR → advertencia.
- **Barillas va directo:** sale solo, sin otras paradas (no se agrupa con Huehuetenango), y en camión de **12T**. Si no cabe en uno, se arma otro cuadro de 12T solo para Barillas. Si el plan no lo cumple → error.
- Corte diario del HUB: **360 t**, ritmo de **18 t/h** desde las **06:00**, en este orden: tiendas → exhibiciones → última milla.

---

## 7. Si algo falla

| Mensaje | Qué hacer |
|---|---|
| "…el conector solo tiene backlog…" | Pediste algo que en Zona 5 o Toto todavía no está (cola, prioridades, editar cuadros). Hazlo en SAP o en el app. |
| "Sin acceso al conector" | Tu correo no está en Picking Management o te falta la casilla "Planificación con Claude". Pídelo al administrador. |
| "Pase inválido o vencido" | Desconecta y vuelve a conectar el conector en Claude. |
| "No hay un corte" en el backlog | El corte de 15 minutos no ha corrido. Espera unos minutos; si sigue igual, avisa a BI. |
| El cuadro no aparece en SAP | Pregunta "¿Cómo va el robot de rutas?". Si muestra error, pide "relanza el robot de rutas". |
| Cambio pendiente en SAP | Pregunta "¿Cómo está la sincronización de cuadros?". |

**Soporte:** Pedro Pablo Morales (BI).

---

## 8. Alcance por centro

| Función | HUB Escuintla (138) | CEDI Zona 5 (01) | CEDI Toto (67) |
|---|---|---|---|
| Backlog sin cuadro (corte cada 15 min) | ✅ | ✅ | ✅ |
| Detalle de un documento | ✅ | ✅ (sin avance de picking) | ✅ (sin avance de picking) |
| Validar una propuesta de cuadros | ✅ | ✅ | ✅ |
| Crear cuadros (staging + robot a SAP) | ✅ | ✅ | ✅ |
| Estado del robot / relanzarlo | ✅ | ✅ | ✅ |
| Cola de cuadros, detalle de cuadro, ritmo, capacidad y orden del día | ✅ | — | — |
| Prioridad, fecha, comprometido | ✅ | — | — |
| Agregar o quitar documentos de un cuadro existente | ✅ | — | — |
| Escalamientos | ✅ | — | — |

En Zona 5 y Toto los cuadros no se pickean en el app de Picking por pedido, por eso el conector todavía no ve su cola ni puede editarlos.
