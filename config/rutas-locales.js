// ============================================================
// Bodegas de Rutas Locales — las tiendas que entregan con ruta o flete local.
//
// Solo estas se pueden asignar a usuarios y consultar en el módulo (ni los Admin ven
// otras). Lista aprobada el 2026-12-08 a partir del listado de almacenes activos de
// SAP. Quedan fuera los centros que planifican en su propio módulo (138 HUB Escuintla,
// 01 CEDI Zona 5, 67 CEDI Toto), 08 Entrega Directa, exhibiciones, activos fijos e
// insumos. Para abrir una bodega nueva, agregar su código de SAP (OWHS.WhsCode) aquí.
// ============================================================
const BODEGAS_RUTAS_LOCALES = [
    '09',   // Chimaltenango
    '16',   // Roosevelt
    '22',   // Mazate
    '24',   // Huehuetenango
    '29',   // Camoja
    '31',   // San Marcos
    '35',   // Chiquimula
    '37',   // Quiché
    '39',   // Nebaj
    '41',   // Retalhuleu
    '43',   // Coatepeque
    '45',   // Petén San Benito
    '47',   // Cobán
    '51',   // Poptún
    '53',   // Jutiapa
    '55',   // Joyabaj
    '59',   // Puerto Barrios
    '65',   // Tactic
    '68',   // Sololá
    '70',   // Morales
    '75',   // Jalapa
    '134',  // Ferco Cuilco
];

module.exports = { BODEGAS_RUTAS_LOCALES };
