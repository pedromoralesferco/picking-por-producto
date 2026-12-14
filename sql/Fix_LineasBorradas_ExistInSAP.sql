-- ============================================================
-- Fix: líneas borradas de la OV en SAP aparecían en el tablero de picking
-- (aplicado en producción 2026-12-11, Picking_Management)
-- ------------------------------------------------------------
-- Lisa conserva en CustomerOrderLine las líneas que se borran de la OV en
-- SAP, con ExistInSAP = 0 y QtyOrdered = 0 (a veces con ToPick > 0). Los SP
-- de carga las copiaban como tareas, y el picker las veía pendientes.
-- Casos: OV 200927693 (24-nov), OV 200939712, OV 200943629 (cuadro 40277).
--
-- 1-3) Carga: filtro ISNULL(t3.ExistInSAP, 1) = 1 en las líneas de OV de
--      SP_AddOrderRouteTasks, SP_ReimportOrderRouteLines y SP_AddDocToCuadroApp.
-- 4)   Refresco (cada 30 s): SP_UpdateOrderPickingLisa_PorPais deja en
--      Cantidad 0 / Pendiente 0 / Finalizado las tareas cuya línea pasa a
--      ExistInSAP = 0 después de cargar el cuadro.
--
-- Definiciones tomadas de la versión EN VIVO (OBJECT_DEFINITION), que
-- difiere de los scripts previos del repo. ALTER, nunca DROP (conserva permisos).
-- ============================================================

-- ============================================================
-- BLINDAJE de SP_AddOrderRouteTasks (arreglo de RAÍZ del duplicado)
-- ------------------------------------------------------------
-- Problema: el SP inserta pedidos (OPM) y tareas SIN verificar si ya
-- existen. Si una ruta se inicia dos veces, o se le forzó la ingesta
-- antes de iniciarla, el trigger vuelve a insertar TODO -> duplica.
--
-- Fix: hacer ambos INSERT idempotentes con NOT EXISTS por clave natural.
--   * OPM: no reinsertar un pedido (OV/TR) que ya existe en la ruta.
--   * Tarea: no reinsertar una línea (OV+Line+Producto) que ya existe.
-- Así un re-inicio o una re-importación SOLO agrega líneas nuevas y
-- nunca duplica, conservando el avance de las tareas ya existentes.
--
-- El cuerpo de lectura (GT/SV/HN) queda idéntico; solo cambian los
-- dos INSERT finales (marcados con  <<< BLINDAJE).
-- ============================================================
ALTER PROCEDURE [dbo].[SP_AddOrderRouteTasks]
    @ID_RoutePlan INT,
    @RouteNumber  INT,
    @ID_Centro    INT,
    @Pais         NVARCHAR(10)
AS
BEGIN
    SET NOCOUNT ON;

    IF OBJECT_ID('tempdb..#tmpOrderRouteData') IS NOT NULL
        DROP TABLE #tmpOrderRouteData;

    CREATE TABLE #tmpOrderRouteData (
        RouteNumber INT,
        RouteName NVARCHAR(100) COLLATE DATABASE_DEFAULT,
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
        UnitWeight NUMERIC(18,6)
    );

    IF @Pais = 'GT'
    BEGIN
        INSERT INTO #tmpOrderRouteData
        SELECT
            t0.DocNum, t0.U_NombreR, t1.U_No_Ov, t1.U_Tipo_Documento,
            t2.IdCustomerOrder, t2.IdAccountableOrder,
            t3.IdLine, t3.IdProduct, t4.InternIdProduct, t4.ProductName,
            t3.QtyOrdered, t3.ToPick, t4.UnitMass
        FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_Ov
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'OV' AND ISNULL(t3.ExistInSAP, 1) = 1 AND t4.InternIdProduct <> '013956';

        INSERT INTO #tmpOrderRouteData
        SELECT
            t0.DocNum, t0.U_NombreR, t1.U_No_Ov, t1.U_Tipo_Documento,
            t2.IdTransferRequest, t2.DocNum,
            t3.IdLine, t3.IdProduct, t4.InternIdProduct, t4.ProductName,
            t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass
        FROM [server-sql].sboferco.dbo.[@cuadro_ruta_e] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sboferco.dbo.[@cuadro_ruta_d] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sboferco.dbo.TransferRequest t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
        LEFT JOIN [server-sql].lisa_sboferco.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento IN ('TR', 'RESURTIDO');
    END
    ELSE IF @Pais = 'SV'
    BEGIN
        INSERT INTO #tmpOrderRouteData
        SELECT
            t0.DocNum,
            ISNULL(t0.U_NombreR, 'Ruta ' + CAST(t0.DocNum AS NVARCHAR(20))),
            t1.U_No_Ov, t1.U_Tipo_Documento,
            t2.IdCustomerOrder, t2.IdAccountableOrder,
            t3.IdLine, t3.IdProduct, t4.InternIdProduct, t4.ProductName,
            t3.QtyOrdered, t3.ToPick, t4.UnitMass
        FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbointergres.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_Ov
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'OV' AND ISNULL(t3.ExistInSAP, 1) = 1;

        INSERT INTO #tmpOrderRouteData
        SELECT
            t0.DocNum,
            ISNULL(t0.U_NombreR, 'Ruta ' + CAST(t0.DocNum AS NVARCHAR(20))),
            t1.U_No_Ov, t1.U_Tipo_Documento,
            t2.IdTransferRequest, t2.DocNum,
            t3.IdLine, t3.IdProduct, t4.InternIdProduct, t4.ProductName,
            t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass
        FROM [server-sql].sbointergres.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbointergres.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.TransferRequest t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sbointergres.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento IN ('TR', 'RESURTIDO');
    END
    ELSE IF @Pais = 'HN'
    BEGIN
        INSERT INTO #tmpOrderRouteData
        SELECT
            t0.DocNum,
            ISNULL(t0.U_NombreR, 'Ruta ' + CAST(t0.DocNum AS NVARCHAR(20))),
            t1.U_No_Ov, t1.U_Tipo_Documento,
            t2.IdCustomerOrder, t2.IdAccountableOrder,
            t3.IdLine, t3.IdProduct, t4.InternIdProduct, t4.ProductName,
            t3.QtyOrdered, t3.ToPick, t4.UnitMass
        FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbopym.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[CustomerOrder] t2 WITH (NOLOCK) ON t2.IdAccountableOrder = t1.U_No_Ov
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento = 'OV' AND ISNULL(t3.ExistInSAP, 1) = 1;

        INSERT INTO #tmpOrderRouteData
        SELECT
            t0.DocNum,
            ISNULL(t0.U_NombreR, 'Ruta ' + CAST(t0.DocNum AS NVARCHAR(20))),
            t1.U_No_Ov, t1.U_Tipo_Documento,
            t2.IdTransferRequest, t2.DocNum,
            t3.IdLine, t3.IdProduct, t4.InternIdProduct, t4.ProductName,
            t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass
        FROM [server-sql].sbopym.dbo.[@CUADRO_RUTA_E] t0 WITH (NOLOCK)
        LEFT JOIN [server-sql].sbopym.dbo.[@CUADRO_RUTA_D] t1 WITH (NOLOCK) ON t1.DocEntry = t0.DocEntry
        LEFT JOIN [server-sql].lisa_sbopym.dbo.TransferRequest t2 WITH (NOLOCK) ON t2.DocNum = t1.U_No_OV
        LEFT JOIN [server-sql].lisa_sbopym.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sbopym.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        WHERE t0.DocNum = @RouteNumber AND t1.U_Tipo_Documento IN ('TR', 'RESURTIDO');
    END

    -- <<< BLINDAJE 1: OPM idempotente — no reinsertar un pedido (OV/TR)
    -- que ya exista en esta ruta.
    INSERT INTO dbo.OrderPickingManagement (
        ID_RoutePlan, RouteNumber, OV_Number, DocType,
        IDCustomerOrder, IdAccountableOrder,
        TotalLineas, TotalUnidades, PesoTotal,
        ID_Centro, Pais
    )
    SELECT
        @ID_RoutePlan, tmp.RouteNumber, tmp.OV_Number, tmp.DocType,
        tmp.IdCustomerOrder, tmp.IdAccountableOrder,
        COUNT(*), SUM(tmp.Cantidad), SUM(tmp.Cantidad * tmp.UnitWeight),
        @ID_Centro, @Pais
    FROM #tmpOrderRouteData tmp
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.OrderPickingManagement o
        WHERE o.ID_RoutePlan = @ID_RoutePlan
          AND o.OV_Number = tmp.OV_Number COLLATE DATABASE_DEFAULT
    )
    GROUP BY tmp.RouteNumber, tmp.OV_Number, tmp.DocType, tmp.IdCustomerOrder, tmp.IdAccountableOrder;

    -- <<< BLINDAJE 2: Tarea idempotente — no reinsertar una línea
    -- (OV + Line_ID + Producto) que ya exista en esta ruta.
    INSERT INTO dbo.OrderPickingTask (
        ID_OrderPicking, RouteNumber, OV_Number, DocType,
        IDCustomerOrder, IdAccountableOrder, Line_ID,
        IdProduct, InternIdProduct, Descripcion,
        Cantidad, CantidadPendiente, UnitWeight,
        FechaLiberacion, ID_Centro, Pais
    )
    SELECT
        opm.ID_OrderPicking, tmp.RouteNumber, tmp.OV_Number, tmp.DocType,
        tmp.IdCustomerOrder, tmp.IdAccountableOrder, tmp.Line_ID,
        tmp.IdProduct, tmp.InternIdProduct, tmp.ProductName,
        tmp.Cantidad, tmp.CantidadPendiente, tmp.UnitWeight,
        GETDATE(), @ID_Centro, @Pais
    FROM #tmpOrderRouteData tmp
    INNER JOIN dbo.OrderPickingManagement opm
        ON  opm.RouteNumber = tmp.RouteNumber
        AND opm.OV_Number   = tmp.OV_Number
        AND opm.ID_RoutePlan = @ID_RoutePlan
    WHERE NOT EXISTS (
        SELECT 1 FROM dbo.OrderPickingTask t2
        WHERE t2.RouteNumber = tmp.RouteNumber
          AND t2.OV_Number   = tmp.OV_Number COLLATE DATABASE_DEFAULT
          AND t2.Line_ID     = tmp.Line_ID
          AND t2.IdProduct   = tmp.IdProduct COLLATE DATABASE_DEFAULT
          AND t2.Pais        = @Pais
    );

    DROP TABLE #tmpOrderRouteData;

    -- Nombre de cliente/destino desde SAP (best-effort; no rompe si el linked server falla).
    IF OBJECT_ID('dbo.SP_FillClienteNombre') IS NOT NULL
        EXEC dbo.SP_FillClienteNombre @ID_RoutePlan;
END;


GO

ALTER PROCEDURE [dbo].[SP_ReimportOrderRouteLines]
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

ALTER PROCEDURE [dbo].[SP_AddDocToCuadroApp]
    @ID_RoutePlan INT,
    @OV           NVARCHAR(50),
    @DocType      NVARCHAR(10),   -- 'OV' | 'TR' | 'RMA'
    @EmitResult   BIT = 1
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @RouteNumber INT, @ID_Centro INT, @Pais NVARCHAR(10);
    SELECT @RouteNumber = RouteNumber, @ID_Centro = ID_Centro, @Pais = Pais
    FROM dbo.OrderRoutePlan WHERE ID_RoutePlan = @ID_RoutePlan;

    IF @RouteNumber IS NULL
    BEGIN RAISERROR('Cuadro no encontrado.', 16, 1); RETURN; END
    IF @ID_Centro <> 3 OR @Pais <> 'GT'
    BEGIN RAISERROR('Agregar documento solo disponible en HUB Escuintla (GT).', 16, 1); RETURN; END

    SET @OV = LTRIM(RTRIM(@OV));
    SET @DocType = UPPER(LTRIM(RTRIM(@DocType)));

    -- Ya está en el cuadro: nada que hacer.
    IF EXISTS (SELECT 1 FROM dbo.OrderPickingManagement
               WHERE ID_RoutePlan = @ID_RoutePlan
                 AND OV_Number COLLATE DATABASE_DEFAULT = @OV COLLATE DATABASE_DEFAULT
                 AND DocType = @DocType)
    BEGIN
        IF @EmitResult = 1 SELECT 0 AS PedidosAgregados, 0 AS LineasAgregadas, 'Ya estaba en el cuadro' AS Nota;
        RETURN;
    END

    IF OBJECT_ID('tempdb..#src') IS NOT NULL DROP TABLE #src;
    CREATE TABLE #src (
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

    IF @DocType = 'OV'
        INSERT INTO #src
        SELECT @OV, 'OV', t2.IdCustomerOrder, t2.IdAccountableOrder, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyOrdered, t3.ToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].lisa_sboferco.dbo.[CustomerOrder] t2 WITH (NOLOCK)
        INNER JOIN [server-sql].lisa_sboferco.dbo.[CustomerOrderLine] t3 WITH (NOLOCK) ON t3.IdCustomerOrder = t2.IdCustomerOrder
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sboferco.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE t2.IdAccountableOrder COLLATE DATABASE_DEFAULT = @OV COLLATE DATABASE_DEFAULT
          AND ISNULL(t3.ExistInSAP, 1) = 1;  -- excluye líneas borradas de la OV en SAP (Lisa las deja con ExistInSAP=0)
    ELSE IF @DocType = 'TR'
        INSERT INTO #src
        SELECT @OV, 'TR', t2.IdTransferRequest, t2.DocNum, t3.IdLine, t3.IdProduct,
               t4.InternIdProduct, t4.ProductName, t3.QtyToTransfer, t3.QtyToPick, t4.UnitMass, ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].lisa_sboferco.dbo.TransferRequest t2 WITH (NOLOCK)
        INNER JOIN [server-sql].lisa_sboferco.dbo.TransferRequestLines t3 WITH (NOLOCK) ON t3.IdTransferRequest = t2.IdTransferRequest
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.IdProduct = t3.IdProduct
        LEFT JOIN [server-sql].sboferco.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = t4.InternIdProduct COLLATE DATABASE_DEFAULT
        WHERE CAST(t2.DocNum AS NVARCHAR(50)) COLLATE DATABASE_DEFAULT = @OV COLLATE DATABASE_DEFAULT;
    ELSE IF @DocType = 'RMA'
        INSERT INTO #src
        SELECT @OV, 'RMA', CAST(rma.CallID AS NVARCHAR(50)), CAST(rma.CallID AS NVARCHAR(50)), rma.LineNum, t4.IdProduct,
               rma.ItemCode, ISNULL(t4.ProductName, rma.ItemCode), rma.RMAQty, rma.RMAQty, ISNULL(t4.UnitMass, 0), ISNULL(oi.InvntItem, 'Y')
        FROM [server-sql].sboferco.dbo.NWR_RMASTATUS rma WITH (NOLOCK)
        LEFT JOIN [server-sql].lisa_sboferco.dbo.[Product] t4 WITH (NOLOCK) ON t4.InternIdProduct COLLATE DATABASE_DEFAULT = rma.ItemCode COLLATE DATABASE_DEFAULT
        LEFT JOIN [server-sql].sboferco.dbo.OITM oi WITH (NOLOCK) ON oi.ItemCode COLLATE DATABASE_DEFAULT = rma.ItemCode COLLATE DATABASE_DEFAULT
        WHERE rma.CallID = TRY_CAST(@OV AS INT) AND rma.[Status] = 'O';
    ELSE
    BEGIN RAISERROR('DocType inválido (OV|TR|RMA).', 16, 1); RETURN; END

    -- Candado: el doc no existe / no tiene líneas en Lisa.
    IF NOT EXISTS (SELECT 1 FROM #src)
    BEGIN
        DROP TABLE #src;
        RAISERROR('El documento no tiene líneas en Lisa (no existe o no está disponible).', 16, 1);
        RETURN;
    END

    -- Siempre la OV completa (no se despachan OVs parciales): Cantidad = lo pedido.
    -- Lo que ya se pickeó en Lisa (ToPick = 0) entra 'Finalizado' con pendiente 0,
    -- así un doc ya pickeado (p. ej. que viaja en otro camión) se puede agregar
    -- sin crear picking fantasma; lo que aún tiene ToPick queda 'Pendiente'.
    UPDATE #src SET CantidadPendiente = 0 WHERE ISNULL(CantidadPendiente, 0) < 0;

    DECLARE @addPed INT = 0, @addTask INT = 0;

    BEGIN TRY
        BEGIN TRAN;

        -- OPM (pedido) nuevo — PendienteSync=1 (agregado en el app, aún no en SAP)
        INSERT INTO dbo.OrderPickingManagement
            (ID_RoutePlan, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
             TotalLineas, TotalUnidades, PesoTotal, ID_Centro, Pais, PendienteSync)
        SELECT @ID_RoutePlan, @RouteNumber, s.OV_Number, s.DocType,
               MAX(s.IdCustomerOrder), MAX(s.IdAccountableOrder), 0, 0, 0, @ID_Centro, @Pais, 1
        FROM #src s
        GROUP BY s.OV_Number, s.DocType;
        SET @addPed = @@ROWCOUNT;

        -- Tareas (líneas). No-inventariables nacen 'Finalizado'. Candado de
        -- integridad: IdCustomerOrder NOT NULL (línea sin match en Lisa revierte).
        INSERT INTO dbo.OrderPickingTask
            (ID_OrderPicking, RouteNumber, OV_Number, DocType, IDCustomerOrder, IdAccountableOrder,
             Line_ID, IdProduct, InternIdProduct, Descripcion, Cantidad, CantidadPendiente,
             UnitWeight, Estado, FechaLiberacion, ID_Centro, Pais)
        SELECT opm.ID_OrderPicking, @RouteNumber, s.OV_Number, s.DocType, s.IdCustomerOrder, s.IdAccountableOrder,
               s.Line_ID, s.IdProduct, s.InternIdProduct, s.ProductName, s.Cantidad,
               CASE WHEN s.InvntItem = 'N' THEN 0 ELSE ISNULL(s.CantidadPendiente, 0) END,
               s.UnitWeight,
               CASE WHEN s.InvntItem = 'N' OR ISNULL(s.CantidadPendiente, 0) <= 0 THEN 'Finalizado' ELSE 'Pendiente' END,
               GETDATE(), @ID_Centro, @Pais
        FROM #src s
        INNER JOIN dbo.OrderPickingManagement opm
            ON opm.ID_RoutePlan = @ID_RoutePlan AND opm.OV_Number = s.OV_Number AND opm.DocType = s.DocType;
        SET @addTask = @@ROWCOUNT;

        -- Totales del pedido
        UPDATE opm
        SET opm.TotalLineas = x.n, opm.TotalUnidades = x.u, opm.PesoTotal = x.p
        FROM dbo.OrderPickingManagement opm
        INNER JOIN (
            SELECT t.ID_OrderPicking, COUNT(*) AS n,
                   SUM(ISNULL(t.Cantidad,0)) AS u,
                   SUM(ISNULL(t.Cantidad,0)*ISNULL(t.UnitWeight,0)) AS p
            FROM dbo.OrderPickingTask t
            INNER JOIN dbo.OrderPickingManagement o ON o.ID_OrderPicking = t.ID_OrderPicking
            WHERE o.ID_RoutePlan = @ID_RoutePlan AND o.OV_Number = @OV AND o.DocType = @DocType
            GROUP BY t.ID_OrderPicking
        ) x ON x.ID_OrderPicking = opm.ID_OrderPicking;

        -- Doc ya pickeado completo en Lisa: el pedido nace Finalizado.
        UPDATE opm
        SET opm.Estado = 'Finalizado', opm.FechaFin = GETDATE()
        FROM dbo.OrderPickingManagement opm
        WHERE opm.ID_RoutePlan = @ID_RoutePlan AND opm.OV_Number = @OV AND opm.DocType = @DocType
          AND NOT EXISTS (SELECT 1 FROM dbo.OrderPickingTask t
                          WHERE t.ID_OrderPicking = opm.ID_OrderPicking AND t.Estado <> 'Finalizado');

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

    IF @EmitResult = 1 SELECT @addPed AS PedidosAgregados, @addTask AS LineasAgregadas, NULL AS Nota;
END;


GO

ALTER PROCEDURE [dbo].[SP_UpdateOrderPickingLisa_PorPais]
    @Pais   NVARCHAR(10),
    @LisaDb SYSNAME,
    @SapDb  SYSNAME
AS
BEGIN
    SET NOCOUNT ON;
    SET LOCK_TIMEOUT 5000;

    DECLARE @msg VARCHAR(200), @retry INT, @done BIT;

    IF OBJECT_ID('tempdb..#TareasTR')  IS NOT NULL DROP TABLE #TareasTR;
    IF OBJECT_ID('tempdb..#LineasTR')  IS NOT NULL DROP TABLE #LineasTR;
    IF OBJECT_ID('tempdb..#TareasOV')  IS NOT NULL DROP TABLE #TareasOV;
    IF OBJECT_ID('tempdb..#LineasOV')  IS NOT NULL DROP TABLE #LineasOV;
    IF OBJECT_ID('tempdb..#TareasRMA') IS NOT NULL DROP TABLE #TareasRMA;
    IF OBJECT_ID('tempdb..#LineasRMA') IS NOT NULL DROP TABLE #LineasRMA;

    -- ================================================
    -- BLOQUE TR
    -- ================================================
    SET @msg = '[' + @Pais + '] TR [1/3] Leyendo OrderPickingTask...';
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    SELECT ID_Task, RouteNumber, IDCustomerOrder, Line_ID, DocType, CantidadPendiente
    INTO #TareasTR
    FROM dbo.OrderPickingTask WITH (NOLOCK)
    WHERE Estado = 'En Proceso' AND DocType = 'TR' AND Pais = @Pais;

    SET @msg = '[' + @Pais + '] TR [1/3] Filas: ' + CONVERT(VARCHAR, @@ROWCOUNT);
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    CREATE CLUSTERED INDEX IX_TareasTR ON #TareasTR(IDCustomerOrder, Line_ID);
    CREATE TABLE #LineasTR (IdTransferRequest INT, IDLine INT, QtyToPick NUMERIC(18,6));

    IF EXISTS (SELECT 1 FROM #TareasTR)
    BEGIN
        DECLARE @IDListTR NVARCHAR(MAX);
        SELECT @IDListTR = STUFF((
            SELECT DISTINCT N',' + CONVERT(NVARCHAR(50), IDCustomerOrder)
            FROM #TareasTR FOR XML PATH(N'')), 1, 1, N'');

        DECLARE @sqlTR NVARCHAR(MAX);
        SET @sqlTR = N'
            SELECT IdTransferRequest, IDLine, QtyToPick
            FROM OPENQUERY([server-sql],
                ''SELECT IdTransferRequest, IDLine, QtyToPick
                  FROM ' + @LisaDb + N'.dbo.TransferRequestLines WITH (NOLOCK)
                  WHERE IdTransferRequest IN (' + @IDListTR + N')'');';

        INSERT INTO #LineasTR (IdTransferRequest, IDLine, QtyToPick)
        EXEC sp_executesql @sqlTR;

        SET @retry = 0; SET @done = 0;
        WHILE @retry <= 3 AND @done = 0
        BEGIN
            BEGIN TRY
                UPDATE t0 WITH (ROWLOCK)
                SET t0.CantidadPendiente = t1.QtyToPick, t0.UltimaActualizacion = GETDATE()
                FROM dbo.OrderPickingTask t0
                INNER JOIN #TareasTR tmp ON tmp.ID_Task = t0.ID_Task
                INNER JOIN #LineasTR t1
                    ON t1.IdTransferRequest = CONVERT(INT, tmp.IDCustomerOrder)
                    AND t1.IDLine = tmp.Line_ID
                WHERE ISNULL(t0.CantidadPendiente, -1) <> ISNULL(t1.QtyToPick, -1);
                SET @done = 1;
            END TRY
            BEGIN CATCH
                IF ERROR_NUMBER() = 1222 AND @retry < 3
                BEGIN SET @retry += 1; WAITFOR DELAY '00:00:03'; END
                ELSE BEGIN
                    SET @msg = '[' + @Pais + '] TR UPDATE fallido: ' + ERROR_MESSAGE();
                    RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
                END
            END CATCH
        END
    END

    -- ================================================
    -- BLOQUE OV
    -- ================================================
    SET @msg = '[' + @Pais + '] OV [1/3] Leyendo OrderPickingTask...';
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    SELECT ID_Task, RouteNumber, IDCustomerOrder, Line_ID, DocType, CantidadPendiente
    INTO #TareasOV
    FROM dbo.OrderPickingTask WITH (NOLOCK)
    WHERE Estado = 'En Proceso' AND DocType = 'OV' AND Pais = @Pais;

    SET @msg = '[' + @Pais + '] OV [1/3] Filas: ' + CONVERT(VARCHAR, @@ROWCOUNT);
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    CREATE CLUSTERED INDEX IX_TareasOV ON #TareasOV(IDCustomerOrder, Line_ID);
    CREATE TABLE #LineasOV (IdCustomerOrder INT, IDLine INT, ToPick NUMERIC(18,6), ExistInSAP INT);

    IF EXISTS (SELECT 1 FROM #TareasOV)
    BEGIN
        DECLARE @IDListOV NVARCHAR(MAX);
        SELECT @IDListOV = STUFF((
            SELECT DISTINCT N',' + CONVERT(NVARCHAR(50), IDCustomerOrder)
            FROM #TareasOV FOR XML PATH(N'')), 1, 1, N'');

        DECLARE @sqlOV NVARCHAR(MAX);
        SET @sqlOV = N'
            SELECT IdCustomerOrder, IDLine, ToPick, ExistInSAP
            FROM OPENQUERY([server-sql],
                ''SELECT IdCustomerOrder, IDLine, ToPick, CAST(ExistInSAP AS INT) AS ExistInSAP
                  FROM ' + @LisaDb + N'.dbo.CustomerOrderLine WITH (NOLOCK)
                  WHERE IdCustomerOrder IN (' + @IDListOV + N')'');';

        INSERT INTO #LineasOV (IdCustomerOrder, IDLine, ToPick, ExistInSAP)
        EXEC sp_executesql @sqlOV;

        SET @retry = 0; SET @done = 0;
        WHILE @retry <= 3 AND @done = 0
        BEGIN
            BEGIN TRY
                UPDATE t0 WITH (ROWLOCK)
                -- Línea borrada de la OV en SAP (Lisa la deja con ExistInSAP=0, a veces con
                -- ToPick > 0): la tarea queda en 0 y Finalizada para que no se pickee.
                SET t0.CantidadPendiente = CASE WHEN ISNULL(t1.ExistInSAP, 1) = 0 THEN 0 ELSE t1.ToPick END,
                    t0.Cantidad          = CASE WHEN ISNULL(t1.ExistInSAP, 1) = 0 THEN 0 ELSE t0.Cantidad END,
                    t0.Estado            = CASE WHEN ISNULL(t1.ExistInSAP, 1) = 0 THEN 'Finalizado' ELSE t0.Estado END,
                    t0.UltimaActualizacion = GETDATE()
                FROM dbo.OrderPickingTask t0
                INNER JOIN #TareasOV tmp ON tmp.ID_Task = t0.ID_Task
                INNER JOIN #LineasOV t1
                    ON t1.IdCustomerOrder = CONVERT(INT, tmp.IDCustomerOrder)
                    AND t1.IDLine = tmp.Line_ID
                WHERE ISNULL(t0.CantidadPendiente, -1) <> ISNULL(t1.ToPick, -1)
                   OR ISNULL(t1.ExistInSAP, 1) = 0;
                SET @done = 1;
            END TRY
            BEGIN CATCH
                IF ERROR_NUMBER() = 1222 AND @retry < 3
                BEGIN SET @retry += 1; WAITFOR DELAY '00:00:03'; END
                ELSE BEGIN
                    SET @msg = '[' + @Pais + '] OV UPDATE fallido: ' + ERROR_MESSAGE();
                    RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
                END
            END CATCH
        END
    END

    -- ================================================
    -- BLOQUE RMA (desde NWR_RMASTATUS en la base SAP)
    -- ================================================
    SET @msg = '[' + @Pais + '] RMA [1/3] Leyendo OrderPickingTask...';
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    SELECT ID_Task, RouteNumber, IDCustomerOrder, Line_ID, DocType, CantidadPendiente
    INTO #TareasRMA
    FROM dbo.OrderPickingTask WITH (NOLOCK)
    WHERE Estado = 'En Proceso' AND DocType = 'RMA' AND Pais = @Pais;

    SET @msg = '[' + @Pais + '] RMA [1/3] Filas: ' + CONVERT(VARCHAR, @@ROWCOUNT);
    RAISERROR(@msg, 0, 0) WITH NOWAIT;

    CREATE CLUSTERED INDEX IX_TareasRMA ON #TareasRMA(IDCustomerOrder, Line_ID);
    CREATE TABLE #LineasRMA (CallID INT, LineNum INT, OpenQty NUMERIC(18,6));

    IF EXISTS (SELECT 1 FROM #TareasRMA)
    BEGIN
        DECLARE @IDListRMA NVARCHAR(MAX);
        SELECT @IDListRMA = STUFF((
            SELECT DISTINCT N',' + CONVERT(NVARCHAR(50), IDCustomerOrder)
            FROM #TareasRMA FOR XML PATH(N'')), 1, 1, N'');

        DECLARE @sqlRMA NVARCHAR(MAX);
        SET @sqlRMA = N'
            SELECT CallID, LineNum, OpenQty
            FROM OPENQUERY([server-sql],
                ''SELECT CallID, LineNum, OpenQty
                  FROM ' + @SapDb + N'.dbo.NWR_RMASTATUS WITH (NOLOCK)
                  WHERE CallID IN (' + @IDListRMA + N')'');';

        INSERT INTO #LineasRMA (CallID, LineNum, OpenQty)
        EXEC sp_executesql @sqlRMA;

        SET @retry = 0; SET @done = 0;
        WHILE @retry <= 3 AND @done = 0
        BEGIN
            BEGIN TRY
                UPDATE t0 WITH (ROWLOCK)
                SET t0.CantidadPendiente = t1.OpenQty, t0.UltimaActualizacion = GETDATE()
                FROM dbo.OrderPickingTask t0
                INNER JOIN #TareasRMA tmp ON tmp.ID_Task = t0.ID_Task
                INNER JOIN #LineasRMA t1
                    ON t1.CallID = CONVERT(INT, tmp.IDCustomerOrder)
                    AND t1.LineNum = tmp.Line_ID
                WHERE ISNULL(t0.CantidadPendiente, -1) <> ISNULL(t1.OpenQty, -1);
                SET @done = 1;
            END TRY
            BEGIN CATCH
                IF ERROR_NUMBER() = 1222 AND @retry < 3
                BEGIN SET @retry += 1; WAITFOR DELAY '00:00:03'; END
                ELSE BEGIN
                    SET @msg = '[' + @Pais + '] RMA UPDATE fallido: ' + ERROR_MESSAGE();
                    RAISERROR(@msg, 0, 0) WITH NOWAIT; SET @done = 1;
                END
            END CATCH
        END
    END

    -- ================================================
    -- Acumular rutas procesadas (si el SP padre creó #RoutesProcessed)
    -- ================================================
    IF OBJECT_ID('tempdb..#RoutesProcessed') IS NOT NULL
    BEGIN
        INSERT INTO #RoutesProcessed (RouteNumber, Pais)
        SELECT DISTINCT RouteNumber, @Pais FROM #TareasTR
        UNION SELECT DISTINCT RouteNumber, @Pais FROM #TareasOV
        UNION SELECT DISTINCT RouteNumber, @Pais FROM #TareasRMA;
    END
END;


GO
