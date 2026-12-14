-- ============================================================
-- MX_03_ClienteRetira.sql — Fase 3 de México: datos de cliente retira.
--
-- Réplica de Zona 5 dentro del app principal: cada OV de cliente retira es un pedido
-- (OrderPickingManagement) colgado de una RUTA OCULTA por centro y día
-- (OrderRoutePlan.TipoRuta = 'Retira', RouteNumber = -yyyymmdd). Así reutiliza la
-- asignación de operarios, la tablet y el refresco de Lisa de las rutas.
--
-- Ciclo de vida del pedido:
--   Pendiente (sin operario) -> Asignado -> Finalizado (todo pickeado = listo para
--   entregar) -> FechaEntregaSAP (entregado en SAP). 'Quitado' = sacado del tablero
--   (botón ✕ con motivo, o SISTEMA si la OV se cerró/canceló en SAP sin entrega).
--
-- Nuevo:  CentroClienteRetira (interruptor por centro), OPM.FechaEntregaSAP,
--         SP_RetiraMX_RutaDelDia / LeerOV / InsertarPedidos / Ciclo / LiberarOV / QuitarOV,
--         vw_TiemposClienteRetira.
-- Cambia: SP_UpdateOrderPickingTasksLisa (llama a SP_RetiraMX_Ciclo; los cierres 3 y 4
--         no tocan la ruta oculta; el cierre 2 no pisa un pedido 'Quitado') y
--         TR_OrderRoutePlan_EstadosFechas (la ruta oculta no se re-importa).
--         GT, SV y HN no cambian de comportamiento (no tienen rutas 'Retira' ni pedidos 'Quitado').
--
-- Perisur queda registrado y APAGADO, con ventana móvil de 3 días (DiasMax = 3).
-- Encender junto con las pantallas (fase 4):
--   UPDATE dbo.CentroClienteRetira SET Activo = 1
--   WHERE ID_Centro = (SELECT ID_Centro FROM dbo.CentroDistribucion WHERE Pais = 'MX' AND Codigo = '01' AND Tipo = 'CEDI');
--
-- NO escribe en SAP ni en Lisa. Idempotente. Requiere MX_01 y MX_02.
-- Reversa: MX_03_Reversa.sql.
-- ============================================================
SET NOCOUNT ON;
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
GO

-- ============================================================
-- 1) Configuración de cliente retira por centro.
--    Activo = 0: el centro no ingresa OV solas (Liberar OV sí funciona para centros
--    registrados aquí aunque estén apagados, para pruebas).
--    DiasMax: ventana móvil; solo entran OV creadas en los últimos N días (default 3).
--    Así no entran pendientes viejos y la consulta a Lisa/SAP se mantiene corta.
--    Desde (opcional): piso fijo adicional; NULL = solo la ventana móvil.
--    TrnspCode: forma de envío (OSHP) de cliente retira en el SAP del país.
-- ============================================================
IF OBJECT_ID('dbo.CentroClienteRetira') IS NULL
BEGIN
    CREATE TABLE dbo.CentroClienteRetira (
        ID_Centro     INT      NOT NULL CONSTRAINT PK_CentroClienteRetira PRIMARY KEY
                                 CONSTRAINT FK_CCR_Centro REFERENCES dbo.CentroDistribucion (ID_Centro),
        Activo        BIT      NOT NULL CONSTRAINT DF_CCR_Activo DEFAULT (0),
        Desde         DATE     NULL,
        DiasMax       INT      NOT NULL CONSTRAINT DF_CCR_DiasMax DEFAULT (3),
        TrnspCode     INT      NOT NULL CONSTRAINT DF_CCR_Trnsp DEFAULT (1),
        FechaCreacion DATETIME NOT NULL CONSTRAINT DF_CCR_Fecha DEFAULT (GETDATE())
    );
    PRINT 'CentroClienteRetira creada.';
END
GO

INSERT INTO dbo.CentroClienteRetira (ID_Centro, Activo, Desde, DiasMax, TrnspCode)
SELECT cd.ID_Centro, 0, NULL, 3, 1
FROM dbo.CentroDistribucion cd
WHERE cd.Pais = 'MX' AND cd.Codigo = '01' AND cd.Tipo = 'CEDI'
  AND NOT EXISTS (SELECT 1 FROM dbo.CentroClienteRetira x WHERE x.ID_Centro = cd.ID_Centro);
GO

-- Hora de entrega en SAP (la entrega cierra el ciclo de cliente retira).
IF COL_LENGTH('dbo.OrderPickingManagement', 'FechaEntregaSAP') IS NULL
BEGIN
    ALTER TABLE dbo.OrderPickingManagement ADD FechaEntregaSAP DATETIME NULL;
    PRINT 'OrderPickingManagement.FechaEntregaSAP agregada.';
END
GO

-- ============================================================
-- 2) Ruta oculta del día por centro (TipoRuta = 'Retira').
--    RouteNumber = -yyyymmdd (negativo: nunca choca con un cuadro de SAP).
--    Nace 'Iniciado' por INSERT (el trigger de rutas es AFTER UPDATE: no re-importa).
-- ============================================================
CREATE OR ALTER PROCEDURE dbo.SP_RetiraMX_RutaDelDia
    @ID_Centro    INT,
    @ID_RoutePlan INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @hoy DATE = CAST(GETDATE() AS DATE);
    DECLARE @num INT = -CAST(CONVERT(CHAR(8), @hoy, 112) AS INT);

    SELECT @ID_RoutePlan = ID_RoutePlan FROM dbo.OrderRoutePlan
    WHERE RouteNumber = @num AND ID_Centro = @ID_Centro AND TipoRuta = 'Retira';
    IF @ID_RoutePlan IS NOT NULL RETURN;

    INSERT INTO dbo.OrderRoutePlan (RouteNumber, RouteName, FechaPlanificacion, AlmacenOrigen, ID_Centro, Pais,
                                    PesoEstimado, Estado, FechaInicio, TipoRuta)
    SELECT @num, 'RETIRA ' + cd.Codigo + ' ' + CONVERT(CHAR(5), @hoy, 103), @hoy, cd.Codigo, cd.ID_Centro, cd.Pais,
           0, 'Iniciado', GETDATE(), 'Retira'
    FROM dbo.CentroDistribucion cd
    WHERE cd.ID_Centro = @ID_Centro
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderRoutePlan x WHERE x.RouteNumber = @num AND x.ID_Centro = @ID_Centro);

    SELECT @ID_RoutePlan = ID_RoutePlan FROM dbo.OrderRoutePlan
    WHERE RouteNumber = @num AND ID_Centro = @ID_Centro AND TipoRuta = 'Retira';
END;
GO

-- ============================================================
-- 3) Lee de Lisa/SAP México las OV de cliente retira y las mete como pedidos.
--    Lo usan la entrada automática (@DocNum NULL: todas las que cumplen) y
--    Liberar OV (@DocNum = una OV, sin filtros de forma de envío ni de fecha).
--    Llena #lin (la crea quien llama).
-- ============================================================
CREATE OR ALTER PROCEDURE dbo.SP_RetiraMX_LeerOV
    @Bodegas  NVARCHAR(200),     -- lista '01','62' ya entre comillas simples
    @TrnspCode INT = NULL,       -- NULL = cualquier forma de envío
    @CreadaDesde DATE = NULL,    -- NULL = sin límite de fecha
    @DocNum   INT = NULL         -- NULL = todas
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @q NVARCHAR(MAX) = N'
SELECT o.DocNum, CAST(co.IDCustomerOrder AS NVARCHAR(50)) AS IDCustomerOrder, LEFT(o.CardName, 150) AS Cliente,
       LTRIM(RTRIM(o.U_Celular)) AS Celular, o.TrnspCode, l.WareHouseCode AS Whs,
       l.IDLine, CAST(l.IDProduct AS NVARCHAR(30)) AS IdProduct, CAST(ISNULL(p.InternIDProduct, '''') AS NVARCHAR(30)) AS InternIdProduct,
       CAST(ISNULL(p.ProductName, l.LineDescription) AS NVARCHAR(255)) AS Descripcion,
       l.QtyOrdered, l.ToPick, ISNULL(p.UnitMass, 0) AS UnitMass, ISNULL(oi.InvntItem, ''Y'') AS InvntItem
FROM lisa_sbomcp.dbo.CustomerOrderLine l WITH (NOLOCK)
JOIN lisa_sbomcp.dbo.CustomerOrder co WITH (NOLOCK) ON co.IDCustomerOrder = l.IDCustomerOrder
JOIN sbomcp.dbo.ORDR o WITH (NOLOCK) ON o.DocNum = TRY_CAST(co.IDAccountableOrder AS INT)
LEFT JOIN lisa_sbomcp.dbo.Product p WITH (NOLOCK) ON p.IDProduct = l.IDProduct
LEFT JOIN sbomcp.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = p.InternIDProduct COLLATE DATABASE_DEFAULT
WHERE l.Released = 1 AND ISNULL(l.ExistInSAP, 1) = 1
  AND o.DocStatus = ''O'' AND o.CANCELED = ''N''
  AND l.WareHouseCode IN (' + @Bodegas + N')'
    + CASE WHEN @TrnspCode IS NOT NULL THEN N' AND o.TrnspCode = ' + CAST(@TrnspCode AS NVARCHAR(10)) ELSE N'' END
    + CASE WHEN @CreadaDesde IS NOT NULL THEN N' AND o.CreateDate >= ''' + CONVERT(CHAR(8), @CreadaDesde, 112) + N'''' ELSE N'' END
    + CASE WHEN @DocNum IS NOT NULL THEN N' AND co.IDAccountableOrder = ''' + CAST(@DocNum AS NVARCHAR(12)) + N'''' ELSE N'' END
    + N'
  AND EXISTS (SELECT 1 FROM lisa_sbomcp.dbo.CustomerOrderLine l2 WITH (NOLOCK)
              WHERE l2.IDCustomerOrder = l.IDCustomerOrder AND l2.Released = 1 AND l2.ToPick > 0
                AND l2.WareHouseCode = l.WareHouseCode AND ISNULL(l2.ExistInSAP, 1) = 1)';
    DECLARE @sql NVARCHAR(MAX) = N'INSERT INTO #lin (DocNum, IDCustomerOrder, Cliente, Celular, TrnspCode, Whs, Line_ID, IdProduct, InternIdProduct, Descripcion, Cantidad, CantidadPendiente, UnitWeight, InvntItem) '
        + N'SELECT * FROM OPENQUERY([server-sql], ''' + REPLACE(@q, N'''', N'''''') + N''')';
    EXEC (@sql);
END;
GO

-- Inserta como pedidos (en la ruta del día de su centro) las OV de #lin que se indiquen
-- en #nuevas (DocNum, ID_Centro). Devuelve cuántas entraron.
CREATE OR ALTER PROCEDURE dbo.SP_RetiraMX_InsertarPedidos
    @Insertadas INT OUTPUT
AS
BEGIN
    SET NOCOUNT ON;
    SET @Insertadas = 0;
    DECLARE @c INT, @rp INT;
    DECLARE cur CURSOR LOCAL FAST_FORWARD FOR SELECT DISTINCT ID_Centro FROM #nuevas;
    OPEN cur;
    FETCH NEXT FROM cur INTO @c;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @rp = NULL;
        EXEC dbo.SP_RetiraMX_RutaDelDia @ID_Centro = @c, @ID_RoutePlan = @rp OUTPUT;
        IF @rp IS NOT NULL
        BEGIN
            BEGIN TRAN;
            INSERT INTO dbo.OrderPickingManagement
                (ID_RoutePlan, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
                 TotalLineas, TotalUnidades, PesoTotal, Estado, ID_Centro, Pais, ClienteNombre, Telefono)
            SELECT @rp, orp.RouteNumber, CAST(n.DocNum AS NVARCHAR(50)), 'OV', MAX(l.IDCustomerOrder), CAST(n.DocNum AS NVARCHAR(50)),
                   COUNT(*), SUM(ISNULL(l.Cantidad, 0)), SUM(ISNULL(l.Cantidad, 0) * ISNULL(l.UnitWeight, 0)),
                   'Pendiente', @c, cd.Pais, MAX(l.Cliente),
                   MAX(CASE WHEN LEN(ISNULL(l.Celular, '')) >= 8 THEN l.Celular END)
            FROM #nuevas n
            JOIN #lin l ON l.DocNum = n.DocNum
            JOIN dbo.CentroDistribucion cd ON cd.ID_Centro = n.ID_Centro AND cd.Codigo = l.Whs
            JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = @rp
            WHERE n.ID_Centro = @c
            GROUP BY n.DocNum, orp.RouteNumber, cd.Pais;
            SET @Insertadas += @@ROWCOUNT;

            INSERT INTO dbo.OrderPickingTask
                (ID_OrderPicking, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
                 Line_ID, IdProduct, InternIdProduct, Descripcion, Cantidad, CantidadPendiente,
                 UnitWeight, Estado, FechaLiberacion, ID_Centro, Pais)
            SELECT opm.ID_OrderPicking, opm.RouteNumber, opm.OV_Number, 'OV', l.IDCustomerOrder, opm.IdAccountableOrder,
                   l.Line_ID, l.IdProduct, l.InternIdProduct, l.Descripcion, l.Cantidad,
                   CASE WHEN l.InvntItem = 'N' THEN 0 ELSE l.CantidadPendiente END,
                   l.UnitWeight,
                   CASE WHEN l.InvntItem = 'N' OR ISNULL(l.CantidadPendiente, 0) = 0 THEN 'Finalizado' ELSE 'Pendiente' END,
                   GETDATE(), opm.ID_Centro, opm.Pais
            FROM #nuevas n
            JOIN dbo.CentroDistribucion cd ON cd.ID_Centro = n.ID_Centro
            JOIN #lin l ON l.DocNum = n.DocNum AND l.Whs = cd.Codigo
            JOIN dbo.OrderPickingManagement opm ON opm.ID_RoutePlan = @rp AND opm.OV_Number = CAST(n.DocNum AS NVARCHAR(50)) AND opm.DocType = 'OV'
                                               AND opm.Estado = 'Pendiente' AND opm.ID_Operario IS NULL
            WHERE n.ID_Centro = @c
              AND NOT EXISTS (SELECT 1 FROM dbo.OrderPickingTask t WHERE t.ID_OrderPicking = opm.ID_OrderPicking AND t.Line_ID = l.Line_ID);
            COMMIT;
        END
        FETCH NEXT FROM cur INTO @c;
    END
    CLOSE cur;
    DEALLOCATE cur;
END;
GO

-- ============================================================
-- 4) Ciclo de cliente retira México (cada 30 s, desde SP_UpdateOrderPickingTasksLisa).
--    a) Entrada: OV de cliente retira liberadas en Lisa con pendiente, de la bodega del
--       centro, abiertas en SAP, creadas en los últimos DiasMax días (ventana móvil),
--       que nunca estuvieron en el tablero de México.
--    b) Avance de los pedidos sin operario (el refresco por país solo ve los asignados)
--       y líneas nuevas liberadas después en Lisa.
--    c) Pedido con todo pickeado -> 'Finalizado' (= listo para entregar).
--    d) Entrega en SAP -> FechaEntregaSAP (= entregado; si no estaba listo, se cierra).
--    e) OV cerrada o cancelada en SAP sin entrega -> 'Quitado' por SISTEMA.
--    f) Rutas ocultas de días anteriores sin pedidos abiertos -> 'Finalizado'.
--    No escribe en SAP ni en Lisa.
-- ============================================================
CREATE OR ALTER PROCEDURE dbo.SP_RetiraMX_Ciclo
AS
BEGIN
    SET NOCOUNT ON;
    IF NOT EXISTS (SELECT 1 FROM dbo.CentroClienteRetira g JOIN dbo.CentroDistribucion cd ON cd.ID_Centro = g.ID_Centro WHERE cd.Pais = 'MX')
        RETURN;

    CREATE TABLE #lin (
        DocNum INT NOT NULL, IDCustomerOrder NVARCHAR(50) COLLATE DATABASE_DEFAULT NULL,
        Cliente NVARCHAR(150) COLLATE DATABASE_DEFAULT NULL, Celular NVARCHAR(60) COLLATE DATABASE_DEFAULT NULL,
        TrnspCode INT NULL, Whs NVARCHAR(8) COLLATE DATABASE_DEFAULT NULL, Line_ID INT NOT NULL,
        IdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT NULL, InternIdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT NULL,
        Descripcion NVARCHAR(255) COLLATE DATABASE_DEFAULT NULL, Cantidad NUMERIC(18,6) NULL, CantidadPendiente NUMERIC(18,6) NULL,
        UnitWeight NUMERIC(18,6) NULL, InvntItem NVARCHAR(1) COLLATE DATABASE_DEFAULT NULL);
    CREATE TABLE #nuevas (DocNum INT NOT NULL, ID_Centro INT NOT NULL);

    -- ── a) Entrada automática (por cada centro MX activo) ──
    DECLARE @c INT, @cod NVARCHAR(8), @trn INT, @desde DATE, @n INT;
    DECLARE cg CURSOR LOCAL FAST_FORWARD FOR
        SELECT g.ID_Centro, cd.Codigo, g.TrnspCode,
               CASE WHEN g.Desde > CAST(DATEADD(day, -g.DiasMax, GETDATE()) AS DATE) THEN g.Desde
                    ELSE CAST(DATEADD(day, -g.DiasMax, GETDATE()) AS DATE) END
        FROM dbo.CentroClienteRetira g JOIN dbo.CentroDistribucion cd ON cd.ID_Centro = g.ID_Centro
        WHERE g.Activo = 1 AND cd.Pais = 'MX';
    OPEN cg;
    FETCH NEXT FROM cg INTO @c, @cod, @trn, @desde;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        BEGIN TRY
            DELETE FROM #lin; DELETE FROM #nuevas;
            DECLARE @bod NVARCHAR(20) = N'''' + @cod + N'''';
            EXEC dbo.SP_RetiraMX_LeerOV @Bodegas = @bod, @TrnspCode = @trn, @CreadaDesde = @desde;
            INSERT INTO #nuevas (DocNum, ID_Centro)
            SELECT DISTINCT l.DocNum, @c FROM #lin l
            WHERE NOT EXISTS (SELECT 1 FROM dbo.OrderPickingManagement o
                              WHERE o.Pais = 'MX' AND o.DocType = 'OV' AND o.OV_Number = CAST(l.DocNum AS NVARCHAR(50)));
            IF EXISTS (SELECT 1 FROM #nuevas)
            BEGIN
                EXEC dbo.SP_RetiraMX_InsertarPedidos @Insertadas = @n OUTPUT;
                IF @n > 0 PRINT 'Retira MX: ' + CAST(@n AS VARCHAR(10)) + ' OV nuevas en centro ' + CAST(@c AS VARCHAR(10));
            END
        END TRY
        BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK;
            PRINT 'Retira MX: entrada fallida en centro ' + CAST(@c AS VARCHAR(10)) + ': ' + ERROR_MESSAGE();
        END CATCH
        FETCH NEXT FROM cg INTO @c, @cod, @trn, @desde;
    END
    CLOSE cg;
    DEALLOCATE cg;

    -- Pedidos de cliente retira MX vivos (sin entrega en SAP y no quitados)
    CREATE TABLE #vivos (ID_OrderPicking INT PRIMARY KEY, DocNum INT, IDCustomerOrder NVARCHAR(50) COLLATE DATABASE_DEFAULT,
                         Estado NVARCHAR(100) COLLATE DATABASE_DEFAULT, Whs NVARCHAR(20) COLLATE DATABASE_DEFAULT);
    INSERT INTO #vivos
    SELECT opm.ID_OrderPicking, TRY_CAST(opm.OV_Number AS INT), opm.IDCustomerOrder, opm.Estado, orp.AlmacenOrigen
    FROM dbo.OrderPickingManagement opm
    JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
    WHERE orp.TipoRuta = 'Retira' AND orp.Pais = 'MX'
      AND opm.FechaEntregaSAP IS NULL AND opm.Estado <> 'Quitado'
      AND TRY_CAST(opm.OV_Number AS INT) IS NOT NULL;
    IF NOT EXISTS (SELECT 1 FROM #vivos) GOTO dias;

    DECLARE @lista NVARCHAR(MAX), @q NVARCHAR(MAX), @sql NVARCHAR(MAX);

    -- ── b) Avance de pedidos sin operario y líneas nuevas (lectura de Lisa) ──
    BEGIN TRY
        CREATE TABLE #lisa (IDCustomerOrder NVARCHAR(50) COLLATE DATABASE_DEFAULT, Line_ID INT, Whs NVARCHAR(8) COLLATE DATABASE_DEFAULT,
                            Released BIT, ToPick NUMERIC(18,6), QtyOrdered NUMERIC(18,6), ExistInSAP INT,
                            IdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT, InternIdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT,
                            Descripcion NVARCHAR(255) COLLATE DATABASE_DEFAULT, UnitMass NUMERIC(18,6), InvntItem NVARCHAR(1) COLLATE DATABASE_DEFAULT);
        SELECT @lista = STUFF((SELECT DISTINCT ',' + IDCustomerOrder FROM #vivos
                               WHERE Estado <> 'Finalizado' AND TRY_CAST(IDCustomerOrder AS INT) IS NOT NULL
                               FOR XML PATH('')), 1, 1, '');
        IF @lista IS NOT NULL
        BEGIN
            SET @q = N'
SELECT CAST(l.IDCustomerOrder AS NVARCHAR(50)), l.IDLine, l.WareHouseCode, l.Released, l.ToPick, l.QtyOrdered, CAST(ISNULL(l.ExistInSAP, 1) AS INT),
       CAST(l.IDProduct AS NVARCHAR(30)), CAST(ISNULL(p.InternIDProduct, '''') AS NVARCHAR(30)), CAST(ISNULL(p.ProductName, l.LineDescription) AS NVARCHAR(255)),
       ISNULL(p.UnitMass, 0), ISNULL(oi.InvntItem, ''Y'')
FROM lisa_sbomcp.dbo.CustomerOrderLine l WITH (NOLOCK)
LEFT JOIN lisa_sbomcp.dbo.Product p WITH (NOLOCK) ON p.IDProduct = l.IDProduct
LEFT JOIN sbomcp.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = p.InternIDProduct COLLATE DATABASE_DEFAULT
WHERE l.IDCustomerOrder IN (' + @lista + N')';
            SET @sql = N'INSERT INTO #lisa SELECT * FROM OPENQUERY([server-sql], ''' + REPLACE(@q, N'''', N'''''') + N''')';
            EXEC (@sql);

            -- Avance: solo tareas 'Pendiente' (las 'En Proceso' las lleva SP_UpdateOrderPickingLisa_PorPais).
            -- El trigger TR_OrderPickingTask_Finalizado cierra la tarea al llegar a 0.
            UPDATE t
            SET t.CantidadPendiente = CASE WHEN s.ExistInSAP = 0 THEN 0 ELSE s.ToPick END,
                t.UltimaActualizacion = GETDATE()
            FROM dbo.OrderPickingTask t
            JOIN #vivos v ON v.ID_OrderPicking = t.ID_OrderPicking
            JOIN #lisa s ON s.IDCustomerOrder = v.IDCustomerOrder AND s.Line_ID = t.Line_ID
            WHERE t.Estado = 'Pendiente' AND v.Estado <> 'Finalizado'
              AND ISNULL(t.CantidadPendiente, -1) <> CASE WHEN s.ExistInSAP = 0 THEN 0 ELSE ISNULL(s.ToPick, -1) END;

            -- Líneas liberadas después en Lisa (misma bodega): entran al pedido; si ya tiene
            -- operario entran 'En Proceso' para que el refresco por país las vea.
            INSERT INTO dbo.OrderPickingTask
                (ID_OrderPicking, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
                 Line_ID, IdProduct, InternIdProduct, Descripcion, Cantidad, CantidadPendiente,
                 UnitWeight, Estado, FechaLiberacion, ID_Centro, Pais, ID_Operario)
            SELECT opm.ID_OrderPicking, opm.RouteNumber, opm.OV_Number, 'OV', s.IDCustomerOrder, opm.IdAccountableOrder,
                   s.Line_ID, s.IdProduct, s.InternIdProduct, s.Descripcion, s.QtyOrdered,
                   CASE WHEN s.InvntItem = 'N' THEN 0 ELSE s.ToPick END, s.UnitMass,
                   CASE WHEN s.InvntItem = 'N' OR ISNULL(s.ToPick, 0) = 0 THEN 'Finalizado'
                        WHEN opm.ID_Operario IS NOT NULL THEN 'En Proceso' ELSE 'Pendiente' END,
                   GETDATE(), opm.ID_Centro, opm.Pais, opm.ID_Operario
            FROM #vivos v
            JOIN dbo.OrderPickingManagement opm ON opm.ID_OrderPicking = v.ID_OrderPicking
            JOIN #lisa s ON s.IDCustomerOrder = v.IDCustomerOrder AND s.Whs = v.Whs
            WHERE v.Estado <> 'Finalizado' AND s.Released = 1 AND s.ExistInSAP = 1 AND ISNULL(s.ToPick, 0) > 0
              AND NOT EXISTS (SELECT 1 FROM dbo.OrderPickingTask t WHERE t.ID_OrderPicking = v.ID_OrderPicking AND t.Line_ID = s.Line_ID);

            IF @@ROWCOUNT > 0
                UPDATE opm
                SET opm.TotalLineas = x.n, opm.TotalUnidades = x.u, opm.PesoTotal = x.p
                FROM dbo.OrderPickingManagement opm
                JOIN (SELECT t.ID_OrderPicking, COUNT(*) AS n, SUM(ISNULL(t.Cantidad, 0)) AS u,
                             SUM(ISNULL(t.Cantidad, 0) * ISNULL(t.UnitWeight, 0)) AS p
                      FROM dbo.OrderPickingTask t JOIN #vivos v ON v.ID_OrderPicking = t.ID_OrderPicking
                      GROUP BY t.ID_OrderPicking) x ON x.ID_OrderPicking = opm.ID_OrderPicking;
        END
    END TRY
    BEGIN CATCH
        PRINT 'Retira MX: lectura de Lisa fallida: ' + ERROR_MESSAGE();
    END CATCH

    -- ── c) Todo pickeado -> listo para entregar ──
    UPDATE opm
    SET opm.Estado = 'Finalizado', opm.FechaFin = ISNULL(opm.FechaFin, GETDATE())
    FROM dbo.OrderPickingManagement opm
    JOIN #vivos v ON v.ID_OrderPicking = opm.ID_OrderPicking
    WHERE opm.Estado NOT IN ('Finalizado', 'Quitado')
      AND EXISTS (SELECT 1 FROM dbo.OrderPickingTask t WHERE t.ID_OrderPicking = opm.ID_OrderPicking)
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderPickingTask t WHERE t.ID_OrderPicking = opm.ID_OrderPicking
                        AND ISNULL(t.CantidadPendiente, 0) > 0);

    -- ── d) y e) Entrega / cierre en SAP ──
    BEGIN TRY
        CREATE TABLE #sap (DocNum INT PRIMARY KEY, DocStatus NVARCHAR(1) COLLATE DATABASE_DEFAULT, Cancelada NVARCHAR(1) COLLATE DATABASE_DEFAULT, Entrega DATETIME);
        SELECT @lista = STUFF((SELECT DISTINCT ',' + CAST(DocNum AS VARCHAR(12)) FROM #vivos FOR XML PATH('')), 1, 1, '');
        SET @q = N'
SELECT o.DocNum, o.DocStatus, o.CANCELED,
       (SELECT MIN(DATEADD(second, (d.CreateTS / 10000) * 3600 + ((d.CreateTS / 100) % 100) * 60 + d.CreateTS % 100, d.CreateDate))
        FROM sbomcp.dbo.ODLN d WITH (NOLOCK)
        WHERE d.CANCELED = ''N'' AND EXISTS (SELECT 1 FROM sbomcp.dbo.DLN1 l WITH (NOLOCK)
                                           WHERE l.DocEntry = d.DocEntry AND l.BaseType = 17 AND l.BaseEntry = o.DocEntry)) AS Entrega
FROM sbomcp.dbo.ORDR o WITH (NOLOCK)
WHERE o.DocNum IN (' + @lista + N')';
        SET @sql = N'INSERT INTO #sap SELECT * FROM OPENQUERY([server-sql], ''' + REPLACE(@q, N'''', N'''''') + N''')';
        EXEC (@sql);

        -- d) Entregada en SAP
        UPDATE opm
        SET opm.FechaEntregaSAP = s.Entrega,
            opm.Estado = 'Finalizado',
            opm.FechaFin = ISNULL(opm.FechaFin, s.Entrega)
        FROM dbo.OrderPickingManagement opm
        JOIN #vivos v ON v.ID_OrderPicking = opm.ID_OrderPicking
        JOIN #sap s ON s.DocNum = v.DocNum
        WHERE s.Entrega IS NOT NULL;

        UPDATE t
        SET t.CantidadPendiente = 0, t.Estado = 'Finalizado', t.UltimaActualizacion = GETDATE()
        FROM dbo.OrderPickingTask t
        JOIN #vivos v ON v.ID_OrderPicking = t.ID_OrderPicking
        JOIN #sap s ON s.DocNum = v.DocNum
        WHERE s.Entrega IS NOT NULL AND (t.Estado <> 'Finalizado' OR ISNULL(t.CantidadPendiente, 0) <> 0);

        -- e) Cerrada o cancelada sin entrega -> sale del tablero
        UPDATE opm
        SET opm.Estado = 'Quitado', opm.FechaQuitado = GETDATE(), opm.UsuarioQuitado = 'SISTEMA',
            opm.MotivoQuitado = CASE WHEN s.Cancelada = 'Y' THEN 'OV cancelada en SAP' ELSE 'OV cerrada en SAP sin entrega' END
        FROM dbo.OrderPickingManagement opm
        JOIN #vivos v ON v.ID_OrderPicking = opm.ID_OrderPicking
        JOIN #sap s ON s.DocNum = v.DocNum
        WHERE s.Entrega IS NULL AND (s.DocStatus = 'C' OR s.Cancelada = 'Y');

        UPDATE t
        SET t.Estado = 'Quitado', t.UltimaActualizacion = GETDATE()
        FROM dbo.OrderPickingTask t
        JOIN dbo.OrderPickingManagement opm ON opm.ID_OrderPicking = t.ID_OrderPicking
        JOIN #vivos v ON v.ID_OrderPicking = opm.ID_OrderPicking
        WHERE opm.Estado = 'Quitado' AND t.Estado IN ('Pendiente', 'En Proceso');
    END TRY
    BEGIN CATCH
        PRINT 'Retira MX: lectura de SAP fallida: ' + ERROR_MESSAGE();
    END CATCH

dias:
    -- ── f) Rutas ocultas de días anteriores sin pedidos abiertos ──
    UPDATE orp
    SET orp.Estado = 'Finalizado',
        orp.FechaFin = ISNULL((SELECT MAX(o.FechaFin) FROM dbo.OrderPickingManagement o WHERE o.ID_RoutePlan = orp.ID_RoutePlan), GETDATE())
    FROM dbo.OrderRoutePlan orp
    WHERE orp.TipoRuta = 'Retira' AND orp.Pais = 'MX' AND orp.Estado <> 'Finalizado'
      AND orp.FechaPlanificacion < CAST(GETDATE() AS DATE)
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderPickingManagement o
                      WHERE o.ID_RoutePlan = orp.ID_RoutePlan AND o.Estado NOT IN ('Finalizado', 'Quitado'));
END;
GO

-- ============================================================
-- 5) Liberar OV (botón "+ Liberar OV" del tablero). Mete una OV que no entró sola.
--    @Confirmar = 0: solo valida y devuelve la vista previa (no escribe).
--    @Confirmar = 1: valida y la mete en la ruta del día del centro.
--    Devuelve una fila: Ok, Mensaje, Aviso, DocNum, Cliente, FormaEnvio, Lineas, Unidades, Peso, ID_OrderPicking.
-- ============================================================
CREATE OR ALTER PROCEDURE dbo.SP_RetiraMX_LiberarOV
    @DocNum    INT,
    @ID_Centro INT,
    @Usuario   NVARCHAR(100),
    @Confirmar BIT = 0
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @ok BIT = 0, @msg NVARCHAR(300) = NULL, @aviso NVARCHAR(300) = NULL, @id INT = NULL;
    DECLARE @cod NVARCHAR(8), @pais NVARCHAR(10), @trn INT;

    SELECT @cod = cd.Codigo, @pais = cd.Pais, @trn = g.TrnspCode
    FROM dbo.CentroDistribucion cd JOIN dbo.CentroClienteRetira g ON g.ID_Centro = cd.ID_Centro
    WHERE cd.ID_Centro = @ID_Centro;

    CREATE TABLE #lin (
        DocNum INT NOT NULL, IDCustomerOrder NVARCHAR(50) COLLATE DATABASE_DEFAULT NULL,
        Cliente NVARCHAR(150) COLLATE DATABASE_DEFAULT NULL, Celular NVARCHAR(60) COLLATE DATABASE_DEFAULT NULL,
        TrnspCode INT NULL, Whs NVARCHAR(8) COLLATE DATABASE_DEFAULT NULL, Line_ID INT NOT NULL,
        IdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT NULL, InternIdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT NULL,
        Descripcion NVARCHAR(255) COLLATE DATABASE_DEFAULT NULL, Cantidad NUMERIC(18,6) NULL, CantidadPendiente NUMERIC(18,6) NULL,
        UnitWeight NUMERIC(18,6) NULL, InvntItem NVARCHAR(1) COLLATE DATABASE_DEFAULT NULL);
    CREATE TABLE #nuevas (DocNum INT NOT NULL, ID_Centro INT NOT NULL);

    IF @cod IS NULL OR @pais <> 'MX'
        SET @msg = 'Este centro no tiene cliente retira de México configurado.';
    ELSE IF EXISTS (SELECT 1 FROM dbo.OrderPickingManagement o JOIN dbo.OrderRoutePlan r ON r.ID_RoutePlan = o.ID_RoutePlan
                    WHERE o.Pais = @pais AND o.DocType = 'OV' AND o.OV_Number = CAST(@DocNum AS NVARCHAR(50))
                      AND r.TipoRuta = 'Retira' AND o.FechaEntregaSAP IS NULL AND o.Estado NOT IN ('Finalizado', 'Quitado'))
        SET @msg = 'La OV ya está activa en el tablero.';
    ELSE IF EXISTS (SELECT 1 FROM dbo.OrderPickingManagement o JOIN dbo.OrderRoutePlan r ON r.ID_RoutePlan = o.ID_RoutePlan
                    WHERE o.Pais = @pais AND o.DocType = 'OV' AND o.OV_Number = CAST(@DocNum AS NVARCHAR(50))
                      AND r.TipoRuta = 'Ruta' AND r.Estado <> 'Finalizado')
        SET @msg = 'La OV está en un cuadro de ruta activo.';
    ELSE
    BEGIN
        BEGIN TRY
            DECLARE @bod NVARCHAR(20) = N'''' + @cod + N'''';
            EXEC dbo.SP_RetiraMX_LeerOV @Bodegas = @bod, @DocNum = @DocNum;
            IF NOT EXISTS (SELECT 1 FROM #lin)
                SET @msg = 'La OV no existe, no está abierta en SAP, no está liberada en Lisa, no tiene pendiente por pickear o no es de la bodega ' + @cod + '.';
            ELSE
            BEGIN
                SET @ok = 1;
                IF (SELECT MAX(TrnspCode) FROM #lin) <> @trn
                    SET @aviso = 'La forma de envío de la OV no es cliente retira.';
                IF @Confirmar = 1
                BEGIN
                    INSERT INTO #nuevas (DocNum, ID_Centro) VALUES (@DocNum, @ID_Centro);
                    DECLARE @n INT;
                    EXEC dbo.SP_RetiraMX_InsertarPedidos @Insertadas = @n OUTPUT;
                    SELECT TOP 1 @id = o.ID_OrderPicking FROM dbo.OrderPickingManagement o JOIN dbo.OrderRoutePlan r ON r.ID_RoutePlan = o.ID_RoutePlan
                    WHERE r.TipoRuta = 'Retira' AND o.Pais = @pais AND o.OV_Number = CAST(@DocNum AS NVARCHAR(50)) ORDER BY o.ID_OrderPicking DESC;
                    IF ISNULL(@n, 0) = 0 BEGIN SET @ok = 0; SET @msg = 'No se pudo meter la OV.'; END
                    ELSE SET @msg = 'OV metida al tablero por ' + ISNULL(@Usuario, '?') + '.';
                END
            END
        END TRY
        BEGIN CATCH
            IF @@TRANCOUNT > 0 ROLLBACK;
            SET @ok = 0; SET @msg = 'Error al consultar Lisa/SAP: ' + LEFT(ERROR_MESSAGE(), 200);
        END CATCH
    END

    SELECT @ok AS Ok, @msg AS Mensaje, @aviso AS Aviso, @DocNum AS DocNum,
           (SELECT MAX(Cliente) FROM #lin) AS Cliente,
           (SELECT MAX(TrnspCode) FROM #lin) AS FormaEnvio,
           (SELECT COUNT(*) FROM #lin WHERE Whs = @cod) AS Lineas,
           (SELECT SUM(Cantidad) FROM #lin WHERE Whs = @cod) AS Unidades,
           (SELECT SUM(Cantidad * UnitWeight) FROM #lin WHERE Whs = @cod) AS Peso,
           @id AS ID_OrderPicking;
END;
GO

-- ============================================================
-- 6) Quitar OV del tablero (botón ✕). Con o sin operario; motivo obligatorio.
--    No toca Lisa ni SAP. Se puede volver a meter con Liberar OV.
-- ============================================================
CREATE OR ALTER PROCEDURE dbo.SP_RetiraMX_QuitarOV
    @ID_OrderPicking INT,
    @ID_Centro       INT,
    @Usuario         NVARCHAR(100),
    @Motivo          NVARCHAR(200)
AS
BEGIN
    SET NOCOUNT ON;
    IF LEN(LTRIM(RTRIM(ISNULL(@Motivo, '')))) = 0
    BEGIN SELECT CAST(0 AS BIT) AS Ok, 'El motivo es obligatorio.' AS Mensaje; RETURN; END

    BEGIN TRAN;
    UPDATE opm
    SET opm.Estado = 'Quitado', opm.FechaQuitado = GETDATE(),
        opm.UsuarioQuitado = LEFT(@Usuario, 100), opm.MotivoQuitado = LEFT(LTRIM(RTRIM(@Motivo)), 200)
    FROM dbo.OrderPickingManagement opm
    JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
    WHERE opm.ID_OrderPicking = @ID_OrderPicking AND opm.ID_Centro = @ID_Centro
      AND orp.TipoRuta = 'Retira' AND opm.FechaEntregaSAP IS NULL AND opm.Estado <> 'Quitado';

    IF @@ROWCOUNT = 0
    BEGIN
        ROLLBACK;
        SELECT CAST(0 AS BIT) AS Ok, 'La OV no está en el tablero de cliente retira de este centro, ya se entregó o ya se quitó.' AS Mensaje;
        RETURN;
    END

    UPDATE dbo.OrderPickingTask
    SET Estado = 'Quitado', UltimaActualizacion = GETDATE()
    WHERE ID_OrderPicking = @ID_OrderPicking AND Estado IN ('Pendiente', 'En Proceso');
    COMMIT;
    SELECT CAST(1 AS BIT) AS Ok, 'OV quitada del tablero.' AS Mensaje;
END;
GO

-- ============================================================
-- 7) Tiempos de cliente retira (con país y centro).
--    Entrada = cuando entró al tablero; Asignación = inicio real del operario
--    (TR_OrderPickingMgmt_ReasignarTiempo la mueve cuando el operario termina el pedido
--    anterior); Listo = todo pickeado; Entrega = entrega en SAP.
-- ============================================================
CREATE OR ALTER VIEW dbo.vw_TiemposClienteRetira
AS
SELECT opm.Pais, opm.ID_Centro, cd.Nombre AS Centro, CAST(opm.FechaInicio AS DATE) AS Dia,
       opm.OV_Number AS OV, opm.ClienteNombre AS Cliente, opm.ID_Operario, op.Nombre AS Operario,
       opm.Estado, opm.TotalLineas, opm.TotalUnidades, opm.PesoTotal,
       opm.FechaInicio AS FechaEntrada, opm.FechaAsignacion, opm.FechaFin AS FechaListo, opm.FechaEntregaSAP AS FechaEntrega,
       opm.FechaQuitado, opm.UsuarioQuitado, opm.MotivoQuitado,
       DATEDIFF(minute, opm.FechaInicio, opm.FechaAsignacion) AS MinEsperaOperario,
       DATEDIFF(minute, opm.FechaAsignacion, opm.FechaFin)    AS MinPicking,
       DATEDIFF(minute, opm.FechaInicio, opm.FechaFin)        AS MinHastaListo,
       DATEDIFF(minute, opm.FechaFin, opm.FechaEntregaSAP)    AS MinListoAEntrega,
       DATEDIFF(minute, opm.FechaInicio, opm.FechaEntregaSAP) AS MinTotal
FROM dbo.OrderPickingManagement opm
JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan AND orp.TipoRuta = 'Retira'
JOIN dbo.CentroDistribucion cd ON cd.ID_Centro = opm.ID_Centro
LEFT JOIN dbo.Operario op ON op.ID_Operario = opm.ID_Operario;
GO

-- ============================================================
-- Enganche en los procesos compartidos
-- ============================================================
CREATE OR ALTER PROCEDURE [dbo].[SP_UpdateOrderPickingTasksLisa]
AS
BEGIN
    SET NOCOUNT ON;
    SET LOCK_TIMEOUT 5000;

    DECLARE @msg VARCHAR(200), @retry INT, @done BIT;

    IF OBJECT_ID('tempdb..#RoutesProcessed') IS NOT NULL DROP TABLE #RoutesProcessed;
    -- COLLATE DATABASE_DEFAULT: la tabla temp toma la colación de la BD (CP850),
    -- no la de tempdb (CP1); evita el conflicto al comparar rp.Pais = t0.Pais.
    CREATE TABLE #RoutesProcessed (RouteNumber INT, Pais NVARCHAR(10) COLLATE DATABASE_DEFAULT);

    -- ── Refresco por país (modalidad order). Agregar países aquí. ──
    EXEC dbo.SP_UpdateOrderPickingLisa_PorPais @Pais = 'SV', @LisaDb = 'lisa_sbointergres', @SapDb = 'sbointergres';
    EXEC dbo.SP_UpdateOrderPickingLisa_PorPais @Pais = 'HN', @LisaDb = 'lisa_sbopym',       @SapDb = 'sbopym';
    EXEC dbo.SP_UpdateOrderPickingLisa_PorPais @Pais = 'GT', @LisaDb = 'lisa_sboferco',     @SapDb = 'sboferco';
    -- México: aislado; una falla de Lisa/SAP México no frena el resto del ciclo.
    BEGIN TRY
        EXEC dbo.SP_UpdateOrderPickingLisa_PorPais @Pais = 'MX', @LisaDb = 'lisa_sbomcp', @SapDb = 'sbomcp';
    END TRY
    BEGIN CATCH
        SET @msg = '[MX] Refresco Lisa fallido: ' + LEFT(ERROR_MESSAGE(), 150);
        RAISERROR(@msg, 0, 0) WITH NOWAIT;
    END CATCH
    -- Cliente retira México: entrada de OV, avance sin operario, entrega y limpieza. Aislado.
    BEGIN TRY
        EXEC dbo.SP_RetiraMX_Ciclo;
    END TRY
    BEGIN CATCH
        SET @msg = '[MX] Cliente retira fallido: ' + LEFT(ERROR_MESSAGE(), 150);
        RAISERROR(@msg, 0, 0) WITH NOWAIT;
    END CATCH

    -- Sync de "No Despachada" (Escuintla): marca/desmarca OVs según sigan o no
    -- en el cuadro de SAP. ANTES del cierre, para que una OV recién marcada no
    -- bloquee el cierre del cuadro en esta misma corrida.
    -- Lectura ÚNICA de los cuadros activos de Escuintla en SAP (cabecera + líneas),
    -- filtrada en SAP por OPENQUERY. La usan SyncNoDespachada, AutoDespacho y
    -- LimpiarHuerfanos (antes cada uno leía por su cuenta las tablas completas:
    -- ~4 s por ciclo). Si la lectura falla, se borran las tablas y cada SP vuelve a
    -- su lectura anterior.
    CREATE TABLE #CuadrosLeidos (RouteNumber INT PRIMARY KEY);
    CREATE TABLE #SapCuadroDet (
        DocNum     INT NOT NULL,
        Estado     NVARCHAR(10) COLLATE DATABASE_DEFAULT NULL,
        Placa      NVARCHAR(10) COLLATE DATABASE_DEFAULT NULL,
        UpdateDate DATETIME NULL,
        TieneLinea BIT NOT NULL,
        OV         NVARCHAR(15) COLLATE DATABASE_DEFAULT NULL
    );
    BEGIN TRY
        EXEC dbo.SP_SnapshotCuadrosSapEscuintla;
    END TRY
    BEGIN CATCH
        SET @msg = 'Lectura unica de cuadros SAP fallida (se usa la lectura anterior): ' + LEFT(ERROR_MESSAGE(), 100);
        RAISERROR(@msg, 0, 0) WITH NOWAIT;
        DROP TABLE #SapCuadroDet;
        DROP TABLE #CuadrosLeidos;
    END CATCH

    EXEC dbo.SP_SyncNoDespachadaEscuintla;

    -- ================================================
    -- Cierre 1: OrderPickingTask con CantidadPendiente = 0
    -- ================================================
    RAISERROR('Cerrando tareas finalizadas...', 0, 0) WITH NOWAIT;
    SET @retry = 0; SET @done = 0;
    WHILE @retry <= 3 AND @done = 0
    BEGIN
        BEGIN TRY
            UPDATE t0 WITH (ROWLOCK)
            SET Estado = 'Finalizado', UltimaActualizacion = GETDATE()
            FROM dbo.OrderPickingTask t0
            WHERE ISNULL(t0.CantidadPendiente, 0) = 0
              AND t0.Estado <> 'Finalizado'
              AND EXISTS (SELECT 1 FROM #RoutesProcessed rp
                          WHERE rp.RouteNumber = t0.RouteNumber AND rp.Pais = t0.Pais);
            SET @msg = 'Tareas cerradas: ' + CONVERT(VARCHAR, @@ROWCOUNT);
            RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
        END TRY
        BEGIN CATCH
            IF ERROR_NUMBER() = 1222 AND @retry < 3
            BEGIN SET @retry += 1; WAITFOR DELAY '00:00:03'; END
            ELSE BEGIN
                SET @msg = 'Cierre tareas fallido: ' + ERROR_MESSAGE();
                RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
            END
        END CATCH
    END

    -- ================================================
    -- Cierre 2: OrderPickingManagement
    -- ================================================
    RAISERROR('Cerrando OrderPickingManagement...', 0, 0) WITH NOWAIT;
    SET @retry = 0; SET @done = 0;
    WHILE @retry <= 3 AND @done = 0
    BEGIN
        BEGIN TRY
            ;WITH PendientePedido AS (
                SELECT opt.ID_OrderPicking, SUM(ISNULL(opt.CantidadPendiente, 0)) AS CantidadPendiente
                FROM dbo.OrderPickingTask opt WITH (NOLOCK)
                WHERE opt.Estado <> 'Pendiente'
                  AND EXISTS (SELECT 1 FROM #RoutesProcessed rp
                              WHERE rp.RouteNumber = opt.RouteNumber AND rp.Pais = opt.Pais)
                GROUP BY opt.ID_OrderPicking
            )
            UPDATE opm WITH (ROWLOCK)
            SET opm.Estado = 'Finalizado', opm.FechaFin = GETDATE()
            FROM dbo.OrderPickingManagement opm
            INNER JOIN PendientePedido pp ON pp.ID_OrderPicking = opm.ID_OrderPicking
            WHERE pp.CantidadPendiente = 0 AND ISNULL(opm.Estado, '') NOT IN ('Finalizado', 'Quitado');
            SET @msg = 'OrderPickingManagement cerrados: ' + CONVERT(VARCHAR, @@ROWCOUNT);
            RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
        END TRY
        BEGIN CATCH
            IF ERROR_NUMBER() = 1222 AND @retry < 3
            BEGIN SET @retry += 1; WAITFOR DELAY '00:00:03'; END
            ELSE BEGIN
                SET @msg = 'Cierre OPM fallido: ' + ERROR_MESSAGE();
                RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
            END
        END CATCH
    END

    -- ================================================
    -- Cierre 3: OrderRoutePlan (aislado por RouteNumber + Pais)
    -- ================================================
    RAISERROR('Cerrando OrderRoutePlan...', 0, 0) WITH NOWAIT;
    SET @retry = 0; SET @done = 0;
    WHILE @retry <= 3 AND @done = 0
    BEGIN
        BEGIN TRY
            UPDATE orp WITH (ROWLOCK)
            SET orp.Estado = 'Finalizado', orp.FechaFin = GETDATE()
            FROM dbo.OrderRoutePlan orp
            INNER JOIN (
                -- Las OVs marcadas No Despachada se excluyen: no bloquean el cierre.
                SELECT opt.RouteNumber, opt.Pais
                FROM dbo.OrderPickingTask opt WITH (NOLOCK)
                INNER JOIN dbo.OrderPickingManagement opm WITH (NOLOCK)
                        ON opm.ID_OrderPicking = opt.ID_OrderPicking
                WHERE EXISTS (SELECT 1 FROM #RoutesProcessed rp
                              WHERE rp.RouteNumber = opt.RouteNumber AND rp.Pais = opt.Pais)
                  AND opm.NoDespachada = 0
                GROUP BY opt.RouteNumber, opt.Pais
                HAVING SUM(ISNULL(opt.CantidadPendiente, 0)) = 0
            ) tareas ON tareas.RouteNumber = orp.RouteNumber AND tareas.Pais = orp.Pais
            WHERE orp.Estado <> 'Finalizado'
              AND orp.TipoRuta <> 'Retira';   -- la ruta oculta del día la cierra SP_RetiraMX_Ciclo
            SET @msg = 'OrderRoutePlan cerrados: ' + CONVERT(VARCHAR, @@ROWCOUNT);
            RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
        END TRY
        BEGIN CATCH
            IF ERROR_NUMBER() = 1222 AND @retry < 3
            BEGIN SET @retry += 1; WAITFOR DELAY '00:00:03'; END
            ELSE BEGIN
                SET @msg = 'Cierre ORP fallido: ' + ERROR_MESSAGE();
                RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
            END
        END CATCH
    END

    -- ================================================
    -- Cierre 2b: reconciliación de líneas huérfanas.
    -- Si un PEDIDO ya está 'Finalizado', sus tareas que quedaron pendientes NO se
    -- van a pickear → se cierran (CantidadPendiente=0, Estado='Finalizado'). Así la
    -- ruta puede llegar al 100% y cerrar. Solo rutas activas (Iniciado).
    -- ================================================
    UPDATE t
    SET t.CantidadPendiente = 0, t.Estado = 'Finalizado', t.UltimaActualizacion = GETDATE()
    FROM dbo.OrderPickingTask t
    INNER JOIN dbo.OrderPickingManagement opm ON opm.ID_OrderPicking = t.ID_OrderPicking
    INNER JOIN dbo.OrderRoutePlan orp ON orp.ID_RoutePlan = opm.ID_RoutePlan
    WHERE orp.Estado = 'Iniciado'
      AND opm.Estado = 'Finalizado'
      AND (ISNULL(t.CantidadPendiente, 0) > 0 OR t.Estado <> 'Finalizado');
    SET @msg = 'Lineas huerfanas cerradas: ' + CONVERT(VARCHAR, @@ROWCOUNT);
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    -- ================================================
    -- Cierre 4 (catch-all): cierra rutas 'Iniciado' que ya están 100% pero
    -- cuyas tareas NO estaban 'En Proceso' en esta corrida (p.ej. el picker
    -- las finalizó en la app) → nunca entraron a #RoutesProcessed y el Cierre 3
    -- no las evalúa. Independiente de #RoutesProcessed. FechaFin = último pick real.
    -- ================================================
    RAISERROR('Cierre catch-all OrderRoutePlan...', 0, 0) WITH NOWAIT;
    UPDATE orp
    SET orp.Estado = 'Finalizado',
        orp.FechaFin = ISNULL((
            SELECT MAX(t.UltimaActualizacion)
            FROM dbo.OrderPickingManagement opm
            INNER JOIN dbo.OrderPickingTask t ON t.ID_OrderPicking = opm.ID_OrderPicking
            WHERE opm.ID_RoutePlan = orp.ID_RoutePlan
        ), GETDATE())
    FROM dbo.OrderRoutePlan orp
    WHERE orp.Estado = 'Iniciado'
      AND orp.TipoRuta <> 'Retira'   -- la ruta oculta del día la cierra SP_RetiraMX_Ciclo
      AND EXISTS (
          SELECT 1 FROM dbo.OrderPickingManagement opm
          INNER JOIN dbo.OrderPickingTask t ON t.ID_OrderPicking = opm.ID_OrderPicking
          WHERE opm.ID_RoutePlan = orp.ID_RoutePlan)
      AND NOT EXISTS (
          SELECT 1 FROM dbo.OrderPickingManagement opm
          INNER JOIN dbo.OrderPickingTask t ON t.ID_OrderPicking = opm.ID_OrderPicking
          WHERE opm.ID_RoutePlan = orp.ID_RoutePlan
            AND opm.NoDespachada = 0
            AND ISNULL(t.CantidadPendiente, 0) > 0);
    SET @msg = 'Cierre catch-all cerrados: ' + CONVERT(VARCHAR, @@ROWCOUNT);
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    -- Renumerar prioridades de HUB Escuintla a 1..N contiguas en cada ciclo (cada 30s).
    -- Cierra los huecos cuando una ruta priorizada se completa/quita, sin depender del Node.
    EXEC dbo.SP_NormalizeEscuintlaPriorities;

    -- Auto-despacho HUB Escuintla: los cuadros con picking completo y PLACA
    -- asignada en SAP salen del tablero como Despachados (cada 30s).
    EXEC dbo.SP_AutoDespachoEscuintla;

    -- Limpiar huérfanos: cuadros activos cuyo cuadro en SAP ya no tiene líneas
    -- (borrado o vaciado) -> salen del tablero.
    EXEC dbo.SP_LimpiarHuerfanosEscuintla;

    -- México: despacho y huérfanos de los cuadros MX (lectura propia de SBOMCP), aislado.
    BEGIN TRY
        EXEC dbo.SP_CierreCuadrosMX;
    END TRY
    BEGIN CATCH
        SET @msg = '[MX] Cierre de cuadros fallido: ' + LEFT(ERROR_MESSAGE(), 150);
        RAISERROR(@msg, 0, 0) WITH NOWAIT;
    END CATCH

    IF OBJECT_ID('tempdb..#RoutesProcessed') IS NOT NULL DROP TABLE #RoutesProcessed;
    IF OBJECT_ID('tempdb..#SapCuadroDet') IS NOT NULL DROP TABLE #SapCuadroDet;
    IF OBJECT_ID('tempdb..#CuadrosLeidos') IS NOT NULL DROP TABLE #CuadrosLeidos;
    RAISERROR('SP completado.', 0, 0) WITH NOWAIT;
END;
GO

CREATE OR ALTER TRIGGER dbo.TR_OrderRoutePlan_EstadosFechas
ON dbo.OrderRoutePlan
AFTER UPDATE
AS
BEGIN
    SET NOCOUNT ON;

    -- Estado → Iniciado: marcar FechaInicio
    UPDATE orp
    SET FechaInicio = GETDATE()
    FROM dbo.OrderRoutePlan orp
    INNER JOIN inserted i ON orp.ID_RoutePlan = i.ID_RoutePlan
    INNER JOIN deleted d  ON orp.ID_RoutePlan = d.ID_RoutePlan
    WHERE i.Estado = 'Iniciado'
      AND (d.Estado IS NULL OR d.Estado <> 'Iniciado')
      AND orp.FechaInicio IS NULL;

    -- Estado → Iniciado: reconciliar líneas por cada ruta.
    --   GT/Escuintla y MX: RE-IMPORTAR (agrega/quita/preserva; candado vía ROLLBACK+RAISERROR).
    --   SV/HN: comportamiento anterior (crear con SP_AddOrderRouteTasks).
    DECLARE @ID_RoutePlan INT, @RouteNumber INT, @ID_Centro INT, @Pais NVARCHAR(10);

    DECLARE curRoute CURSOR LOCAL FAST_FORWARD FOR
        SELECT i.ID_RoutePlan, i.RouteNumber, i.ID_Centro, i.Pais
        FROM inserted i
        INNER JOIN deleted d ON i.ID_RoutePlan = d.ID_RoutePlan
        WHERE i.Estado = 'Iniciado'
          AND (d.Estado IS NULL OR d.Estado <> 'Iniciado')
          AND i.TipoRuta <> 'Retira';   -- ruta oculta de cliente retira: no tiene cuadro

    OPEN curRoute;
    FETCH NEXT FROM curRoute INTO @ID_RoutePlan, @RouteNumber, @ID_Centro, @Pais;

    WHILE @@FETCH_STATUS = 0
    BEGIN
        IF @Pais IN ('GT', 'MX')
            EXEC dbo.SP_ReimportOrderRouteLines @ID_RoutePlan = @ID_RoutePlan, @EmitResult = 0;
        ELSE
            EXEC dbo.SP_AddOrderRouteTasks @ID_RoutePlan, @RouteNumber, @ID_Centro, @Pais;
        FETCH NEXT FROM curRoute INTO @ID_RoutePlan, @RouteNumber, @ID_Centro, @Pais;
    END

    CLOSE curRoute;
    DEALLOCATE curRoute;

    -- Estado → Finalizado: marcar FechaFin
    UPDATE orp
    SET FechaFin = GETDATE()
    FROM dbo.OrderRoutePlan orp
    INNER JOIN inserted i ON orp.ID_RoutePlan = i.ID_RoutePlan
    INNER JOIN deleted d  ON orp.ID_RoutePlan = d.ID_RoutePlan
    WHERE i.Estado = 'Finalizado'
      AND (d.Estado IS NULL OR d.Estado <> 'Finalizado')
      AND orp.FechaFin IS NULL;
END;
GO
