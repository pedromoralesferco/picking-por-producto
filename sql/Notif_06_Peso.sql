-- ════════════════════════════════════════════════════════════════════
-- Notif_06 — peso del pedido (11-dic-2026)
-- Correr en Picking_Management DESPUÉS de Notif_05.
--
--  * NotifPedido.PesoKg: suma de las líneas del almacén, cantidad x peso
--    unitario del artículo (OITM.SWeight1), en kg. Mismo cálculo que el
--    backlog de planificación.
--  * Cada línea del Detalle (JSON) trae también su peso_kg.
--  * SP_NotifDetectarSAP con CREATE OR ALTER (conserva el GRANT).
--  * Backfill del peso de todos los pedidos registrados; los que cambian se
--    vuelven a subir solos (cambia su hash). No genera avisos.
-- ════════════════════════════════════════════════════════════════════
USE Picking_Management;
GO

IF COL_LENGTH('dbo.NotifPedido', 'PesoKg') IS NULL
    ALTER TABLE dbo.NotifPedido ADD PesoKg DECIMAL(18,3) NULL;
GO

IF COL_LENGTH('dbo.NotifPedido', 'HashActual') IS NOT NULL
    ALTER TABLE dbo.NotifPedido DROP COLUMN HashActual;
GO
ALTER TABLE dbo.NotifPedido ADD HashActual AS CHECKSUM(
    ClienteNombre, Celular, VendedorNombre, VendedorEmail, Direccion, FechaEntrega, Almacen, ID_Centro,
    CuadroActual, Placa, FechaPlanificado, FechaPickingInicio, FechaPickingFin, FechaDespacho, FechaCancelado,
    InstEntrega, Comentarios, TonMax, Montacarga, Cuadrilla, Latitud, Longitud, Detalle,
    CentroCosto, Sucursal, TipoSucursal, PesoKg);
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
                       CentroCosto NVARCHAR(20), Sucursal NVARCHAR(100), TipoSucursal NVARCHAR(30),
                       PesoKg DECIMAL(18,3));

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
       sc.CentroCosto, sc.Sucursal, sc.TipoSucursal,
       a.PesoKg
FROM ' + @SapDb + N'.dbo.ORDR o
LEFT JOIN ' + @SapDb + N'.dbo.OSLP s ON s.SlpCode = o.SlpCode
CROSS APPLY (SELECT CAST(MIN(l.WhsCode) AS NVARCHAR(10)) AS Almacen,
                    CAST(SUM(l.Quantity * ISNULL(i.SWeight1, 0)) AS DECIMAL(18,3)) AS PesoKg
             FROM ' + @SapDb + N'.dbo.RDR1 l
             LEFT JOIN ' + @SapDb + N'.dbo.OITM i ON i.ItemCode = l.ItemCode
             WHERE l.DocEntry = o.DocEntry' + @filtroWhs + N') a
LEFT JOIN (SELECT Name,
                  MAX(CAST(U_CCosto AS NVARCHAR(20)))      AS CentroCosto,
                  MAX(CAST(U_BranchName AS NVARCHAR(100))) AS Sucursal,
                  MAX(CAST(U_TipoCentro AS NVARCHAR(30)))  AS TipoSucursal
           FROM ' + @SapDb + N'.dbo.[@SUCURSAL_CCOSTO] GROUP BY Name) sc ON sc.Name = o.U_SUCURSAL'
        + @where + N' AND a.Almacen IS NOT NULL';

    DECLARE @sql NVARCHAR(MAX) = N'INSERT INTO #sap SELECT * FROM OPENQUERY([server-sql], ''' + @q + N''')';
    EXEC (@sql);

    -- Líneas del almacén de las OV abiertas (para el detalle)
    CREATE TABLE #lin (DocNum INT, Linea INT, Codigo NVARCHAR(50), Descripcion NVARCHAR(200),
                       Cantidad DECIMAL(19,6), Unidad NVARCHAR(100), PesoKg DECIMAL(18,3));
    DECLARE @ql NVARCHAR(MAX) = N'
SELECT o.DocNum, l.LineNum,
       CAST(l.ItemCode AS NVARCHAR(50)) AS ItemCode,
       CAST(LEFT(l.Dscription, 200) AS NVARCHAR(200)) AS Dscription,
       CAST(l.Quantity AS DECIMAL(19,6)) AS Quantity,
       CAST(LEFT(l.unitMsr, 100) AS NVARCHAR(100)) AS unitMsr,
       CAST(l.Quantity * ISNULL(i.SWeight1, 0) AS DECIMAL(18,3)) AS PesoKg
FROM ' + @SapDb + N'.dbo.ORDR o
JOIN ' + @SapDb + N'.dbo.RDR1 l ON l.DocEntry = o.DocEntry' + @filtroWhs + N'
LEFT JOIN ' + @SapDb + N'.dbo.OITM i ON i.ItemCode = l.ItemCode'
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
                 n.PesoKg = s.PesoKg,
                 n.FechaCancelado = CASE WHEN s.Cancelado = 1 AND n.FechaDespacho IS NULL
                                         THEN ISNULL(n.FechaCancelado, GETDATE()) ELSE n.FechaCancelado END
    FROM dbo.NotifPedido n
    JOIN #sap s ON s.DocNum = n.DocNum
    WHERE n.Pais = @Pais AND n.DocType = 'OV';

    -- Detalle (JSON) de las OV abiertas que trajeron líneas
    UPDATE n SET n.Detalle = (
        SELECT x.Linea AS linea, x.Codigo AS codigo, x.Descripcion AS descripcion,
               x.Cantidad AS cantidad, x.Unidad AS unidad, x.PesoKg AS peso_kg
        FROM #lin x WHERE x.DocNum = n.DocNum
        ORDER BY x.Linea
        FOR JSON PATH)
    FROM dbo.NotifPedido n
    WHERE n.Pais = @Pais AND n.DocType = 'OV'
      AND EXISTS (SELECT 1 FROM #lin x WHERE x.DocNum = n.DocNum);
END
GO

-- Backfill del peso: todos los pedidos ya registrados (líneas del 138)
UPDATE n SET n.PesoKg = s.PesoKg
FROM dbo.NotifPedido n
JOIN OPENQUERY([server-sql], '
SELECT o.DocNum, CAST(SUM(l.Quantity * ISNULL(i.SWeight1, 0)) AS DECIMAL(18,3)) AS PesoKg
FROM sboferco.dbo.ORDR o
JOIN sboferco.dbo.RDR1 l ON l.DocEntry = o.DocEntry AND l.WhsCode = ''138''
LEFT JOIN sboferco.dbo.OITM i ON i.ItemCode = l.ItemCode
WHERE o.DocDate >= DATEADD(day, -200, GETDATE())
GROUP BY o.DocNum') s ON s.DocNum = n.DocNum
WHERE n.Pais = 'GT' AND n.DocType = 'OV';
GO
PRINT 'Notif_06: peso del pedido listo';
