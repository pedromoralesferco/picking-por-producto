# CrearCuadrosRuta

Crea en SAP los cuadros de ruta encolados en `public.rutas_staging` (Supabase, proyecto DevopFERCO). Reemplaza al robot de UiPath `Planificacion_SAP_Z5Locales`.

| `pais` | Empresa SAP |
|---|---|
| GT (por defecto) | SBOFERCO |
| SV | SBOINTERGRES |
| HN | SBOPYM |
| MX | SBOMCP |

## Igual que el robot

- Un cuadro por país + almacén + nombre de ruta; U_Tipo 02, U_ESTADO 02, U_Fecha_Entrega = hoy + 15 días, U_Fecha_Carga = `fecha_carga` (o mañana).
- Cliente, dirección, comentario, asesor y centro de costo salen del documento en SAP.

## Distinto del robot

- **Conexión por país**: conecta, crea lo de ese país y desconecta. Si una empresa no conecta, sus rutas quedan **pendientes** (el robot las marcaba en error) y sigue con las demás.
- **Tipo**: la OV se busca solo entre las OV y el TR solo entre los traslados. El robot metía los dos si el número coincidía.
- **Documentos que no existen o están cancelados**: el cuadro se crea sin ellos y la fila queda en error con el motivo. El robot los omitía sin avisar.
- **Número de cuadro**: guarda el real en `cuadro_docnum` (el robot guardaba 0).
- **Peso**: suma todas las líneas (el robot contaba una sola vez las líneas con el mismo peso).
- **No duplica**: si ya existe un cuadro con el mismo nombre, almacén y documentos desde el día en que se encoló, usa ese número. Solo cuentan los que siguen En Revisión o Planificado.

## Quién lo lanza

Sin horario: se encola a pedido con `Orquestador.dbo.SP_Orq_Lanzar`.

- **Cargar Rutas** → app → `SP_Orq_Lanzar` (`routes/lanzar-cuadros.js`).
- **MCP** → API del app → la misma función. El MCP no tiene acceso a la base.
- Si ya hay una corrida en cola, se usa esa; si hay una corriendo, se encola la siguiente.
- Si SAP no conecta, reintenta 3 veces. Si sigue sin conectar, las rutas quedan pendientes y entran en la próxima corrida: la lanza cualquier carga nueva, `lanzar_robot_rutas` del MCP o "Ejecutar" en el portal.

## Puesta en marcha

1. Supabase: `supabase/rutas_staging_pais.sql`. Va antes que el app: sin la columna, el app nuevo no puede encolar.
2. Copiar a `C:\Servicios\CrearCuadrosRuta` y correr `compilar.ps1`.
3. En el portal, crear el asset `SUPABASE_DEVOPFERCO` (SECRETO) con la llave secreta de DevopFERCO.
4. Correr `registrar_en_orquestador.sql`: queda en SIMULAR, con `PROBAR_CONEXION=SI` y sin disparador.
5. Ejecutar: debe conectar a las cuatro empresas. Luego `PROBAR_CONEXION=NO` y ejecutar en SIMULAR con rutas pendientes.
6. Los dos flujos de Power Automate que el robot llamaba al final ya no se llaman (decisión de Pedro, 2026-12-16).
7. Cambio, todo junto y sin rutas pendientes:
   - Dejar el robot `Planificacion_SAP_Z5Locales` sin poder arrancar. No basta pausar su trigger: el app anterior y Power Automate lo lanzan por la API.
   - `ROBOT_UIPATH_PAUSADO=SI` y `MODO=APLICAR`.
   - Desplegar el app (`routes/lanzar-cuadros.js` es nuevo, más `cargar-rutas-api.js`, `planificacion-api.js`, `planificacion-escritura.js` y `cargar-rutas.html`) y el MCP.
8. En cada país, la primera corrida con `PROBAR_LOTE` = un solo lote, y revisar el cuadro en SAP.

Correo de reporte, apagado por defecto: `CORREO_PARA`, `SMTP_SERVIDOR`, `SMTP_PUERTO` y un asset CREDENCIAL con variable `SMTP`.

Códigos de salida: 0 = corrió, 2 = configuración, 3 = conexión, 1 = inesperado.
