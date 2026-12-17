-- ============================================================
-- Rutas Locales — valor del flete de la ruta
--
--   RutaLocal.ValorFlete   Quetzales. Opcional (NULL = sin dato; 0 = sin costo).
--       Solo vive en la app: el cuadro de ruta de SAP (@CUADRO_RUTA_E) no tiene un campo para él.
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa. Solo agrega una columna (NULL).
-- ============================================================
SET NOCOUNT ON;
GO
IF COL_LENGTH('dbo.RutaLocal', 'ValorFlete') IS NULL
    ALTER TABLE dbo.RutaLocal ADD ValorFlete DECIMAL(12, 2) NULL;
GO
SELECT name AS Columna, precision AS Precision_, scale AS Decimales, is_nullable AS Opcional
FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RutaLocal') AND name = 'ValorFlete';
