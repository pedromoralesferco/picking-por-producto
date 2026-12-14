-- ============================================================
-- MX_02_Reversa.sql — deshace MX_02_Rutas_Cuadros.sql.
-- Restaura los 5 objetos compartidos a su versión de producción del 2026-12-14
-- y borra los objetos nuevos de México. Correr solo si hay que revertir.
-- ============================================================
SET NOCOUNT ON;
SET ANSI_NULLS ON;
SET QUOTED_IDENTIFIER ON;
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
    --   GT/Escuintla: RE-IMPORTAR (agrega/quita/preserva; candado vía ROLLBACK+RAISERROR).
    --   SV/HN: comportamiento anterior (crear con SP_AddOrderRouteTasks).
    DECLARE @ID_RoutePlan INT, @RouteNumber INT, @ID_Centro INT, @Pais NVARCHAR(10);

    DECLARE curRoute CURSOR LOCAL FAST_FORWARD FOR
        SELECT i.ID_RoutePlan, i.RouteNumber, i.ID_Centro, i.Pais
        FROM inserted i
        INNER JOIN deleted d ON i.ID_RoutePlan = d.ID_RoutePlan
        WHERE i.Estado = 'Iniciado'
          AND (d.Estado IS NULL OR d.Estado <> 'Iniciado');

    OPEN curRoute;
    FETCH NEXT FROM curRoute INTO @ID_RoutePlan, @RouteNumber, @ID_Centro, @Pais;

    WHILE @@FETCH_STATUS = 0
    BEGIN
        IF @Pais = 'GT'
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

-- ============================================================
-- SP_UpdateOrderPickingTasksLisa — agrega GT (Escuintla/138) al loop.
-- Supersede el SP principal de sql/HN_04 (el sub-SP
-- SP_UpdateOrderPickingLisa_PorPais NO cambia).
-- GT refresca tareas order con Pais='GT' desde lisa_sboferco/sboferco
-- (solo aplica a 138; Zona 5 es producto y vive en otras tablas).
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
            WHERE pp.CantidadPendiente = 0 AND ISNULL(opm.Estado, '') <> 'Finalizado';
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
            WHERE orp.Estado <> 'Finalizado';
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

    IF OBJECT_ID('tempdb..#RoutesProcessed') IS NOT NULL DROP TABLE #RoutesProcessed;
    IF OBJECT_ID('tempdb..#SapCuadroDet') IS NOT NULL DROP TABLE #SapCuadroDet;
    IF OBJECT_ID('tempdb..#CuadrosLeidos') IS NOT NULL DROP TABLE #CuadrosLeidos;
    RAISERROR('SP completado.', 0, 0) WITH NOWAIT;
END;
GO

-- ============================================================
-- SP_DetectaNuevasOrdenRutas  (versión con GT/138 en modo pedido)
-- Supersede a sql/HN_03. Bloques activos: SV (67), HN (01), GT-138.
-- Zona 5 (GT/01) NO va aquí: sigue en modo producto (RP_DetectaNuevasRutas).
-- PesoEstimado = OV + TR (los traslados también cuentan en el peso).
-- ============================================================
CREATE OR ALTER PROCEDURE [dbo].[SP_DetectaNuevasOrdenRutas]
AS
BEGIN
    SET NOCOUNT ON;

    -- ========================================
    -- El Salvador (sbointergres, Pais SV)
    -- ========================================
    INSERT INTO dbo.OrderRoutePlan (RouteNumber, RouteName, FechaPlanificacion, AlmacenOrigen, ID_Centro, Pais, PesoEstimado)
    SELECT src.DocNum, ISNULL(src.U_NombreR, 'Ruta ' + CAST(src.DocNum AS NVARCHAR(20))), GETDATE(), '67', cd.ID_Centro, 'SV', ISNULL(peso.PesoEstimado, 0)
    FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] AS src WITH (NOLOCK)
    CROSS JOIN dbo.CentroDistribucion cd
    LEFT JOIN (
        SELECT z.DocNum, SUM(z.peso) AS PesoEstimado FROM (
            -- OV
            SELECT t0.DocNum, SUM(ISNULL(t3.QtyOrdered,0) * ISNULL(t4.UnitMass, 0)) AS peso
            FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
            LEFT JOIN [server-sql].sbointergres.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
            LEFT JOIN [server-sql].lisa_sbointergres.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_OV
            LEFT JOIN [server-sql].lisa_sbointergres.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
            LEFT JOIN [server-sql].lisa_sbointergres.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
            WHERE t1.U_Tipo_Documento = 'OV' GROUP BY t0.DocNum
            UNION ALL
            -- TR (traslados) — también cuentan en el peso
            SELECT t0.DocNum, SUM(ISNULL(t3.QtyToTransfer,0) * ISNULL(t4.UnitMass, 0)) AS peso
            FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
            LEFT JOIN [server-sql].sbointergres.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
            LEFT JOIN [server-sql].lisa_sbointergres.dbo.[TransferRequest] t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
            LEFT JOIN [server-sql].lisa_sbointergres.dbo.[TransferRequestLines] t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
            LEFT JOIN [server-sql].lisa_sbointergres.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
            WHERE t1.U_Tipo_Documento IN ('TR','RESURTIDO') GROUP BY t0.DocNum
        ) z GROUP BY z.DocNum
    ) peso ON peso.DocNum = src.DocNum
    WHERE cd.Pais = 'SV' AND cd.Codigo = '67'
      AND src.u_estado = '02' AND src.CreateDate > GETDATE() - 5
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderRoutePlan orp WHERE orp.RouteNumber = src.DocNum AND orp.Pais = 'SV');

    -- ========================================
    -- Honduras (sbopym, CEDI 01, Pais HN) — estados 01/02
    -- ========================================
    INSERT INTO dbo.OrderRoutePlan (RouteNumber, RouteName, FechaPlanificacion, AlmacenOrigen, ID_Centro, Pais, PesoEstimado)
    SELECT src.DocNum, ISNULL(src.U_NombreR, 'Ruta ' + CAST(src.DocNum AS NVARCHAR(20))), GETDATE(), '01', cd.ID_Centro, 'HN', ISNULL(peso.PesoEstimado, 0)
    FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] AS src WITH (NOLOCK)
    CROSS JOIN dbo.CentroDistribucion cd
    LEFT JOIN (
        SELECT z.DocNum, SUM(z.peso) AS PesoEstimado FROM (
            -- OV
            SELECT t0.DocNum, SUM(ISNULL(t3.QtyOrdered,0) * ISNULL(t4.UnitMass, 0)) AS peso
            FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
            LEFT JOIN [server-sql].sbopym.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
            LEFT JOIN [server-sql].lisa_sbopym.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_OV
            LEFT JOIN [server-sql].lisa_sbopym.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
            LEFT JOIN [server-sql].lisa_sbopym.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
            WHERE t1.U_Tipo_Documento = 'OV' GROUP BY t0.DocNum
            UNION ALL
            -- TR (traslados) — también cuentan en el peso
            SELECT t0.DocNum, SUM(ISNULL(t3.QtyToTransfer,0) * ISNULL(t4.UnitMass, 0)) AS peso
            FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
            LEFT JOIN [server-sql].sbopym.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
            LEFT JOIN [server-sql].lisa_sbopym.dbo.[TransferRequest] t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
            LEFT JOIN [server-sql].lisa_sbopym.dbo.[TransferRequestLines] t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
            LEFT JOIN [server-sql].lisa_sbopym.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
            WHERE t1.U_Tipo_Documento IN ('TR','RESURTIDO') GROUP BY t0.DocNum
        ) z GROUP BY z.DocNum
    ) peso ON peso.DocNum = src.DocNum
    WHERE cd.Pais = 'HN' AND cd.Codigo = '01'
      AND src.u_estado IN ('01', '02') AND src.CreateDate > GETDATE() - 5
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderRoutePlan orp WHERE orp.RouteNumber = src.DocNum AND orp.Pais = 'HN');

    -- ========================================
    -- Guatemala / Escuintla (sboferco, bodega 138, Pais GT) — modo pedido
    -- (Zona 5 / 01 NO entra aquí; sigue en modo producto)
    -- ========================================
    -- Cuadro de reacomodo (último minuto): si NACE despachado entra CERRADO
    -- (Finalizado + Despachado), no a la cola de picking — su mercadería ya se pickeó
    -- en el cuadro original. "Nace despachado" = u_estado '03' (ya salió; en 138 todos
    -- los '03' traen placa) O ya trae placa. OJO: por eso la ingestión abajo incluye
    -- u_estado IN ('02','03') — los '03' que saltan la ventana de '02' (reacomodos
    -- rápidos) entraban antes NUNCA; ahora entran cerrados.
    -- Fecha de cierre = src.CreateDate (día real del cuadro), NO GETDATE: así un
    -- backfill de cuadros de días previos cae en su día y no infla el despacho de hoy.
    -- El trigger TR_OrderRoutePlan_EstadosFechas es AFTER UPDATE, así que un INSERT
    -- directo en 'Finalizado' NO dispara SP_AddOrderRouteTasks (sin tareas fantasma).
    -- Solo GT/Escuintla. Un cuadro que gana placa DESPUÉS (ya ingestado en '02') sigue
    -- el flujo normal (picking -> SP_AutoDespachoEscuintla).
    INSERT INTO dbo.OrderRoutePlan (RouteNumber, RouteName, FechaPlanificacion, AlmacenOrigen, ID_Centro, Pais, PesoEstimado,
                                    Estado, EstadoDespacho, FechaInicio, FechaFin, FechaDespachoFin)
    SELECT src.DocNum, ISNULL(src.U_NombreR, 'Ruta ' + CAST(src.DocNum AS NVARCHAR(20))), GETDATE(), '138', cd.ID_Centro, 'GT', ISNULL(peso.PesoEstimado, 0),
           CASE WHEN src.u_estado = '03' OR LTRIM(RTRIM(ISNULL(src.U_Placa, ''))) <> '' THEN 'Finalizado' ELSE 'Pendiente' END,
           CASE WHEN src.u_estado = '03' OR LTRIM(RTRIM(ISNULL(src.U_Placa, ''))) <> '' THEN 'Finalizado' ELSE 'Pendiente' END,
           CASE WHEN src.u_estado = '03' OR LTRIM(RTRIM(ISNULL(src.U_Placa, ''))) <> '' THEN src.CreateDate ELSE NULL END,
           CASE WHEN src.u_estado = '03' OR LTRIM(RTRIM(ISNULL(src.U_Placa, ''))) <> '' THEN src.CreateDate ELSE NULL END,
           CASE WHEN src.u_estado = '03' OR LTRIM(RTRIM(ISNULL(src.U_Placa, ''))) <> '' THEN src.CreateDate ELSE NULL END
    FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] AS src WITH (NOLOCK)
    CROSS JOIN dbo.CentroDistribucion cd
    LEFT JOIN (
        SELECT z.DocNum, SUM(z.peso) AS PesoEstimado FROM (
            -- OV
            SELECT t0.DocNum, SUM(ISNULL(t3.QtyOrdered,0) * ISNULL(t4.UnitMass, 0)) AS peso
            FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
            LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
            LEFT JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_OV
            LEFT JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
            LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
            WHERE t1.U_Tipo_Documento = 'OV' AND t4.InternIdProduct <> '013956' GROUP BY t0.DocNum
            UNION ALL
            -- TR (traslados) — también cuentan en el peso
            SELECT t0.DocNum, SUM(ISNULL(t3.QtyToTransfer,0) * ISNULL(t4.UnitMass, 0)) AS peso
            FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
            LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
            LEFT JOIN [server-sql].lisa_sboferco.dbo.[TransferRequest] t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
            LEFT JOIN [server-sql].lisa_sboferco.dbo.[TransferRequestLines] t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
            LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
            WHERE t1.U_Tipo_Documento IN ('TR','RESURTIDO') AND t4.InternIdProduct <> '013956' GROUP BY t0.DocNum
        ) z GROUP BY z.DocNum
    ) peso ON peso.DocNum = src.DocNum
    WHERE cd.Pais = 'GT' AND cd.Codigo = '138'
      AND src.u_estado IN ('02', '03') AND src.CreateDate > GETDATE() - 5
      AND src.U_Almacen_Origen = '138'
      AND NOT EXISTS (SELECT 1 FROM dbo.OrderRoutePlan orp WHERE orp.RouteNumber = src.DocNum AND orp.Pais = 'GT');

    -- Materializar líneas/documentos de los cuadros GT/Escuintla recién ingestados
    -- (y de cualquier Pendiente que aún no las tenga), vía reimport. Así se ven los
    -- documentos, líneas y peso ANTES de iniciar, para priorizar.
    EXEC dbo.SP_MaterializeOrderLinesEscuintla;
END;
GO

CREATE OR ALTER PROCEDURE [dbo].[SP_FillClienteNombre]
    @ID_RoutePlan INT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @Pais NVARCHAR(10);
    SELECT @Pais = Pais FROM dbo.OrderRoutePlan WHERE ID_RoutePlan = @ID_RoutePlan;
    IF @Pais IS NULL RETURN;
    DECLARE @db SYSNAME = CASE @Pais WHEN 'GT' THEN 'sboferco' WHEN 'SV' THEN 'sbointergres' WHEN 'HN' THEN 'sbopym' END;
    IF @db IS NULL RETURN;

    BEGIN TRY
        CREATE TABLE #ov (DocNum INT, Cliente NVARCHAR(150) COLLATE DATABASE_DEFAULT, Celular NVARCHAR(30) COLLATE DATABASE_DEFAULT);
        CREATE TABLE #tr (DocNum INT, Destino NVARCHAR(150) COLLATE DATABASE_DEFAULT, Cliente NVARCHAR(150) COLLATE DATABASE_DEFAULT);
        DECLARE @lista NVARCHAR(MAX), @sql NVARCHAR(MAX);

        -- OV a las que les falta nombre o teléfono
        SELECT @lista = STUFF((
            SELECT DISTINCT ',' + CAST(TRY_CAST(OV_Number AS INT) AS VARCHAR(12))
            FROM dbo.OrderPickingManagement
            WHERE ID_RoutePlan = @ID_RoutePlan AND DocType = 'OV' AND TRY_CAST(OV_Number AS INT) IS NOT NULL
              AND (ClienteNombre IS NULL OR Telefono IS NULL)
            FOR XML PATH('')), 1, 1, '');
        IF @lista IS NOT NULL
        BEGIN
            IF LEN(@lista) > 7000 RAISERROR('Demasiados documentos para una sola consulta', 16, 1);
            SET @sql = N'INSERT INTO #ov (DocNum, Cliente, Celular) SELECT * FROM OPENQUERY([server-sql], '''
                     + N'SELECT o.DocNum, LEFT(c.CardName, 150) AS Cliente, LTRIM(RTRIM(o.U_Celular)) AS Celular '
                     + N'FROM ' + @db + N'.dbo.ORDR o WITH (NOLOCK) '
                     + N'LEFT JOIN ' + @db + N'.dbo.OCRD c WITH (NOLOCK) ON c.CardCode = o.CardCode '
                     + N'WHERE o.DocNum IN (' + @lista + N')'')';
            EXEC (@sql);
        END

        -- TR/RESURTIDO a los que les falta el destino o el cliente
        SELECT @lista = NULL;
        SELECT @lista = STUFF((
            SELECT DISTINCT ',' + CAST(TRY_CAST(OV_Number AS INT) AS VARCHAR(12))
            FROM dbo.OrderPickingManagement
            WHERE ID_RoutePlan = @ID_RoutePlan AND DocType IN ('TR', 'RESURTIDO') AND TRY_CAST(OV_Number AS INT) IS NOT NULL
              AND (ClienteNombre IS NULL OR ClienteTR IS NULL)
            FOR XML PATH('')), 1, 1, '');
        IF @lista IS NOT NULL
        BEGIN
            IF LEN(@lista) > 7000 RAISERROR('Demasiados documentos para una sola consulta', 16, 1);
            SET @sql = N'INSERT INTO #tr (DocNum, Destino, Cliente) SELECT * FROM OPENQUERY([server-sql], '''
                     + N'SELECT q.DocNum, LEFT(ISNULL(w.WhsName, q.ToWhsCode), 150) AS Destino, '
                     -- Cliente solo si el TR está ligado a una OV (U_PedidoAnticipo); los resurtidos
                     -- de tienda (CardName "CEDI Zona 5") quedan en cadena vacía = sin cliente.
                     + N'CASE WHEN q.U_PedidoAnticipo IS NULL THEN SPACE(0) ELSE LEFT(q.CardName, 150) END AS Cliente '
                     + N'FROM ' + @db + N'.dbo.OWTQ q WITH (NOLOCK) '
                     + N'LEFT JOIN ' + @db + N'.dbo.OWHS w WITH (NOLOCK) ON w.WhsCode = q.ToWhsCode '
                     + N'WHERE q.DocNum IN (' + @lista + N')'')';
            EXEC (@sql);
        END

        UPDATE opm SET opm.ClienteNombre = o.Cliente
        FROM dbo.OrderPickingManagement opm
        JOIN #ov o ON o.DocNum = TRY_CAST(opm.OV_Number AS INT)
        WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.DocType = 'OV' AND opm.ClienteNombre IS NULL;

        -- Teléfono: SIEMPRE el campo "Celular" de la OV; se ignoran valores de menos de 8 caracteres.
        UPDATE opm SET opm.Telefono = o.Celular
        FROM dbo.OrderPickingManagement opm
        JOIN #ov o ON o.DocNum = TRY_CAST(opm.OV_Number AS INT)
        WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.DocType = 'OV' AND opm.Telefono IS NULL
          AND LEN(ISNULL(o.Celular, '')) >= 8;

        UPDATE opm SET opm.ClienteNombre = t.Destino
        FROM dbo.OrderPickingManagement opm
        JOIN #tr t ON t.DocNum = TRY_CAST(opm.OV_Number AS INT)
        WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.DocType IN ('TR', 'RESURTIDO') AND opm.ClienteNombre IS NULL;

        -- Cliente final del TR (nombre del socio de la OV ligada). ClienteNombre sigue siendo
        -- el destino: planificación cuenta paradas por ese campo.
        UPDATE opm SET opm.ClienteTR = ISNULL(t.Cliente, '')
        FROM dbo.OrderPickingManagement opm
        JOIN #tr t ON t.DocNum = TRY_CAST(opm.OV_Number AS INT)
        WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.DocType IN ('TR', 'RESURTIDO') AND opm.ClienteTR IS NULL;
    END TRY
    BEGIN CATCH
        PRINT 'SP_FillClienteNombre: lectura OPENQUERY fallida, se usa la directa: ' + ERROR_MESSAGE();
        EXEC dbo.SP_FillClienteNombre_Directo @ID_RoutePlan;
    END CATCH
END;
GO

CREATE OR ALTER PROCEDURE [dbo].[SP_ReimportOrderRouteLines]
    @ID_RoutePlan INT,
    @EmitResult  BIT = 1   -- 0 = no devolver resultset (para trigger/ingesta)
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @RouteNumber INT, @ID_Centro INT, @Pais NVARCHAR(10), @Estado NVARCHAR(20);
    SELECT @RouteNumber = RouteNumber, @ID_Centro = ID_Centro, @Pais = Pais, @Estado = Estado
    FROM dbo.OrderRoutePlan WHERE ID_RoutePlan = @ID_RoutePlan;

    IF @RouteNumber IS NULL
    BEGIN RAISERROR('Ruta no encontrada.', 16, 1); RETURN; END

    IF @Pais NOT IN ('SV', 'HN', 'GT')
    BEGIN RAISERROR('Re-import solo disponible para rutas en modo pedido (SV/HN/GT).', 16, 1); RETURN; END

    IF OBJECT_ID('tempdb..#src') IS NOT NULL DROP TABLE #src;
    CREATE TABLE #src (
        RouteNumber INT,
        OV_Number NVARCHAR(50) COLLATE DATABASE_DEFAULT,
        DocType NVARCHAR(10) COLLATE DATABASE_DEFAULT,
        IdCustomerOrder NVARCHAR(50) COLLATE DATABASE_DEFAULT,
        IdAccountableOrder NVARCHAR(50) COLLATE DATABASE_DEFAULT,
        Line_ID INT,
        IdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT,
        InternIdProduct NVARCHAR(30) COLLATE DATABASE_DEFAULT,
        ProductName NVARCHAR(255) COLLATE DATABASE_DEFAULT,
        Cantidad NUMERIC(18,6),
        CantidadPendiente NUMERIC(18,6),
        UnitWeight NUMERIC(18,6),
        InvntItem NVARCHAR(1) COLLATE DATABASE_DEFAULT
    );

    -- ── Cargar el cuadro actual desde SAP/Lisa según país ──
    IF @Pais = 'SV'
    BEGIN
        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, t1.U_Tipo_Documento,
               t2.IdCustomerOrder, t2.IdAccountableOrder, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyOrdered, t3.ToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbointergres.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_Ov
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sbointergres.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'OV' AND ISNULL(t3.ExistInSAP, 1) = 1;

        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, t1.U_Tipo_Documento,
               t2.IdTransferRequest, t2.DocNum, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbointergres.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.TransferRequest t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sbointergres.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento IN ('TR', 'RESURTIDO');
    END
    ELSE IF @Pais = 'HN'
    BEGIN
        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, t1.U_Tipo_Documento,
               t2.IdCustomerOrder, t2.IdAccountableOrder, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyOrdered, t3.ToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbopym.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_Ov
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sbopym.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'OV' AND ISNULL(t3.ExistInSAP, 1) = 1;

        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, t1.U_Tipo_Documento,
               t2.IdTransferRequest, t2.DocNum, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbopym.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbopym.dbo.TransferRequest t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
        LEFT JOIN [server-sql].lisa_sbopym.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sbopym.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento IN ('TR', 'RESURTIDO');
    END
    ELSE IF @Pais = 'GT'
    BEGIN
        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, t1.U_Tipo_Documento,
               t2.IdCustomerOrder, t2.IdAccountableOrder, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyOrdered, t3.ToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_Ov
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sboferco.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'OV' AND ISNULL(t3.ExistInSAP, 1) = 1;

        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, t1.U_Tipo_Documento,
               t2.IdTransferRequest, t2.DocNum, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sboferco.dbo.TransferRequest t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
        LEFT JOIN [server-sql].lisa_sboferco.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sboferco.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento IN ('TR', 'RESURTIDO');

        -- RMA (devoluciones): se operan desde cualquier almacén. Cantidad = RMAQty,
        -- solo las líneas ABIERTAS (Status='O'). Nombre/peso desde Lisa por ItemCode.
        INSERT INTO #src
        SELECT t0.DocNum, t1.U_No_Ov, 'RMA',
               CAST(rma.CallID AS NVARCHAR(50)), CAST(rma.CallID AS NVARCHAR(50)), rma.LineNum, t4.IdProduct,
               rma.ItemCode, ISNULL(t4.ProductName, rma.ItemCode), rma.RMAQty, rma.RMAQty, ISNULL(t4.UnitMass, 0), ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        JOIN [server-sql].sboferco.dbo.NWR_RMASTATUS rma WITH (NOLOCK)
             ON rma.CallID = CAST(t1.U_No_OV AS INT) AND rma.[Status] = 'O'
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK)
             ON t4.InternIdProduct COLLATE DATABASE_DEFAULT = rma.ItemCode COLLATE DATABASE_DEFAULT
        LEFT JOIN [server-sql].sboferco.dbo.OITM oi WITH (NOLOCK)
             ON oi.ItemCode COLLATE DATABASE_DEFAULT = rma.ItemCode COLLATE DATABASE_DEFAULT
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'RMA';
    END

    -- ── Candado de seguridad: no borrar todo si el cuadro vino vacío ──
    IF NOT EXISTS (SELECT 1 FROM #src)
    BEGIN
        DROP TABLE #src;
        RAISERROR('No se obtuvieron líneas del cuadro de ruta; re-import cancelado.', 16, 1);
        RETURN;
    END

    DECLARE @addPed INT = 0, @addTask INT = 0, @delTask INT = 0, @delPed INT = 0;

    BEGIN TRY
        BEGIN TRAN;

        -- 1) Pedidos (OPM) nuevos
        INSERT INTO dbo.OrderPickingManagement
            (ID_RoutePlan, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
             TotalLineas, TotalUnidades, PesoTotal, ID_Centro, Pais)
        SELECT @ID_RoutePlan, @RouteNumber, s.OV_Number, s.DocType,
               MAX(s.IdCustomerOrder), MAX(s.IdAccountableOrder), 0, 0, 0, @ID_Centro, @Pais
        FROM #src s
        WHERE NOT EXISTS (
            SELECT 1 FROM dbo.OrderPickingManagement opm
            WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.OV_Number = s.OV_Number AND opm.DocType = s.DocType)
        GROUP BY s.OV_Number, s.DocType;
        SET @addPed = @@ROWCOUNT;

        -- 2) Líneas (tareas) nuevas. Los no-inventariables nacen completados.
        --    IDCustomerOrder es NOT NULL: una línea nueva sin match en Lisa revierte todo (candado de integridad).
        INSERT INTO dbo.OrderPickingTask
            (ID_OrderPicking, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
             Line_ID, IdProduct, InternIdProduct, Descripcion, Cantidad, CantidadPendiente,
             UnitWeight, Estado, FechaLiberacion, ID_Centro, Pais)
        SELECT opm.ID_OrderPicking, @RouteNumber, s.OV_Number, s.DocType, s.IdCustomerOrder, s.IdAccountableOrder,
               s.Line_ID, s.IdProduct, s.InternIdProduct, s.ProductName, s.Cantidad,
               CASE WHEN s.InvntItem = 'N' THEN 0 ELSE s.CantidadPendiente END,
               s.UnitWeight,
               CASE WHEN s.InvntItem = 'N' THEN 'Finalizado' ELSE 'Pendiente' END,
               GETDATE(), @ID_Centro, @Pais
        FROM #src s
        INNER JOIN dbo.OrderPickingManagement opm
            ON opm.ID_RoutePlan = @ID_RoutePlan AND opm.OV_Number = s.OV_Number AND opm.DocType = s.DocType
        WHERE NOT EXISTS (
            SELECT 1 FROM dbo.OrderPickingTask t
            WHERE t.ID_OrderPicking = opm.ID_OrderPicking AND t.Line_ID = s.Line_ID);
        SET @addTask = @@ROWCOUNT;

        -- 3) Borrar líneas que ya no están en el cuadro
        --    EDIT-AWARE: no tocar líneas de pedidos AGREGADOS en el app (PendienteSync=1):
        --    todavía no están en SAP, así que #src no los trae y se borrarían por error.
        DELETE t
        FROM dbo.OrderPickingTask t
        INNER JOIN dbo.OrderPickingManagement opm ON opm.ID_OrderPicking = t.ID_OrderPicking
        WHERE opm.ID_RoutePlan = @ID_RoutePlan
          AND opm.PendienteSync = 0
          AND NOT EXISTS (
              SELECT 1 FROM #src s
              WHERE s.OV_Number = t.OV_Number AND s.DocType = t.DocType AND s.Line_ID = t.Line_ID);
        SET @delTask = @@ROWCOUNT;

        -- 4) Borrar pedidos que quedaron sin líneas (salvo los agregados en el app)
        DELETE opm
        FROM dbo.OrderPickingManagement opm
        WHERE opm.ID_RoutePlan = @ID_RoutePlan
          AND opm.PendienteSync = 0
          AND NOT EXISTS (SELECT 1 FROM dbo.OrderPickingTask t WHERE t.ID_OrderPicking = opm.ID_OrderPicking);
        SET @delPed = @@ROWCOUNT;

        -- 5) Recalcular totales por pedido
        UPDATE opm
        SET opm.TotalLineas = x.n, opm.TotalUnidades = x.u, opm.PesoTotal = x.p
        FROM dbo.OrderPickingManagement opm
        INNER JOIN (
            SELECT t.ID_OrderPicking,
                   COUNT(*) AS n,
                   SUM(ISNULL(t.Cantidad, 0)) AS u,
                   SUM(ISNULL(t.Cantidad, 0) * ISNULL(t.UnitWeight, 0)) AS p
            FROM dbo.OrderPickingTask t
            INNER JOIN dbo.OrderPickingManagement o ON o.ID_OrderPicking = t.ID_OrderPicking
            WHERE o.ID_RoutePlan = @ID_RoutePlan
            GROUP BY t.ID_OrderPicking
        ) x ON x.ID_OrderPicking = opm.ID_OrderPicking;

        -- 6) Reabrir pedidos 'Finalizado' que vuelvan a tener pendientes
        UPDATE opm
        SET opm.Estado = 'Pendiente', opm.FechaFin = NULL
        FROM dbo.OrderPickingManagement opm
        WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.Estado = 'Finalizado'
          AND EXISTS (SELECT 1 FROM dbo.OrderPickingTask t
                      WHERE t.ID_OrderPicking = opm.ID_OrderPicking AND ISNULL(t.CantidadPendiente, 0) > 0);

        COMMIT;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        DECLARE @em NVARCHAR(2000) = ERROR_MESSAGE();
        DROP TABLE #src;
        RAISERROR(@em, 16, 1);
        RETURN;
    END CATCH

    DROP TABLE #src;

    -- Nombre de cliente/destino desde SAP (best-effort; no rompe si el linked server falla).
    IF OBJECT_ID('dbo.SP_FillClienteNombre') IS NOT NULL
        EXEC dbo.SP_FillClienteNombre @ID_RoutePlan;

    IF @EmitResult = 1
        SELECT @addPed AS PedidosAgregados, @addTask AS LineasAgregadas,
               @delTask AS LineasEliminadas, @delPed AS PedidosEliminados;
END;
GO

DROP PROCEDURE IF EXISTS dbo.SP_CierreCuadrosMX;
DROP PROCEDURE IF EXISTS dbo.SP_DetectaNuevasOrdenRutasMX;
DROP PROCEDURE IF EXISTS dbo.SP_MaterializeOrderLinesMX;
DROP TABLE IF EXISTS dbo.CentroIngestaCuadros;
GO
