// Lanza el proceso CREAR_CUADROS_RUTA del Orquestador Ferco: lee rutas_staging y crea los cuadros en la
// empresa de SAP del país de cada fila. Reemplaza al robot de UiPath. Lo usan Cargar Rutas y el conector MCP.
// Requiere EXECUTE sobre Orquestador.dbo.SP_Orq_Lanzar para el login del app.
const { sql, getPool } = require('../db');

async function lanzarCreacionCuadros(quien) {
    const r = await getPool().request()
        .input('c', sql.VarChar(60), 'CREAR_CUADROS_RUTA')
        .input('u', sql.NVarChar(100), String(quien || 'app Picking').slice(0, 100))
        .query('EXEC Orquestador.dbo.SP_Orq_Lanzar @Codigo = @c, @SolicitadoPor = @u');
    const e = r.recordset && r.recordset[0];
    if (!e) throw new Error('El orquestador no devolvió la ejecución');
    return { id: Number(e.EjecucionId), estado: e.Estado, creado: e.FechaCola };
}

module.exports = { lanzarCreacionCuadros };
