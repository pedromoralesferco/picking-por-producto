-- ============================================================
-- Centros activos / inactivos
--
-- CentroDistribucion.Activo = 0 oculta un centro en todo el app: selección de
-- centro, listas de Administración (usuarios, operarios, carriles), Rutas Locales
-- y el conector de Planificación. No borra nada: sus datos e historial quedan.
--
-- Hoy se desactiva CEDI Dimora (ID 5): todavía no está en producción. Para
-- volver a mostrarlo: UPDATE dbo.CentroDistribucion SET Activo = 1 WHERE ID_Centro = 5;
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- ============================================================
SET NOCOUNT ON;
GO

IF COL_LENGTH('dbo.CentroDistribucion', 'Activo') IS NULL
    ALTER TABLE dbo.CentroDistribucion
        ADD Activo BIT NOT NULL CONSTRAINT DF_CentroDistribucion_Activo DEFAULT (1);
GO

UPDATE dbo.CentroDistribucion SET Activo = 0
WHERE ID_Centro = 5 AND Nombre LIKE '%Dimora%' AND Activo = 1;
PRINT 'Centros desactivados: ' + CAST(@@ROWCOUNT AS VARCHAR(10));
GO

SELECT ID_Centro, Nombre, Pais, Codigo, Tipo, Activo FROM dbo.CentroDistribucion ORDER BY Activo DESC, Tipo, Pais, Codigo;
GO
