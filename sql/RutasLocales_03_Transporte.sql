-- ============================================================
-- Rutas Locales — transporte de la ruta: proveedor, placa y piloto
--
--   RutaLocal.ProveedorCodigo / ProveedorNombre / Placa / Piloto
--       Se piden para finalizar la ruta. Largos como en el cuadro de ruta de SAP
--       (@CUADRO_RUTA_E: U_CardCode 10, U_NameProv 100, U_Chofer 50). La placa es texto libre
--       (20); SAP admite 10 en U_Placa: la integración tendrá que quitarle espacios y guiones.
--   RutaLocalProveedor
--       Proveedores de transporte de cada tienda (la lista desplegable). Empieza vacía: se
--       llena en Administración > Proveedores, desde SAP (OCRD, grupo "Proveedor Logistico").
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa. Solo agrega columnas (NULL) y una tabla nueva.
-- ============================================================
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;
SET ANSI_NULLS ON;
GO
IF COL_LENGTH('dbo.RutaLocal', 'ProveedorCodigo') IS NULL
    ALTER TABLE dbo.RutaLocal ADD ProveedorCodigo NVARCHAR(10) NULL;
IF COL_LENGTH('dbo.RutaLocal', 'ProveedorNombre') IS NULL
    ALTER TABLE dbo.RutaLocal ADD ProveedorNombre NVARCHAR(100) NULL;
IF COL_LENGTH('dbo.RutaLocal', 'Placa') IS NULL
    ALTER TABLE dbo.RutaLocal ADD Placa NVARCHAR(20) NULL;
IF COL_LENGTH('dbo.RutaLocal', 'Piloto') IS NULL
    ALTER TABLE dbo.RutaLocal ADD Piloto NVARCHAR(50) NULL;
GO
IF OBJECT_ID('dbo.RutaLocalProveedor') IS NULL
    CREATE TABLE dbo.RutaLocalProveedor (
        ID_Centro         INT            NOT NULL REFERENCES dbo.CentroDistribucion (ID_Centro),
        CardCode          NVARCHAR(10)   NOT NULL,         -- OCRD.CardCode
        Nombre            NVARCHAR(100)  NOT NULL,
        Activo            BIT            NOT NULL DEFAULT (1),
        ModificadoPor     NVARCHAR(100)  NOT NULL,
        FechaModificacion DATETIME       NOT NULL DEFAULT (GETDATE()),
        PRIMARY KEY (ID_Centro, CardCode)
    );
GO
SELECT c.name AS Columna, c.max_length / 2 AS Largo FROM sys.columns c
WHERE c.object_id = OBJECT_ID('dbo.RutaLocal') AND c.name IN ('ProveedorCodigo', 'ProveedorNombre', 'Placa', 'Piloto');
SELECT COUNT(*) AS Proveedores FROM dbo.RutaLocalProveedor;
