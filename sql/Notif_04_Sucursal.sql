-- ════════════════════════════════════════════════════════════════════
-- Notif_04 — sucursal del pedido (8-dic-2026)
-- Correr en Picking_Management DESPUÉS de Notif_03.
--
--  * NotifPedido: CentroCosto (RDR1.OcrCode de las líneas del almacén),
--    Sucursal y TipoSucursal (@SUCURSAL_CCOSTO.U_BranchName / U_TipoCentro).
--    Cada OV del 138 tiene un solo centro de costo; si hubiera varios se toma
--    el de la primera línea del almacén.
--  * HashActual se recalcula y todo se marca para resubir (no genera avisos).
--  * SP_NotifDetectarSAP con CREATE OR ALTER (conserva el GRANT de
--    app_sacwhatsapp). Reemplaza la versión de Notif_03.
-- ════════════════════════════════════════════════════════════════════
USE Picking_Management;
GO

IF COL_LENGTH('dbo.NotifPedido', 'Sucursal') IS NULL
    ALTER TABLE dbo.NotifPedido ADD
        CentroCosto  NVARCHAR(20)  NULL,
        Sucursal     NVARCHAR(100) NULL,
        TipoSucursal NVARCHAR(30)  NULL;
GO

IF COL_LENGTH('dbo.NotifPedido', 'HashActual') IS NOT NULL
    ALTER TABLE dbo.NotifPedido DROP COLUMN HashActual;
GO
ALTER TABLE dbo.NotifPedido ADD HashActual AS CHECKSUM(
    ClienteNombre, Celular, VendedorNombre, VendedorEmail, Direccion, FechaEntrega, Almacen, ID_Centro,
    CuadroActual, Placa, FechaPlanificado, FechaPickingInicio, FechaPickingFin, FechaDespacho, FechaCancelado,
    InstEntrega, Comentarios, TonMax, Montacarga, Cuadrilla, Latitud, Longitud, Detalle,
    CentroCosto, Sucursal, TipoSucursal);
GO

CREATE OR ALTER PROCEDURE dbo.SP_NotifDetectarSAP
    @Pais      NVARCHAR(10),
    @SapDb     SYSNAME,
    @Almacenes NVARCHAR(200) = NULL,
    @SoloRuta  BIT = 0,
    @Silencioso BIT = 0      -- 1 en la primera corrida por país (backfill sin mensajes)
AS
BEGIN
    SET NOCOUNT ON;
    IF @SapDb NOT LIKE 'sbo%' OR @SapDb LIKE '%[^a-z0-9_]%' BEGIN RAISERROR('SapDb inválida', 16, 1); RETURN; END
    SET @Almacenes = NULLIF(REPLACE(LTRIM(RTRIM(@Almacenes)), ' ', ''), '');
    IF @Almacenes LIKE '%[^A-Za-z0-9,]%' BEGIN RAISERROR('Almacenes inválidos (solo códigos separados por coma)', 16, 1); RETURN; END

    -- Lista para el IN dentro de OPENQUERY: 138,01 -> ''138'',''01''
    DECLARE @in NVARCHAR(400) = N'''''' + REPLACE(@Almacenes, N',', N''''',''''') + N'''''';
    DECLARE @filtroWhs NVARCHAR(400) = CASE WHEN @Almacenes IS NULL THEN N'' ELSE N' AND l.WhsCode IN (' + @in + N')' END;

    -- Primera corrida de un país (aún no tiene filas): siempre silenciosa
    IF NOT EXISTS (SELECT 1 FROM dbo.NotifPedido WHERE Pais = @Pais) SET @Silencioso = 1;

    -- Filtro común de OV (corre en SAP)
    DECLARE @where NVARCHAR(MAX) = N'
WHERE o.DocDate >= DATEADD(day, -60, GETDATE())
  AND (o.U_Estado2 = ''''03'''' OR (o.CANCELED = ''''Y'''' AND o.UpdateDate >= DATEADD(day, -7, GETDATE())))'
        + CASE WHEN @SoloRuta = 1 THEN N' AND o.TrnspCode = 22' ELSE N'' END;

    CREATE TABLE #sap (DocNum INT PRIMARY KEY, Cliente NVARCHAR(150), Celular NVARCHAR(50),
                       Vendedor NVARCHAR(155), VendedorEmail NVARCHAR(100),
                       Direccion NVARCHAR(254), FechaEntrega DATE, Cancelado BIT, Almacen NVARCHAR(10),
                       InstEntrega NVARCHAR(1000), Comentarios NVARCHAR(1000), TonMax DECIMAL(9,3),
                       Montacarga NVARCHAR(1), Cuadrilla NVARCHAR(1), Latitud NVARCHAR(20), Longitud NVARCHAR(20),
                       CentroCosto NVARCHAR(20), Sucursal NVARCHAR(100), TipoSucursal NVARCHAR(30));

    DECLARE @q NVARCHAR(MAX) = N'
SELECT o.DocNum,
       CAST(LEFT(o.CardName, 150)  AS NVARCHAR(150)) AS CardName,
       CAST(LEFT(o.U_Celular, 50)  AS NVARCHAR(50))  AS U_Celular,
       CAST(LEFT(s.SlpName, 155)   AS NVARCHAR(155)) AS SlpName,
       CAST(LEFT(s.Email, 100)     AS NVARCHAR(100)) AS Email,
       CAST(LEFT(CAST(o.Address2 AS NVARCHAR(MAX)), 254) AS NVARCHAR(254)) AS Address2,
       CAST(o.DocDueDate AS DATE) AS DocDueDate,
       CASE WHEN o.CANCELED = ''''Y'''' THEN 1 ELSE 0 END AS Cancelado,
       a.Almacen,
       CAST(LEFT(CAST(o.U_FE_InstEntrega AS NVARCHAR(MAX)), 1000) AS NVARCHAR(1000)) AS InstEntrega,
       CAST(LEFT(CAST(o.Comments AS NVARCHAR(MAX)), 1000) AS NVARCHAR(1000)) AS Comentarios,
       CAST(NULLIF(o.U_FE_TonMax, 0) AS DECIMAL(9,3)) AS TonMax,
       CAST(o.U_FE_Montacarga AS NVARCHAR(1)) AS Montacarga,
       CAST(o.U_FE_Cuadrilla AS NVARCHAR(1)) AS Cuadrilla,
       CAST(LEFT(o.U_Latitud, 20)  AS NVARCHAR(20)) AS Latitud,
       CAST(LEFT(o.U_Longitud, 20) AS NVARCHAR(20)) AS Longitud,
       cc.CentroCosto, sc.Sucursal, sc.TipoSucursal
FROM ' + @SapDb + N'.dbo.ORDR o
LEFT JOIN ' + @SapDb + N'.dbo.OSLP s ON s.SlpCode = o.SlpCode
CROSS APPLY (SELECT CAST(MIN(l.WhsCode) AS NVARCHAR(10)) AS Almacen
             FROM ' + @SapDb + N'.dbo.RDR1 l
             WHERE l.DocEntry = o.DocEntry' + @filtroWhs + N') a
OUTER APPLY (SELECT TOP 1 CAST(l.OcrCode AS NVARCHAR(20)) AS CentroCosto
             FROM ' + @SapDb + N'.dbo.RDR1 l
             WHERE l.DocEntry = o.DocEntry' + @filtroWhs + N' AND LEN(l.OcrCode) > 0
             ORDER BY l.LineNum) cc
LEFT JOIN (SELECT U_CCosto,
                  MAX(CAST(U_BranchName AS NVARCHAR(100))) AS Sucursal,
                  MAX(CAST(U_TipoCentro AS NVARCHAR(30)))  AS TipoSucursal
           FROM ' + @SapDb + N'.dbo.[@SUCURSAL_CCOSTO] GROUP BY U_CCosto) sc ON sc.U_CCosto = cc.CentroCosto'
        + @where + N' AND a.Almacen IS NOT NULL';

    DECLARE @sql NVARCHAR(MAX) = N'INSERT INTO #sap SELECT * FROM OPENQUERY([server-sql], ''' + @q + N''')';
    EXEC (@sql);

    -- Líneas del almacén de las OV abiertas (para el detalle)
    CREATE TABLE #lin (DocNum INT, Linea INT, Codigo NVARCHAR(50), Descripcion NVARCHAR(200),
                       Cantidad DECIMAL(19,6), Unidad NVARCHAR(100));
    DECLARE @ql NVARCHAR(MAX) = N'
SELECT o.DocNum, l.LineNum,
       CAST(l.ItemCode AS NVARCHAR(50)) AS ItemCode,
       CAST(LEFT(l.Dscription, 200) AS NVARCHAR(200)) AS Dscription,
       CAST(l.Quantity AS DECIMAL(19,6)) AS Quantity,
       CAST(LEFT(l.unitMsr, 100) AS NVARCHAR(100)) AS unitMsr
FROM ' + @SapDb + N'.dbo.ORDR o
JOIN ' + @SapDb + N'.dbo.RDR1 l ON l.DocEntry = o.DocEntry' + @filtroWhs
        + @where + N' AND o.DocStatus = ''''O''''';
    SET @sql = N'INSERT INTO #lin SELECT * FROM OPENQUERY([server-sql], ''' + @ql + N''')';
    EXEC (@sql);

    -- Nuevas en '03' -> RECIBIDO
    INSERT INTO dbo.NotifPedido (Pais, DocType, DocNum, ClienteNombre, Celular, VendedorNombre, VendedorEmail,
                                 Direccion, FechaEntrega, Almacen, FechaRecibido, Silencioso)
    SELECT @Pais, 'OV', s.DocNum, s.Cliente, s.Celular, s.Vendedor, s.VendedorEmail,
           s.Direccion, s.FechaEntrega, s.Almacen, GETDATE(), @Silencioso
    FROM #sap s
    WHERE s.Cancelado = 0
      AND NOT EXISTS (SELECT 1 FROM dbo.NotifPedido n WHERE n.Pais = @Pais AND n.DocType = 'OV' AND n.DocNum = s.DocNum);

    -- Refrescar datos del mensaje y condiciones de entrega
    UPDATE n SET n.ClienteNombre = s.Cliente, n.Celular = s.Celular,
                 n.VendedorNombre = s.Vendedor, n.VendedorEmail = s.VendedorEmail,
                 n.Direccion = s.Direccion, n.FechaEntrega = s.FechaEntrega, n.Almacen = s.Almacen,
                 n.InstEntrega = NULLIF(LTRIM(RTRIM(s.InstEntrega)), ''),
                 n.Comentarios = NULLIF(LTRIM(RTRIM(s.Comentarios)), ''),
                 n.TonMax = s.TonMax,
                 n.Montacarga = NULLIF(s.Montacarga, ''), n.Cuadrilla = NULLIF(s.Cuadrilla, ''),
                 n.Latitud = NULLIF(LTRIM(RTRIM(s.Latitud)), ''), n.Longitud = NULLIF(LTRIM(RTRIM(s.Longitud)), ''),
                 n.CentroCosto = s.CentroCosto, n.Sucursal = s.Sucursal, n.TipoSucursal = s.TipoSucursal,
                 n.FechaCancelado = CASE WHEN s.Cancelado = 1 AND n.FechaDespacho IS NULL
                                         THEN ISNULL(n.FechaCancelado, GETDATE()) ELSE n.FechaCancelado END
    FROM dbo.NotifPedido n
    JOIN #sap s ON s.DocNum = n.DocNum
    WHERE n.Pais = @Pais AND n.DocType = 'OV';

    -- Detalle (JSON) de las OV abiertas que trajeron líneas
    UPDATE n SET n.Detalle = (
        SELECT x.Linea AS linea, x.Codigo AS codigo, x.Descripcion AS descripcion,
               x.Cantidad AS cantidad, x.Unidad AS unidad
        FROM #lin x WHERE x.DocNum = n.DocNum
        ORDER BY x.Linea
        FOR JSON PATH)
    FROM dbo.NotifPedido n
    WHERE n.Pais = @Pais AND n.DocType = 'OV'
      AND EXISTS (SELECT 1 FROM #lin x WHERE x.DocNum = n.DocNum);
END
GO

-- Que todo se vuelva a subir con la sucursal
UPDATE dbo.NotifPedido SET HashSync = NULL;
GO
PRINT 'Notif_04: sucursal lista';
