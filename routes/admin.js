const express = require('express');
const bcrypt = require('bcryptjs');
const { getPool, sql } = require('../db');
const { requireAdmin } = require('../middleware/auth');
const { TODOS_LOS_PAISES, esRolAdmin, limpiarPaises, sqlPaises } = require('../config/roles');
const router = express.Router();

// All routes require Admin role
router.use(requireAdmin);

// ── Usuarios CRUD ──
//
// Alcance por país: el SuperAdmin administra todo. El Admin solo asigna países y centros de
// sus países, no toca a los SuperAdmin ni a los Admin de otros países, y al editar a alguien
// conserva lo que esa persona tenga fuera de su alcance.
const ROLES = ['Supervisor', 'Tienda', 'Admin', 'SuperAdmin'];
const misPaises = (u) => (u.superAdmin || !u.paises) ? TODOS_LOS_PAISES.slice() : u.paises.slice();
function errorHttp(status, msg) { const e = new Error(msg); e.status = status; return e; }

// Países de cada usuario (UsuarioPais). Sin la tabla (antes de su SQL): vacío.
async function paisesPorUsuario(pool, idUsuario) {
    try {
        const r = await pool.request().input('id', sql.Int, idUsuario || 0)
            .query(`SELECT ID_Usuario, Pais FROM dbo.UsuarioPais ${idUsuario ? 'WHERE ID_Usuario = @id' : ''}`);
        const m = {};
        for (const x of r.recordset) (m[x.ID_Usuario] = m[x.ID_Usuario] || []).push(String(x.Pais).trim());
        return m;
    } catch (e) { return null; }
}
// IDs de centros de los países del administrador (null = todos, SuperAdmin).
async function centrosEnAlcance(pool, u) {
    if (u.superAdmin) return null;
    const r = await pool.request().query(`SELECT ID_Centro FROM CentroDistribucion WHERE Pais IN ${sqlPaises(misPaises(u))}`);
    return r.recordset.map(x => x.ID_Centro);
}
// ¿Puede este administrador editar al usuario `id`? No, si es SuperAdmin, si es Admin de otro
// país o si tiene algún centro fuera de sus países: cambiarle la contraseña le daría acceso
// a ese otro país. Esos usuarios los administra un SuperAdmin.
async function puedeEditar(pool, u, id) {
    if (u.superAdmin) return true;
    const r = await pool.request().input('id', sql.Int, id).query(`SELECT Rol FROM Usuario WHERE ID_Usuario = @id`);
    const rol = r.recordset[0] && r.recordset[0].Rol;
    if (!rol) throw errorHttp(404, 'Usuario no encontrado');
    if (rol === 'SuperAdmin') return false;
    if (rol === 'Admin') {
        const m = await paisesPorUsuario(pool, id);
        const suyos = (m && m[id]) || [];
        return suyos.every(p => misPaises(u).includes(p));
    }
    const fuera = await pool.request().input('id', sql.Int, id).query(`
        SELECT COUNT(*) AS n FROM UsuarioCentro uc JOIN CentroDistribucion c ON c.ID_Centro = uc.ID_Centro
        WHERE uc.ID_Usuario = @id AND c.Pais NOT IN ${sqlPaises(misPaises(u))}`);
    return fuera.recordset[0].n === 0;
}
// Valida rol, países y centros del cuerpo. Devuelve { rol, paises|undefined, centros }.
async function validarCuerpo(pool, u, body) {
    const rol = String(body.rol || '');
    if (!ROLES.includes(rol)) throw errorHttp(400, 'Rol inválido');
    if (rol === 'SuperAdmin' && !u.superAdmin) throw errorHttp(403, 'Solo un SuperAdmin puede asignar el rol SuperAdmin');
    let paises;   // undefined = no se tocan (p. ej. reactivar un usuario)
    if (body.paises !== undefined) {
        paises = limpiarPaises(body.paises);
        if (paises.some(p => !misPaises(u).includes(p))) throw errorHttp(403, 'Solo puedes asignar países que tú administras');
    }
    if (rol === 'Admin' && paises !== undefined && !paises.length) throw errorHttp(400, 'Un Admin necesita al menos un país');
    const centros = [...new Set((body.centros || []).map(n => parseInt(n)).filter(Number.isInteger))];
    const alcance = await centrosEnAlcance(pool, u);
    if (alcance && centros.some(c => !alcance.includes(c))) throw errorHttp(403, 'Solo puedes asignar centros de tus países');
    return { rol, paises, centros, alcance };
}
async function guardarPaises(pool, u, id, rol, paises) {
    if (paises === undefined && rol === 'Admin') return;   // sin cambio
    try {
        // Se reemplazan solo los países que este administrador maneja.
        await pool.request().input('id', sql.Int, id)
            .query(`DELETE FROM dbo.UsuarioPais WHERE ID_Usuario = @id AND Pais IN ${sqlPaises(misPaises(u))}`);
        if (rol === 'Admin') for (const p of paises) {
            await pool.request().input('id', sql.Int, id).input('p', sql.NVarChar(20), p)
                .query(`INSERT INTO dbo.UsuarioPais (ID_Usuario, Pais) VALUES (@id, @p)`);
        }
    } catch (e) {
        if (!/UsuarioPais/i.test(e.message)) throw e;   // sin la tabla: se ignora (antes de su SQL)
    }
}
function falloAdmin(res, err, donde, msg) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(donde + ' error:', err);
    return res.status(500).json({ error: msg });
}

// Correo de Microsoft del usuario (lo usa el conector de Planificación para
// reconocerlo). Vacío → NULL; único entre usuarios.
function normalizarEmail(email) {
    const e = (email == null ? '' : String(email)).trim().toLowerCase();
    return e ? e.slice(0, 200) : null;
}
async function emailEnUso(pool, email, idActual) {
    const r = await pool.request()
        .input('email', sql.NVarChar(200), email)
        .input('id', sql.Int, idActual || 0)
        .query(`SELECT COUNT(*) AS c FROM Usuario WHERE LOWER(Email) = @email AND ID_Usuario <> @id`);
    return r.recordset[0].c > 0;
}

// GET /api/admin/usuarios - List all users with permisos
router.get('/usuarios', async (req, res) => {
    try {
        const pool = getPool();
        const users = await pool.request().query(`
            SELECT u.ID_Usuario, u.NombreUsuario, u.Nombre, u.Rol, u.Activo, u.FechaCreacion, u.Email
            FROM Usuario u
            ORDER BY u.Activo DESC, u.Nombre
        `);

        const permisos = await pool.request().query(`
            SELECT ID_Usuario, Modulo FROM UsuarioPermiso
        `);

        const permMap = {};
        for (const p of permisos.recordset) {
            if (!permMap[p.ID_Usuario]) permMap[p.ID_Usuario] = [];
            permMap[p.ID_Usuario].push(p.Modulo);
        }

        const centrosResult = await pool.request().query(`
            SELECT ID_Usuario, ID_Centro FROM UsuarioCentro
        `);

        const centroMap = {};
        for (const c of centrosResult.recordset) {
            if (!centroMap[c.ID_Usuario]) centroMap[c.ID_Usuario] = [];
            centroMap[c.ID_Usuario].push(c.ID_Centro);
        }

        const paisMap = (await paisesPorUsuario(pool)) || {};
        const yo = req.session.user;
        const paisCentro = {};
        for (const c of (await pool.request().query(`SELECT ID_Centro, Pais FROM CentroDistribucion`)).recordset) paisCentro[c.ID_Centro] = c.Pais;
        const centrosFuera = (id) => (centroMap[id] || []).some(c => !misPaises(yo).includes(paisCentro[c]));
        const result = users.recordset.map(u => {
            const paises = paisMap[u.ID_Usuario] || [];
            const editable = yo.superAdmin || (u.Rol !== 'SuperAdmin' && (u.Rol === 'Admin' ? paises.every(p => misPaises(yo).includes(p)) : !centrosFuera(u.ID_Usuario)));
            return { ...u, permisos: permMap[u.ID_Usuario] || [], centros: centroMap[u.ID_Usuario] || [], paises, editable };
        });

        res.json(result);
    } catch (err) {
        console.error('GET /api/admin/usuarios error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// POST /api/admin/usuarios - Create user
router.post('/usuarios', async (req, res) => {
    try {
        const { nombreUsuario, nombre, password, permisos, email } = req.body;
        if (!nombreUsuario || !nombre || !password || !req.body.rol) {
            return res.status(400).json({ error: 'Campos requeridos: nombreUsuario, nombre, password, rol' });
        }

        const pool = getPool();
        const { rol, paises, centros } = await validarCuerpo(pool, req.session.user, req.body);
        if (rol === 'Admin' && !(paises && paises.length)) return res.status(400).json({ error: 'Un Admin necesita al menos un país' });

        const emailNorm = normalizarEmail(email);
        if (emailNorm && await emailEnUso(pool, emailNorm, null)) {
            return res.status(400).json({ error: 'Ese correo ya está asignado a otro usuario' });
        }

        // Check duplicate
        const dup = await pool.request()
            .input('usuario', sql.NVarChar, nombreUsuario)
            .query(`SELECT COUNT(*) AS c FROM Usuario WHERE NombreUsuario = @usuario`);
        if (dup.recordset[0].c > 0) {
            return res.status(400).json({ error: 'El nombre de usuario ya existe' });
        }

        const hash = await bcrypt.hash(password, 10);

        const result = await pool.request()
            .input('usuario', sql.NVarChar, nombreUsuario)
            .input('nombre', sql.NVarChar, nombre)
            .input('hash', sql.NVarChar, hash)
            .input('rol', sql.NVarChar, rol)
            .input('email', sql.NVarChar(200), emailNorm)
            .query(`
                INSERT INTO Usuario (NombreUsuario, Nombre, PasswordHash, Rol, Activo, FechaCreacion, Email)
                OUTPUT INSERTED.ID_Usuario
                VALUES (@usuario, @nombre, @hash, @rol, 1, GETDATE(), @email)
            `);

        const userId = result.recordset[0].ID_Usuario;

        // Insert permisos
        if (permisos && permisos.length > 0 && !esRolAdmin(rol)) {
            for (const modulo of permisos) {
                await pool.request()
                    .input('userId', sql.Int, userId)
                    .input('modulo', sql.NVarChar, modulo)
                    .query(`INSERT INTO UsuarioPermiso (ID_Usuario, Modulo) VALUES (@userId, @modulo)`);
            }
        }

        // Insert centros
        if (centros && centros.length > 0) {
            for (const idCentro of centros) {
                await pool.request()
                    .input('userId', sql.Int, userId)
                    .input('idCentro', sql.Int, idCentro)
                    .query(`INSERT INTO UsuarioCentro (ID_Usuario, ID_Centro) VALUES (@userId, @idCentro)`);
            }
        }

        await guardarPaises(pool, req.session.user, userId, rol, paises || []);

        res.json({ ok: true, id: userId });
    } catch (err) {
        falloAdmin(res, err, 'POST /api/admin/usuarios', 'Error al crear usuario');
    }
});

// PUT /api/admin/usuarios/:id - Update user
router.put('/usuarios/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { nombre, password, permisos, activo, email } = req.body;
        const pool = getPool();
        const yo = req.session.user;
        if (!(await puedeEditar(pool, yo, id))) return res.status(403).json({ error: 'No puedes editar a este usuario: es SuperAdmin o tiene acceso a países que tú no administras' });
        const { rol, paises, centros, alcance } = await validarCuerpo(pool, yo, req.body);

        const emailNorm = normalizarEmail(email);
        if (emailNorm && await emailEnUso(pool, emailNorm, id)) {
            return res.status(400).json({ error: 'Ese correo ya está asignado a otro usuario' });
        }

        let query = `UPDATE Usuario SET Nombre = @nombre, Rol = @rol, Email = @email`;
        const request = pool.request()
            .input('id', sql.Int, id)
            .input('nombre', sql.NVarChar, nombre)
            .input('rol', sql.NVarChar, rol)
            .input('email', sql.NVarChar(200), emailNorm);

        if (typeof activo !== 'undefined') {
            query += `, Activo = @activo`;
            request.input('activo', sql.Bit, activo ? 1 : 0);
        }

        if (password) {
            const hash = await bcrypt.hash(password, 10);
            query += `, PasswordHash = @hash`;
            request.input('hash', sql.NVarChar, hash);
        }

        query += ` WHERE ID_Usuario = @id`;
        await request.query(query);

        // Update permisos: delete old, insert new
        await pool.request()
            .input('id', sql.Int, id)
            .query(`DELETE FROM UsuarioPermiso WHERE ID_Usuario = @id`);

        if (permisos && permisos.length > 0 && !esRolAdmin(rol)) {
            for (const modulo of permisos) {
                await pool.request()
                    .input('userId', sql.Int, id)
                    .input('modulo', sql.NVarChar, modulo)
                    .query(`INSERT INTO UsuarioPermiso (ID_Usuario, Modulo) VALUES (@userId, @modulo)`);
            }
        }

        // Update centros: delete old, insert new. Un Admin solo reemplaza los centros de sus
        // países; los demás centros del usuario se conservan.
        await pool.request()
            .input('id', sql.Int, id)
            .query(`DELETE FROM UsuarioCentro WHERE ID_Usuario = @id
                    ${alcance ? `AND ID_Centro IN (SELECT ID_Centro FROM CentroDistribucion WHERE Pais IN ${sqlPaises(misPaises(yo))})` : ''}`);

        if (centros && centros.length > 0) {
            for (const idCentro of centros) {
                await pool.request()
                    .input('userId', sql.Int, id)
                    .input('idCentro', sql.Int, idCentro)
                    .query(`INSERT INTO UsuarioCentro (ID_Usuario, ID_Centro) VALUES (@userId, @idCentro)`);
            }
        }

        await guardarPaises(pool, yo, id, rol, paises);

        res.json({ ok: true });
    } catch (err) {
        falloAdmin(res, err, 'PUT /api/admin/usuarios/:id', 'Error al actualizar usuario');
    }
});

// DELETE /api/admin/usuarios/:id - Soft delete (Activo=0)
router.delete('/usuarios/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const pool = getPool();
        if (!(await puedeEditar(pool, req.session.user, id))) return res.status(403).json({ error: 'No puedes desactivar a este usuario' });
        await pool.request()
            .input('id', sql.Int, id)
            .query(`UPDATE Usuario SET Activo = 0 WHERE ID_Usuario = @id`);
        res.json({ ok: true });
    } catch (err) {
        falloAdmin(res, err, 'DELETE /api/admin/usuarios/:id', 'Error al desactivar usuario');
    }
});

// ── Operarios CRUD ──

// GET /api/admin/operarios (and /api/admin/pickers for backward compat)
async function getAdminOperarios(req, res) {
    try {
        const pool = getPool();
        const result = await pool.request().query(`
            SELECT o.ID_Operario, o.Nombre, o.ID_Centro, o.Pais, o.Activo,
                   cd.Nombre AS CentroNombre
            FROM Operario o
            LEFT JOIN CentroDistribucion cd ON cd.ID_Centro = o.ID_Centro
            ORDER BY o.Activo DESC, o.Nombre
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/admin/operarios error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
}

router.get('/operarios', getAdminOperarios);
router.get('/pickers', getAdminOperarios); // backward compat

// POST /api/admin/operarios (and /api/admin/pickers)
async function createOperario(req, res) {
    try {
        const { nombre, idCentro, pais } = req.body;
        if (!nombre || !idCentro) {
            return res.status(400).json({ error: 'Nombre y centro requeridos' });
        }
        const pool = getPool();
        const result = await pool.request()
            .input('nombre', sql.NVarChar, nombre)
            .input('idCentro', sql.Int, idCentro)
            .input('pais', sql.NVarChar, pais || 'GT')
            .query(`
                INSERT INTO Operario (Nombre, ID_Centro, Pais, Activo, FechaCreacion)
                OUTPUT INSERTED.ID_Operario
                VALUES (@nombre, @idCentro, @pais, 1, GETDATE())
            `);
        res.json({ ok: true, id: result.recordset[0].ID_Operario });
    } catch (err) {
        console.error('POST /api/admin/operarios error:', err);
        res.status(500).json({ error: 'Error al crear operario' });
    }
}

router.post('/operarios', createOperario);
router.post('/pickers', createOperario); // backward compat

// PUT /api/admin/operarios/:id (and /api/admin/pickers/:id)
async function updateOperario(req, res) {
    try {
        const id = parseInt(req.params.id);
        const { nombre, idCentro, pais, activo } = req.body;
        const pool = getPool();
        await pool.request()
            .input('id', sql.Int, id)
            .input('nombre', sql.NVarChar, nombre)
            .input('idCentro', sql.Int, idCentro)
            .input('pais', sql.NVarChar, pais || 'GT')
            .input('activo', sql.Bit, activo ? 1 : 0)
            .query(`
                UPDATE Operario
                SET Nombre = @nombre, ID_Centro = @idCentro, Pais = @pais, Activo = @activo
                WHERE ID_Operario = @id
            `);
        res.json({ ok: true });
    } catch (err) {
        console.error('PUT /api/admin/operarios/:id error:', err);
        res.status(500).json({ error: 'Error al actualizar operario' });
    }
}

router.put('/operarios/:id', updateOperario);
router.put('/pickers/:id', updateOperario); // backward compat

// GET /api/admin/centros - List centros for dropdown
router.get('/centros', async (req, res) => {
    try {
        const pool = getPool();
        // Incluye las tiendas (Tipo 'Tienda'): la pantalla las separa de los CEDIs.
        // Sin los centros inactivos (Activo = 0, p. ej. Dimora mientras no esté en producción).
        let result;
        try {
            // Admin: solo los centros de sus países.
            const u = req.session.user;
            result = await pool.request().query(`
                SELECT ID_Centro, Nombre, Pais, Codigo, ISNULL(Tipo, 'CEDI') AS Tipo FROM CentroDistribucion WHERE Activo = 1
                ${u.superAdmin ? '' : 'AND Pais IN ' + sqlPaises(misPaises(u))} ORDER BY Pais, Nombre`);
        } catch (e) {
            try {
                result = await pool.request().query(`
                    SELECT ID_Centro, Nombre, Pais, Codigo, ISNULL(Tipo, 'CEDI') AS Tipo FROM CentroDistribucion ORDER BY Pais, Nombre`);
            } catch (e2) {
                result = await pool.request().query(`SELECT ID_Centro, Nombre, Pais, Codigo, 'CEDI' AS Tipo FROM CentroDistribucion ORDER BY Pais, Nombre`);
            }
        }
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/admin/centros error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// ── Carriles CRUD ──

// GET /api/admin/carriles - List all carriles with centro name
router.get('/carriles', async (req, res) => {
    try {
        const pool = getPool();
        const result = await pool.request().query(`
            SELECT c.ID_Carril, c.Nombre, c.ID_Centro, c.Activo,
                   cd.Nombre AS CentroNombre
            FROM Carril c
            LEFT JOIN CentroDistribucion cd ON cd.ID_Centro = c.ID_Centro
            ORDER BY c.Activo DESC, cd.Nombre, c.Nombre
        `);
        res.json(result.recordset);
    } catch (err) {
        console.error('GET /api/admin/carriles error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// POST /api/admin/carriles - Create carril
router.post('/carriles', async (req, res) => {
    try {
        const { nombre, idCentro } = req.body;
        if (!nombre || !idCentro) {
            return res.status(400).json({ error: 'Nombre y centro requeridos' });
        }
        const pool = getPool();
        const result = await pool.request()
            .input('nombre', sql.NVarChar, nombre)
            .input('idCentro', sql.Int, idCentro)
            .query(`
                INSERT INTO Carril (Nombre, ID_Centro, Activo)
                OUTPUT INSERTED.ID_Carril
                VALUES (@nombre, @idCentro, 1)
            `);
        res.json({ ok: true, id: result.recordset[0].ID_Carril });
    } catch (err) {
        console.error('POST /api/admin/carriles error:', err);
        res.status(500).json({ error: 'Error al crear carril' });
    }
});

// PUT /api/admin/carriles/:id - Update carril
router.put('/carriles/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        const { nombre, idCentro, activo } = req.body;
        const pool = getPool();
        await pool.request()
            .input('id', sql.Int, id)
            .input('nombre', sql.NVarChar, nombre)
            .input('idCentro', sql.Int, idCentro)
            .input('activo', sql.Bit, activo ? 1 : 0)
            .query(`
                UPDATE Carril
                SET Nombre = @nombre, ID_Centro = @idCentro, Activo = @activo
                WHERE ID_Carril = @id
            `);
        res.json({ ok: true });
    } catch (err) {
        console.error('PUT /api/admin/carriles/:id error:', err);
        res.status(500).json({ error: 'Error al actualizar carril' });
    }
});

module.exports = router;
