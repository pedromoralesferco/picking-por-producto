const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const { getPool, sql } = require('../db');
const { esRolAdmin, paisesDeRol, sqlPaises } = require('../config/roles');
const { esOrderMode } = require('../config/paises');
const router = express.Router();

// Tipo de cada centro ('CEDI' | 'Tienda'). Si la columna aún no existe (código desplegado
// antes de sql/RutasLocales_01_Schema.sql), todos se tratan como CEDI y el login sigue igual.
async function tiposDeCentros(pool, ids) {
    const lista = (ids || []).map(n => parseInt(n)).filter(Number.isInteger);
    if (!lista.length) return {};
    try {
        const r = await pool.request().query(`SELECT ID_Centro, Tipo FROM CentroDistribucion WHERE ID_Centro IN (${lista.join(',')})`);
        return Object.fromEntries(r.recordset.map(x => [x.ID_Centro, x.Tipo || 'CEDI']));
    } catch (e) {
        return Object.fromEntries(lista.map(id => [id, 'CEDI']));
    }
}

// Rate limiting: max 10 intentos POR USUARIO cada 15 minutos (no por IP,
// para no bloquear a toda una oficina que comparte IP).
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    message: { error: 'Demasiados intentos. Intenta de nuevo en 15 minutos.' },
    standardHeaders: true,
    legacyHeaders: false,
    // Fallback a IP solo si no vino usuario: usar el helper ipKeyGenerator
    // (normaliza IPv6 por subred; express-rate-limit v8 lo exige, si no lanza
    // ERR_ERL_KEY_GEN_IPV6 al cargar y tumba el arranque).
    keyGenerator: (req) => (req.body && req.body.usuario)
        ? req.body.usuario.trim().toLowerCase()
        : ipKeyGenerator(req.ip)
});

// Bloqueo por usuario: rastrear intentos fallidos en memoria
const failedAttempts = new Map();
const MAX_FAILED = 10;
const LOCK_TIME = 15 * 60 * 1000; // 15 minutos

function checkUserLock(usuario) {
    const record = failedAttempts.get(usuario);
    if (!record) return false;
    if (Date.now() - record.lastAttempt > LOCK_TIME) {
        failedAttempts.delete(usuario);
        return false;
    }
    return record.count >= MAX_FAILED;
}

function registerFail(usuario) {
    const record = failedAttempts.get(usuario) || { count: 0, lastAttempt: 0 };
    record.count++;
    record.lastAttempt = Date.now();
    failedAttempts.set(usuario, record);
}

function clearFails(usuario) {
    failedAttempts.delete(usuario);
}

// POST /api/auth/login
router.post('/login', loginLimiter, async (req, res) => {
    try {
        const { usuario, password } = req.body;
        if (!usuario || !password) {
            return res.status(400).json({ error: 'Usuario y contraseña requeridos' });
        }

        const usuarioNorm = usuario.trim().toLowerCase();

        // Verificar bloqueo por usuario
        if (checkUserLock(usuarioNorm)) {
            return res.status(429).json({ error: 'Usuario bloqueado por demasiados intentos. Espera 15 minutos.' });
        }

        const pool = getPool();
        const result = await pool.request()
            .input('usuario', sql.NVarChar, usuario)
            .query(`
                SELECT ID_Usuario, NombreUsuario, Nombre, PasswordHash, Rol, Activo
                FROM Usuario
                WHERE NombreUsuario = @usuario
            `);

        if (result.recordset.length === 0) {
            registerFail(usuarioNorm);
            return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
        }

        const user = result.recordset[0];

        if (!user.Activo) {
            return res.status(401).json({ error: 'Usuario desactivado' });
        }

        const valid = await bcrypt.compare(password, user.PasswordHash);
        if (!valid) {
            registerFail(usuarioNorm);
            return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
        }

        // Login exitoso: limpiar intentos fallidos
        clearFails(usuarioNorm);

        // SuperAdmin y Admin: todos los módulos. El Admin, solo en sus países (UsuarioPais).
        const esAdmin = esRolAdmin(user.Rol);
        const superAdmin = user.Rol === 'SuperAdmin';
        const paises = await paisesDeRol(pool, user.ID_Usuario, user.Rol);   // null = Supervisor/Tienda

        // Get permisos
        let permisos = [];
        if (esAdmin) {
            permisos = ['priorizacion', 'gestion', 'despacho', 'pase-salida',
                        'reportes', 'reportes_operativo', 'rutas_locales',
                        'wms_picking', 'wms_ingreso', 'wms_traslados', 'wms_config'];
        } else {
            const permResult = await pool.request()
                .input('userId', sql.Int, user.ID_Usuario)
                .query(`SELECT Modulo FROM UsuarioPermiso WHERE ID_Usuario = @userId`);
            permisos = permResult.recordset.map(r => r.Modulo);
        }

        // Get centros del usuario (solo los activos: CentroDistribucion.Activo = 1).
        // Sin la columna Activo (antes de sql/Centros_02_Activo.sql), todos como antes.
        // Admin: los centros de sus países; SuperAdmin: todos.
        const leerCentros = (soloActivos) => esAdmin
            ? pool.request().query(`SELECT ID_Centro FROM CentroDistribucion WHERE ${soloActivos ? 'Activo = 1' : '1 = 1'}
                                    ${superAdmin ? '' : 'AND Pais IN ' + sqlPaises(paises)}`)
            : pool.request().input('userId', sql.Int, user.ID_Usuario).query(`
                SELECT uc.ID_Centro FROM UsuarioCentro uc
                ${soloActivos ? 'JOIN CentroDistribucion c ON c.ID_Centro = uc.ID_Centro AND c.Activo = 1' : ''}
                WHERE uc.ID_Usuario = @userId`);
        let centroResult;
        try { centroResult = await leerCentros(true); } catch (e) { centroResult = await leerCentros(false); }
        const centros = centroResult.recordset.map(r => r.ID_Centro);

        // Auto-select if only one centro
        let selectedCentro = null;
        let selectedPais = null;
        let selectedCentroCodigo = null;
        let selectedModo = null;
        const tipos = await tiposDeCentros(pool, centros);
        const soloTiendas = centros.length > 0 && centros.every(id => tipos[id] === 'Tienda');
        if (centros.length === 1) {
            selectedCentro = centros[0];
            const centroInfo = await pool.request()
                .input('idCentro', sql.Int, centros[0])
                .query(`SELECT Pais, Codigo, Modo FROM CentroDistribucion WHERE ID_Centro = @idCentro`);
            if (centroInfo.recordset.length > 0) {
                selectedPais = centroInfo.recordset[0].Pais || 'GT';
                selectedCentroCodigo = centroInfo.recordset[0].Codigo || null;
                // Modo por centro; fallback al modo histórico por país
                selectedModo = centroInfo.recordset[0].Modo
                    || (esOrderMode(selectedPais) ? 'order' : 'product');
            }
        }

        // Página de inicio: el dashboard, también para las tiendas (ahí ven sus módulos:
        // Rutas Locales, Pase de Salida). Con varios centros, primero la selección de
        // centro, que agrupa CEDIs arriba y tiendas abajo.
        const selectedTipo = selectedCentro ? (tipos[selectedCentro] || 'CEDI') : null;
        let inicio = '/dashboard';
        if (!selectedCentro && centros.length > 1) inicio = '/select-centro';

        req.session.user = {
            id: user.ID_Usuario,
            nombreUsuario: user.NombreUsuario,
            nombre: user.Nombre,
            rol: esAdmin ? 'Admin' : user.Rol,   // SuperAdmin también es 'Admin' para los módulos
            rolUsuario: user.Rol,                // el de la base: SuperAdmin | Admin | Supervisor | Tienda
            superAdmin,
            paises,
            permisos,
            centros,
            selectedCentro,
            selectedPais,
            selectedCentroCodigo,
            selectedModo,
            selectedTipo,
            soloTiendas
        };

        res.json({
            ok: true,
            inicio,
            user: {
                nombre: user.Nombre,
                rol: esAdmin ? 'Admin' : user.Rol,
                permisos,
                centros,
                selectedCentro,
                selectedPais,
                selectedCentroCodigo,
                selectedModo
            }
        });
    } catch (err) {
        console.error('POST /api/auth/login error:', err);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
    req.session.destroy(() => {
        res.json({ ok: true });
    });
});

// POST /api/auth/select-centro
router.post('/select-centro', async (req, res) => {
    if (!req.session || !req.session.user) {
        return res.status(401).json({ error: 'No autenticado' });
    }
    const { idCentro } = req.body;
    if (!idCentro) {
        return res.status(400).json({ error: 'idCentro requerido' });
    }

    const user = req.session.user;

    // Validate user has access to this centro
    // Solo el SuperAdmin elige cualquier centro; el Admin, los de sus países (su lista de centros).
    if (!user.superAdmin && user.centros && !user.centros.includes(idCentro)) {
        return res.status(403).json({ error: 'No tienes acceso a este centro' });
    }

    try {
        const pool = getPool();
        const centroInfo = await pool.request()
            .input('idCentro', sql.Int, idCentro)
            .query(`SELECT ID_Centro, Nombre, Pais, Codigo, Modo FROM CentroDistribucion WHERE ID_Centro = @idCentro`);

        if (centroInfo.recordset.length === 0) {
            return res.status(404).json({ error: 'Centro no encontrado' });
        }

        const centro = centroInfo.recordset[0];
        req.session.user.selectedCentro = centro.ID_Centro;
        req.session.user.selectedPais = centro.Pais || 'GT';
        req.session.user.selectedCentroNombre = centro.Nombre;
        req.session.user.selectedCentroCodigo = centro.Codigo || null;
        // Modo por centro; fallback al modo histórico por país
        req.session.user.selectedModo = centro.Modo
            || (esOrderMode(centro.Pais) ? 'order' : 'product');
        const tipo = (await tiposDeCentros(pool, [centro.ID_Centro]))[centro.ID_Centro] || 'CEDI';
        req.session.user.selectedTipo = tipo;

        res.json({
            ok: true,
            inicio: '/dashboard',
            centro: {
                id: centro.ID_Centro,
                nombre: centro.Nombre,
                pais: centro.Pais,
                tipo
            }
        });
    } catch (err) {
        console.error('POST /api/auth/select-centro error:', err);
        res.status(500).json({ error: 'Error interno' });
    }
});

// GET /api/auth/me
router.get('/me', (req, res) => {
    if (!req.session || !req.session.user) {
        return res.status(401).json({ error: 'No autenticado' });
    }
    res.json(req.session.user);
});

// GET /api/auth/setup - Bootstrap first admin (only works if no users exist)
router.get('/setup', async (req, res) => {
    try {
        const pool = getPool();
        const check = await pool.request().query(`SELECT COUNT(*) AS total FROM Usuario`);
        if (check.recordset[0].total > 0) {
            return res.status(400).json({ error: 'Ya existen usuarios. Setup no disponible.' });
        }

        const hash = await bcrypt.hash('admin123', 10);
        await pool.request()
            .input('nombre', sql.NVarChar, 'Administrador')
            .input('usuario', sql.NVarChar, 'admin')
            .input('hash', sql.NVarChar, hash)
            .query(`
                INSERT INTO Usuario (NombreUsuario, Nombre, PasswordHash, Rol, Activo, FechaCreacion)
                VALUES (@usuario, @nombre, @hash, 'Admin', 1, GETDATE())
            `);

        res.json({ ok: true, message: 'Admin creado: usuario=admin, password=admin123' });
    } catch (err) {
        console.error('GET /api/auth/setup error:', err);
        res.status(500).json({ error: 'Error al crear admin inicial' });
    }
});

module.exports = router;
