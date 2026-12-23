-- ============================================================
-- Rutas Locales — pedidos ya facturados agregados a mano a una ruta
--
--   RutaLocalPedido.Factura        OINV.DocNum. NULL = pedido normal, tomado del backlog.
--   RutaLocalPedido.BodegaOrigen   Bodega de la que salió la mercadería (puede no ser la de la tienda).
--
-- El paso a SAP no cambia: vw_ComplementoLineas ya carga cada línea al centro de costo de la
-- sucursal de la OV (@SUCURSAL_CCOSTO).
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa. Solo agrega dos columnas (NULL).
-- ============================================================
SET NOCOUNT ON;
GO
IF COL_LENGTH('dbo.RutaLocalPedido', 'Factura') IS NULL
    ALTER TABLE dbo.RutaLocalPedido ADD Factura INT NULL;
GO
IF COL_LENGTH('dbo.RutaLocalPedido', 'BodegaOrigen') IS NULL
    ALTER TABLE dbo.RutaLocalPedido ADD BodegaOrigen NVARCHAR(10) NULL;
GO
SELECT name AS Columna, is_nullable AS Opcional
FROM sys.columns WHERE object_id = OBJECT_ID('dbo.RutaLocalPedido') AND name IN ('Factura', 'BodegaOrigen');
