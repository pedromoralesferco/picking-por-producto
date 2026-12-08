-- ============================================================
-- Rutas Locales — acceso de los usuarios a las bodegas (almacenes de SAP)
--
-- Cada tienda/sucursal planifica sus propias entregas (ruta y flete local) desde
-- el módulo "Rutas Locales". El acceso va por BODEGA (OWHS.WhsCode de SAP), no por
-- centro de distribución: así las tiendas no aparecen en la selección de centro
-- del login, y un usuario de tienda entra directo a su módulo.
--
--   Permiso del módulo:  UsuarioPermiso.Modulo = 'rutas_locales'
--   Bodegas que ve:      UsuarioBodega (una fila por bodega)
--                        WhsCode = '*'  → todas las bodegas (planificador central)
--   Los Admin ven todas sin necesidad de filas aquí.
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa ni tablas existentes.
-- ============================================================
SET NOCOUNT ON;
GO

IF OBJECT_ID('dbo.UsuarioBodega') IS NULL
    CREATE TABLE dbo.UsuarioBodega (
        ID_Usuario INT          NOT NULL,
        WhsCode    NVARCHAR(10) NOT NULL,
        CONSTRAINT PK_UsuarioBodega PRIMARY KEY (ID_Usuario, WhsCode)
    );
GO

PRINT 'Rutas Locales: tabla UsuarioBodega lista.';
