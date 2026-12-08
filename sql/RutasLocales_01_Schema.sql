-- ============================================================
-- Rutas Locales — las tiendas como centros (tipo 'Tienda')
--
-- Cada tienda planifica sus entregas de ruta y flete local en el módulo
-- "Rutas Locales". El acceso usa el mismo modelo de siempre: la tienda es un
-- registro de CentroDistribucion y se asigna al usuario en UsuarioCentro.
--
--   CentroDistribucion.Tipo = 'CEDI'   → centros de distribución (los de siempre)
--   CentroDistribucion.Tipo = 'Tienda' → bodegas de Rutas Locales; Codigo = OWHS.WhsCode
--
-- Las pantallas de CEDI (Gestión, Despacho, Operarios, Carriles, conector de
-- Planificación) solo listan Tipo = 'CEDI'. La selección de centro muestra los
-- CEDI arriba y las tiendas abajo. Abrir una tienda nueva = insertar su fila aquí.
--
-- Fuera a propósito: 138 HUB, 01 Zona 5, 67 Toto (CEDI con su propio módulo),
-- 08 Entrega Directa, exhibiciones, activos fijos e insumos. Lista aprobada el
-- 2026-12-08.
--
-- Aplicar en Picking_Management ANTES de desplegar el código. Idempotente.
-- No toca SAP ni Lisa.
-- ============================================================
SET NOCOUNT ON;
GO

-- 1) Tipo de centro. Los existentes quedan como CEDI.
IF COL_LENGTH('dbo.CentroDistribucion', 'Tipo') IS NULL
    ALTER TABLE dbo.CentroDistribucion
        ADD Tipo NVARCHAR(10) NOT NULL CONSTRAINT DF_CentroDistribucion_Tipo DEFAULT ('CEDI');
GO
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_CentroDistribucion_Tipo')
    ALTER TABLE dbo.CentroDistribucion
        ADD CONSTRAINT CK_CentroDistribucion_Tipo CHECK (Tipo IN ('CEDI', 'Tienda'));
GO

-- 2) Las 22 tiendas (código y nombre del almacén en SAP, Guatemala).
DECLARE @t TABLE (Codigo VARCHAR(10), Nombre NVARCHAR(200));
INSERT INTO @t (Codigo, Nombre) VALUES
    ('09',  N'009 - Chimaltenango'),   ('16',  N'016 - Roosevelt'),       ('22',  N'022 - Mazate'),
    ('24',  N'024 - Huehuetenango'),   ('29',  N'029 - Camoja'),          ('31',  N'031 - San Marcos'),
    ('35',  N'035 - Chiquimula'),      ('37',  N'037 - Quiche'),          ('39',  N'039 - Nebaj'),
    ('41',  N'041 - Retalhuleu'),      ('43',  N'043 - Coatepeque'),      ('45',  N'045 - Peten San Benito'),
    ('47',  N'047 - Coban'),           ('51',  N'051 - Poptun'),          ('53',  N'053 - Jutiapa'),
    ('55',  N'055 - Joyabaj'),         ('59',  N'059 - Puerto Barrios'),  ('65',  N'065 - Tactic'),
    ('68',  N'068 - Solola'),          ('70',  N'070 - Morales'),         ('75',  N'075 - Jalapa'),
    ('134', N'134 - Ferco Cuilco');

INSERT INTO dbo.CentroDistribucion (Nombre, Pais, Codigo, Modo, Tipo)
SELECT t.Nombre, 'GT', t.Codigo, 'order', 'Tienda'
FROM @t t
WHERE NOT EXISTS (SELECT 1 FROM dbo.CentroDistribucion c
                  WHERE c.Pais = 'GT' AND c.Codigo = t.Codigo AND c.Tipo = 'Tienda');
PRINT 'Tiendas agregadas: ' + CAST(@@ROWCOUNT AS VARCHAR(10));
GO

SELECT ID_Centro, Nombre, Pais, Codigo, Tipo FROM dbo.CentroDistribucion ORDER BY Tipo, Pais, Codigo;
GO
