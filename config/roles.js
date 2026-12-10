// ════════════════════════════════════════════════════════════
// Roles y alcance por país
//
//  SuperAdmin  todos los módulos, todos los países y centros (TI).
//  Admin       todos los módulos, pero solo en los países de UsuarioPais.
//  Supervisor / Tienda  sus permisos y sus centros asignados (como siempre).
//
// En la sesión, SuperAdmin y Admin llevan rol 'Admin' (mismos módulos: todos los chequeos
// de módulo del app siguen igual); `superAdmin` y `paises` dicen qué países ven.
// ════════════════════════════════════════════════════════════
const { PAISES } = require('./paises');
const { sql } = require('../db');

const TODOS_LOS_PAISES = Object.keys(PAISES);
const ROLES_ADMIN = ['Admin', 'SuperAdmin'];
const esRolAdmin = (rolDb) => ROLES_ADMIN.includes(rolDb);

// Solo códigos de país conocidos (se pueden poner en el texto de una consulta sin riesgo).
const limpiarPaises = (lista) => [...new Set((lista || []).map(p => String(p).trim().toUpperCase()))].filter(p => TODOS_LOS_PAISES.includes(p));

// Países que ve un usuario con rol de base `rolDb`. null = no aplica (Supervisor/Tienda).
// Si la tabla UsuarioPais aún no existe (código desplegado antes de su SQL), el Admin ve
// todos los países, como antes.
async function paisesDeRol(pool, idUsuario, rolDb) {
    if (rolDb === 'SuperAdmin') return TODOS_LOS_PAISES.slice();
    if (rolDb !== 'Admin') return null;
    try {
        const r = await pool.request().input('id', sql.Int, idUsuario)
            .query(`SELECT Pais FROM dbo.UsuarioPais WHERE ID_Usuario = @id`);
        return limpiarPaises(r.recordset.map(x => x.Pais));
    } catch (e) {
        return TODOS_LOS_PAISES.slice();
    }
}

// Lista SQL de países para un IN (...): ('GT','SV'). Vacía → ('') (no coincide con nada).
const sqlPaises = (paises) => {
    const l = limpiarPaises(paises);
    return '(' + (l.length ? l.map(p => `'${p}'`).join(',') : `''`) + ')';
};

// ¿El usuario de sesión ve este país? (Admin y SuperAdmin)
const adminVePais = (u, pais) => !!(u && u.rol === 'Admin' && (u.superAdmin || !u.paises || u.paises.includes(pais)));

module.exports = { TODOS_LOS_PAISES, ROLES_ADMIN, esRolAdmin, limpiarPaises, paisesDeRol, sqlPaises, adminVePais };
