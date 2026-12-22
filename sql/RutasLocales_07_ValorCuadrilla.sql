-- ============================================================
-- Rutas Locales — valor de cuadrillas de la ruta
--
--   RutaLocal.ValorCuadrilla   Quetzales que se pagan de cuadrillas. Opcional (NULL = sin dato; 0 = sin costo).
--   El comentario de la ruta usa la columna que ya existía RutaLocal.Notas (NVARCHAR(500), sin uso hasta ahora).
--       Ambos viven solo en la app: el cuadro de ruta de SAP (@CUADRO_RUTA_E) no tiene campos para ellos.
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa. Solo agrega una columna (NULL).
-- ============================================================
SET NOCOUNT ON;
GO
IF COL_LENGTH('dbo.RutaLocal', 'ValorCuadrilla') IS NULL
    ALTER TABLE dbo.RutaLocal ADD ValorCuadrilla DECIMAL(12, 2) NULL;
GO
SELECT name AS Columna, precision AS Precision_, scale AS Decimales, is_nullable AS Opcional
FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RutaLocal') AND name IN ('ValorCuadrilla', 'Notas');
