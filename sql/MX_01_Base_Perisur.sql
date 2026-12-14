-- ============================================================
-- México (MX) — Paso 1: base de Picking en .001 CEDIS Perisur
-- Empresa SAP: SBOMCP · Lisa: LISA_SBOMCP · modo 'order'
--
-- El centro ya existe (Roles_01_SuperAdmin_Mexico.sql). Este script:
--   1. OrderRoutePlan.TipoRuta  ('Ruta' | 'Retira'): cliente retira se guarda
--      como pedidos de una ruta oculta por centro y día (TipoRuta = 'Retira').
--      Todas las rutas existentes quedan 'Ruta' (default): nada cambia hoy.
--   2. OrderPickingManagement: quién, cuándo y por qué se quitó un pedido
--      del tablero (FechaQuitado, UsuarioQuitado, MotivoQuitado).
--   3. Carriles de Perisur (si @NumCarriles > 0).
--   4. Operarios de Perisur (lista abajo; si está vacía no inserta nada).
--
-- Idempotente: se puede correr más de una vez.
-- No toca SAP ni Lisa. No cambia ningún procedimiento.
-- ============================================================
SET NOCOUNT ON;
SET XACT_ABORT ON;

DECLARE @ID_Centro INT = (SELECT ID_Centro FROM dbo.CentroDistribucion
                          WHERE Pais = 'MX' AND Codigo = '01' AND Tipo = 'CEDI');
IF @ID_Centro IS NULL
BEGIN
    RAISERROR('No existe el CEDI MX/01 (Perisur). Correr antes Roles_01_SuperAdmin_Mexico.sql', 16, 1);
    RETURN;
END

-- ── 1. TipoRuta ──
IF COL_LENGTH('dbo.OrderRoutePlan', 'TipoRuta') IS NULL
BEGIN
    ALTER TABLE dbo.OrderRoutePlan
        ADD TipoRuta NVARCHAR(10) NOT NULL
            CONSTRAINT DF_ORP_TipoRuta DEFAULT ('Ruta')
            CONSTRAINT CK_ORP_TipoRuta CHECK (TipoRuta IN ('Ruta', 'Retira'));
    PRINT 'OrderRoutePlan.TipoRuta agregado (todas las rutas = Ruta).';
END
ELSE PRINT 'OrderRoutePlan.TipoRuta ya existía.';

-- ── 2. Quitar del tablero ──
IF COL_LENGTH('dbo.OrderPickingManagement', 'FechaQuitado') IS NULL
    ALTER TABLE dbo.OrderPickingManagement ADD FechaQuitado DATETIME NULL;
IF COL_LENGTH('dbo.OrderPickingManagement', 'UsuarioQuitado') IS NULL
    ALTER TABLE dbo.OrderPickingManagement ADD UsuarioQuitado NVARCHAR(100) NULL;
IF COL_LENGTH('dbo.OrderPickingManagement', 'MotivoQuitado') IS NULL
    ALTER TABLE dbo.OrderPickingManagement ADD MotivoQuitado NVARCHAR(200) NULL;
PRINT 'OrderPickingManagement: columnas de quitado listas.';

-- ── 3. Carriles de Perisur ──
DECLARE @NumCarriles INT = 0;   -- <<< poner la cantidad real de carriles/andenes
DECLARE @i INT = 1;
WHILE @i <= @NumCarriles
BEGIN
    IF NOT EXISTS (SELECT 1 FROM dbo.Carril WHERE ID_Centro = @ID_Centro AND Nombre = 'Carril ' + CAST(@i AS NVARCHAR(10)))
        INSERT INTO dbo.Carril (Nombre, ID_Centro, Activo) VALUES ('Carril ' + CAST(@i AS NVARCHAR(10)), @ID_Centro, 1);
    SET @i += 1;
END
DECLARE @n INT = (SELECT COUNT(*) FROM dbo.Carril WHERE ID_Centro = @ID_Centro);
PRINT 'Carriles de Perisur: ' + CAST(@n AS VARCHAR(10));

-- ── 4. Operarios de Perisur ──
DECLARE @Operarios TABLE (Nombre NVARCHAR(100) COLLATE DATABASE_DEFAULT NOT NULL);
-- <<< agregar los nombres reales, uno por fila:
-- INSERT INTO @Operarios (Nombre) VALUES (N'Nombre Apellido'), (N'Nombre Apellido');

INSERT INTO dbo.Operario (Nombre, ID_Centro, Pais, Activo, FechaCreacion)
SELECT LTRIM(RTRIM(o.Nombre)), @ID_Centro, 'MX', 1, GETDATE()
FROM @Operarios o
WHERE LTRIM(RTRIM(o.Nombre)) <> ''
  AND NOT EXISTS (SELECT 1 FROM dbo.Operario x
                  WHERE x.ID_Centro = @ID_Centro AND x.Nombre COLLATE DATABASE_DEFAULT = LTRIM(RTRIM(o.Nombre)));
SET @n = (SELECT COUNT(*) FROM dbo.Operario WHERE ID_Centro = @ID_Centro AND Activo = 1);
PRINT 'Operarios de Perisur: ' + CAST(@n AS VARCHAR(10));
GO
