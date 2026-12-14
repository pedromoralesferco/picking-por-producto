-- ============================================================
-- Triggers de OrderPicking tal como están en producción (copiados 2026-12-14).
-- No estaban en el repositorio. Solo referencia: NO hace falta ejecutarlo.
-- ============================================================

CREATE OR ALTER TRIGGER dbo.TR_OrderPickingMgmt_Asignacion
ON dbo.OrderPickingManagement
AFTER UPDATE
AS
BEGIN
  SET NOCOUNT ON;

  IF UPDATE(ID_Operario)
  BEGIN
    UPDATE opm
    SET Estado = 'Asignado',
        FechaAsignacion = GETDATE()
    FROM dbo.OrderPickingManagement opm
    INNER JOIN inserted i ON opm.ID_OrderPicking = i.ID_OrderPicking
    WHERE i.ID_Operario IS NOT NULL;

    UPDATE opt
    SET opt.Estado = 'En Proceso',
        opt.ID_Operario = i.ID_Operario,
        opt.UltimaActualizacion = GETDATE()
    FROM dbo.OrderPickingTask opt
    INNER JOIN inserted i ON opt.ID_OrderPicking = i.ID_OrderPicking
    WHERE i.ID_Operario IS NOT NULL;
  END

  IF UPDATE(Estado)
  BEGIN
    UPDATE opm SET FechaFin = GETDATE()
    FROM dbo.OrderPickingManagement opm
    INNER JOIN inserted i ON opm.ID_OrderPicking = i.ID_OrderPicking
    WHERE i.Estado = 'Finalizado' AND opm.FechaFin IS NULL;
  END
END;
  

GO

CREATE OR ALTER TRIGGER dbo.TR_OrderPickingTask_Finalizado
ON dbo.OrderPickingTask
AFTER UPDATE
AS
BEGIN
    SET NOCOUNT ON;

    IF UPDATE(CantidadPendiente)
    BEGIN
        UPDATE opt
        SET Estado = 'Finalizado',
            UltimaActualizacion = GETDATE()
        FROM dbo.OrderPickingTask opt
        INNER JOIN inserted i ON opt.ID_Task = i.ID_Task
        WHERE i.CantidadPendiente = 0
          AND opt.Estado <> 'Finalizado';
    END
END;



GO
