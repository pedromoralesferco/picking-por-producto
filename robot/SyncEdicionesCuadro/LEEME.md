# SyncEdicionesCuadro

Aplica en SAP (DI-API, UDO `Cuadro_ruta`) las ediciones de cuadros de ruta que deja el app de Picking en
`Picking_Management.dbo.CuadroEdicionCola`: crear complementos, placa, quitar línea, agregar línea.
Migración del robot de UiPath `SyncCuadrosRuta` (Main.xaml v1.1.18). Mientras el trigger de UiPath siga activo, este servicio debe quedarse en `MODO=SIMULAR`.

- **Lo ejecuta el orquestador** (proceso `SYNC_EDICIONES_CUADRO`). No tiene archivo de configuración ni contraseñas:
  recibe todo por variables de entorno desde los assets `SQL_PICKING_MANAGEMENT`, `SAP_DB_LOGIN` y `SAP_B1_INTEGRACION`.
- **Parámetros** (se cambian en el portal): `MODO` (SIMULAR / APLICAR), `ROBOT_UIPATH_PAUSADO`, `SAP_SERVER`, `SAP_COMPANYDB`, `SAP_SLD`, `SAP_DBTYPE`, `PROBAR_DOCENTRY` (opcional: muestra ese cuadro y sale sin escribir).
- `MODO=SIMULAR` no escribe nada. `MODO=APLICAR` exige `ROBOT_UIPATH_PAUSADO=SI`: el outbox no admite dos escritores.
- **Recompilar**: `powershell -ExecutionPolicy Bypass -File compilar.ps1` (usa el csc de .NET Framework; requiere `Interop.SAPbobsCOM.dll` aquí).
- Código de salida: 0 = corrió (los errores por fila quedan en el outbox), 2 = configuración, 3 = conexión, 1 = inesperado.

## Rutas locales de las tiendas

Cuando una tienda finaliza una ruta, el app deja una orden `CREATE` en la misma cola, con `RouteNumber = -1000000000 - ID_Ruta`. La crea la
misma función de los complementos; además lleva proveedor, placa, piloto, capacidad (de `@CAMIONES`) y estado 03. `SP_RemapComplemento` guarda
el número en `RutaLocal.CuadroDocNum`. Ver `sql/RutasLocales_04_SAP.sql`.

- No duplica: el código de la ruta (CHI-009) va en `U_Correlativo` y se busca antes de crear.
- Si SAP la rechaza (placa que no está en Camiones CR-1005, OV fuera de preparación CR-1003), el motivo queda en la cola, la tienda lo ve y se reintenta.
