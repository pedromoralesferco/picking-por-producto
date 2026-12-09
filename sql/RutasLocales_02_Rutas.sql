-- ============================================================
-- Rutas Locales — planificación rápida: rutas de cada tienda
--
-- Cada tienda junta pedidos de su backlog en RUTAS (lo que después será su cuadro
-- de ruta). Cada ruta tiene un CÓDIGO para darle seguimiento: prefijo de la tienda +
-- consecutivo de esa tienda (CHI-001, CHI-002, QUI-001…), y un nombre opcional.
-- Un pedido (OV) solo puede estar en una ruta viva a la vez.
--
--   CentroDistribucion.Prefijo  prefijo de 3 letras de cada tienda (CHI, QUI, MOR…)
--
--   RutaLocal         una ruta planeada de una tienda (centro tipo Tienda)
--   RutaLocalPedido   las OV de la ruta; sacar una OV no la borra (queda el historial)
--
-- Estado de la ruta:
--   'Borrador'  se está armando (se agregan / sacan pedidos)
--   'Finalizada' la tienda la dio por terminada: sale del tablero, ya no se edita y sus
--               pedidos no vuelven al backlog. Es la señal para integrarla a SAP (fase siguiente).
--   'Cuadro'    ya se generó su cuadro de ruta (CuadroDocNum) — para la fase siguiente
--   'Anulada'   se deshizo; sus pedidos vuelven al backlog
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa ni tablas existentes.
-- ============================================================
SET NOCOUNT ON;
SET QUOTED_IDENTIFIER ON;   -- requerido por el índice filtrado
SET ANSI_NULLS ON;
GO

-- 0) Prefijo de cada tienda para el código de sus rutas
IF COL_LENGTH('dbo.CentroDistribucion', 'Prefijo') IS NULL
    ALTER TABLE dbo.CentroDistribucion ADD Prefijo NVARCHAR(5) NULL;
GO
DECLARE @p TABLE (Codigo VARCHAR(10), Prefijo NVARCHAR(5));
INSERT INTO @p (Codigo, Prefijo) VALUES
    ('09', N'CHI'),  ('16', N'ROO'),  ('22', N'MAZ'),  ('24', N'HUE'),  ('29', N'CAM'),  ('31', N'SMA'),
    ('35', N'CHQ'),  ('37', N'QUI'),  ('39', N'NEB'),  ('41', N'RET'),  ('43', N'COA'),  ('45', N'PET'),
    ('47', N'COB'),  ('51', N'POP'),  ('53', N'JUT'),  ('55', N'JOY'),  ('59', N'PBA'),  ('65', N'TAC'),
    ('68', N'SOL'),  ('70', N'MOR'),  ('75', N'JAL'),  ('134', N'CUI');
UPDATE c SET c.Prefijo = p.Prefijo
FROM dbo.CentroDistribucion c JOIN @p p ON p.Codigo = c.Codigo
WHERE c.Tipo = 'Tienda' AND c.Pais = 'GT' AND c.Prefijo IS NULL;
PRINT 'Prefijos asignados: ' + CAST(@@ROWCOUNT AS VARCHAR(10));
GO

IF OBJECT_ID('dbo.RutaLocal') IS NULL
    CREATE TABLE dbo.RutaLocal (
        ID_Ruta           INT IDENTITY(1,1) PRIMARY KEY,   -- llave interna
        ID_Centro         INT            NOT NULL REFERENCES dbo.CentroDistribucion (ID_Centro),
        Numero            INT            NOT NULL,         -- consecutivo de la tienda (1, 2, 3…)
        Codigo            NVARCHAR(20)   NOT NULL,         -- prefijo + consecutivo: CHI-001; para darle seguimiento
        WhsCode           NVARCHAR(10)   NOT NULL,         -- almacén de SAP de la tienda (copia de CentroDistribucion.Codigo)
        Nombre            NVARCHAR(100)  NULL,             -- opcional
        Estado            NVARCHAR(12)   NOT NULL CONSTRAINT DF_RutaLocal_Estado DEFAULT ('Borrador'),
        FechaPlan         DATE           NULL,             -- día de salida
        Notas             NVARCHAR(500)  NULL,
        CuadroDocNum      INT            NULL,             -- cuadro de ruta generado (fase siguiente)
        CreadoPor         NVARCHAR(100)  NOT NULL,
        FechaCreacion     DATETIME       NOT NULL CONSTRAINT DF_RutaLocal_Fecha DEFAULT (GETDATE()),
        ModificadoPor     NVARCHAR(100)  NULL,
        FechaModificacion DATETIME       NULL,
        FinalizadoPor     NVARCHAR(100)  NULL,
        FechaFinalizacion DATETIME       NULL,             -- cuándo se finalizó (lo que tomará la integración a SAP)
        CONSTRAINT CK_RutaLocal_Estado CHECK (Estado IN ('Borrador', 'Finalizada', 'Cuadro', 'Anulada'))
    );
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_RutaLocal_Centro' AND object_id = OBJECT_ID('dbo.RutaLocal'))
    CREATE INDEX IX_RutaLocal_Centro ON dbo.RutaLocal (ID_Centro, Estado);
-- El consecutivo no se repite en la tienda, y el código no se repite en ninguna parte.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_RutaLocal_Numero' AND object_id = OBJECT_ID('dbo.RutaLocal'))
    CREATE UNIQUE INDEX UX_RutaLocal_Numero ON dbo.RutaLocal (ID_Centro, Numero);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_RutaLocal_Codigo' AND object_id = OBJECT_ID('dbo.RutaLocal'))
    CREATE UNIQUE INDEX UX_RutaLocal_Codigo ON dbo.RutaLocal (Codigo);
GO

IF OBJECT_ID('dbo.RutaLocalPedido') IS NULL
    CREATE TABLE dbo.RutaLocalPedido (
        ID                INT IDENTITY(1,1) PRIMARY KEY,
        ID_Ruta           INT            NOT NULL REFERENCES dbo.RutaLocal (ID_Ruta),
        ID_Centro         INT            NOT NULL,         -- copia de la ruta (para la unicidad por tienda)
        OV                INT            NOT NULL,         -- ORDR.DocNum
        Orden             INT            NOT NULL CONSTRAINT DF_RutaLocalPedido_Orden DEFAULT (0),
        -- Foto al agregarla: sirve si la OV luego sale del backlog (entregada, cerrada)
        Cliente           NVARCHAR(150)  NULL,
        Kg                DECIMAL(18,2)  NULL,
        Lineas            INT            NULL,
        FechaEntrega      DATE           NULL,
        AgregadoPor       NVARCHAR(100)  NOT NULL,
        FechaAgregado     DATETIME       NOT NULL CONSTRAINT DF_RutaLocalPedido_Fecha DEFAULT (GETDATE()),
        QuitadoPor        NVARCHAR(100)  NULL,
        FechaQuitado      DATETIME       NULL              -- NULL = sigue en la ruta
    );
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_RutaLocalPedido_Ruta' AND object_id = OBJECT_ID('dbo.RutaLocalPedido'))
    CREATE INDEX IX_RutaLocalPedido_Ruta ON dbo.RutaLocalPedido (ID_Ruta, FechaQuitado);
-- Una OV solo puede estar en una ruta viva de la tienda: si dos personas la agregan a la vez,
-- la segunda recibe un aviso en vez de duplicarla.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_RutaLocalPedido_OV' AND object_id = OBJECT_ID('dbo.RutaLocalPedido'))
    CREATE UNIQUE INDEX UX_RutaLocalPedido_OV ON dbo.RutaLocalPedido (ID_Centro, OV) WHERE FechaQuitado IS NULL;
GO

PRINT 'Rutas Locales: tablas RutaLocal y RutaLocalPedido listas.';
GO

SELECT ID_Centro, Codigo, Nombre, Prefijo FROM dbo.CentroDistribucion WHERE Tipo = 'Tienda' ORDER BY Prefijo;
