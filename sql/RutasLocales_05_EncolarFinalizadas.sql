-- ============================================================
-- Rutas Locales → SAP: encola las rutas que se finalizaron y completaron ANTES de instalar la integración.
-- Correr UNA vez, DESPUÉS de instalar el SyncEdicionesCuadro nuevo (el anterior las crearía sin placa ni proveedor).
-- A partir de ahí el app encola solo. Se puede repetir: no encola dos veces la misma ruta.
-- OJO: el Sync crea en SAP el cuadro de cada ruta que salga en la lista.
-- ============================================================
SET NOCOUNT ON;
INSERT INTO dbo.CuadroEdicionCola (RouteNumber, Ambito, Accion, Payload, Usuario)
OUTPUT INSERTED.RouteNumber, INSERTED.Payload
SELECT -1000000000 - r.ID_Ruta, 'HEADER', 'CREATE', N'{"rutaLocal":"' + r.Codigo + N'","almacen":"' + r.WhsCode + N'"}', ISNULL(r.FinalizadoPor, N'Sistema')
FROM dbo.RutaLocal r
WHERE r.Estado = 'Finalizada' AND r.CuadroDocNum IS NULL
  AND r.ProveedorCodigo IS NOT NULL AND r.Placa IS NOT NULL AND r.Piloto IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM dbo.CuadroEdicionCola q WHERE q.RouteNumber = -1000000000 - r.ID_Ruta AND q.Accion = 'CREATE');
