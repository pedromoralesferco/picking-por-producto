-- ============================================================
-- MX_03_Reversa.sql — deshace MX_03_ClienteRetira.sql.
-- Restaura el refresco y el trigger a su versión de MX_02 y borra los objetos de
-- cliente retira de México (deja la columna FechaEntregaSAP, que no estorba).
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
    --   GT/Escuintla y MX: RE-IMPORTAR (agrega/quita/preserva; candado vía ROLLBACK+RAISERROR).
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

DROP VIEW IF EXISTS dbo.vw_TiemposClienteRetira;
DROP PROCEDURE IF EXISTS dbo.SP_RetiraMX_QuitarOV;
DROP PROCEDURE IF EXISTS dbo.SP_RetiraMX_LiberarOV;
DROP PROCEDURE IF EXISTS dbo.SP_RetiraMX_Ciclo;
DROP PROCEDURE IF EXISTS dbo.SP_RetiraMX_InsertarPedidos;
DROP PROCEDURE IF EXISTS dbo.SP_RetiraMX_LeerOV;
DROP PROCEDURE IF EXISTS dbo.SP_RetiraMX_RutaDelDia;
DROP TABLE IF EXISTS dbo.CentroClienteRetira;
GO
