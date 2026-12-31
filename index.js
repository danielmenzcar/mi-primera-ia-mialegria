// Servidor del Portal de ventas Mi Alegría.
// Guarda las cuentas y las ventas, entrega el portal solo a quien inició sesión y le pregunta a Claude. No guarda las preguntas ni las respuestas.
// El portal también vive en la base: aquí no hay ventas ni reportes.
const DIA = 864e5;
const PRECIOS = { // dólares por millón de tokens: [entrada, salida]
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-sonnet-5-5': [2, 10],
};
const MODELOS = { rapida: 'claude-haiku-5-5', fondo: 'claude-sonnet-5-5' };
const MAX_BYTES = 900_000;

class Alto extends Error { constructor(estado, codigo, texto) { super(texto); this.estado = estado; this.codigo = codigo; } }
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const huella = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const ALFA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letras: sin sesgo al tomar 5 bits
const azar = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => ALFA[x & 31]).join('');
const limpia = c => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

let listo;
const tablas = db => listo ??= db.batch([
  // clave: huella de lo que manda el navegador, que ya viene de 600,000 vueltas de PBKDF2. La contraseña nunca llega aquí.
  'CREATE TABLE IF NOT EXISTS usuarios (usuario TEXT PRIMARY KEY, nombre TEXT NOT NULL, rol TEXT NOT NULL, clave TEXT NOT NULL, activa INTEGER NOT NULL, temporal INTEGER NOT NULL)', // temporal: 0, o la fecha en que vence
  'CREATE TABLE IF NOT EXISTS nube (col TEXT NOT NULL, id TEXT NOT NULL, fecha TEXT NOT NULL, meta TEXT NOT NULL, gz TEXT, ligero TEXT, PRIMARY KEY (col, id))',
  'CREATE TABLE IF NOT EXISTS sesiones (token TEXT PRIMARY KEY, persona TEXT NOT NULL, vence INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS cuentas (clave TEXT PRIMARY KEY, n REAL NOT NULL, vence INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS llaves (id TEXT PRIMARY KEY, huella TEXT NOT NULL, creada TEXT NOT NULL, usada TEXT)',
].map(q => db.prepare(q))).catch(e => { listo = null; throw e; });
const suma = (db, clave, n, vence) => db.prepare('INSERT INTO cuentas VALUES (?1, ?2, ?3) ON CONFLICT(clave) DO UPDATE SET n = n + ?2 RETURNING n').bind(clave, n, vence).first('n');
const cuanto = async (db, clave) => (await db.prepare('SELECT n FROM cuentas WHERE clave = ?').bind(clave).first('n')) || 0;
// El mes y el día cambian a la medianoche de México.
const hoyMx = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const claveMes = () => 'gasto|' + hoyMx().slice(0, 7);
const claveDia = id => 'uso|' + id + '|' + hoyMx();

const ADMIN = 'Administrador', ROLES = [ADMIN, 'Trabajador'];
const usuarioDe = u => { u = String(u ?? '').trim().toLowerCase(); if (!/^[a-z0-9._-]{3,30}$/.test(u)) throw new Alto(400, 'usuario', 'El usuario lleva de 3 a 30 letras o números, sin espacios ni acentos.'); return u; };
const claveDe = async (u, c) => { if (!/^[0-9a-f]{64}$/.test(c)) throw new Alto(400, 'pedido', 'El pedido no se entiende.'); return huella('clave|' + u + '|' + c); };
const nombreDe = n => { n = String(n ?? '').trim().slice(0, 60); if (!n) throw new Alto(400, 'nombre', 'Escribe el nombre.'); return n; };
const soloAdmin = yo => { if (yo.rol !== ADMIN) throw new Alto(403, 'permiso', 'Solo un administrador puede hacer esto.'); };

// Máximo 10 intentos fallidos por hora desde una conexión y 20 contra una misma cuenta.
async function frena(db, req, u) {
  const ahora = Date.now(), h = Math.floor(ahora / 36e5), ip = (await huella('ip|' + (req.headers.get('cf-connecting-ip') || ''))).slice(0, 24);
  const k1 = 'falla|' + ip + '|' + h, k2 = 'fallau|' + u + '|' + h;
  if (await cuanto(db, k1) >= 10 || await cuanto(db, k2) >= 20) throw new Alto(429, 'espera', 'Demasiados intentos. Espera una hora.');
  return async () => { await suma(db, k1, 1, ahora + 2 * 36e5); await suma(db, k2, 1, ahora + 2 * 36e5); };
}
async function abre(db, q) {
  const token = azar(40), ahora = Date.now(), vence = ahora + 7 * DIA;
  await db.batch([
    db.prepare('INSERT INTO sesiones VALUES (?, ?, ?)').bind(await huella(token), q.usuario, vence),
    db.prepare('DELETE FROM sesiones WHERE vence < ?').bind(ahora),
    db.prepare('DELETE FROM cuentas WHERE vence < ?').bind(ahora),
  ]);
  return { token, usuario: q.usuario, nombre: q.nombre, rol: q.rol, vence, cambiar: q.temporal > 0 };
}
async function entrar(p, env, req) {
  const db = env.DB, u = String(p.usuario ?? '').trim().toLowerCase().slice(0, 30), falla = await frena(db, req, u);
  const q = await db.prepare('SELECT * FROM usuarios WHERE usuario = ?').bind(u).first(), c = /^[0-9a-f]{64}$/.test(p.clave) ? await claveDe(u, p.clave) : '';
  if (!q || !c || q.clave !== c) { await falla(); throw new Alto(401, 'clave', 'El usuario o la contraseña no coinciden.'); }
  if (!q.activa) throw new Alto(403, 'inactiva', 'Esta cuenta está desactivada. Pide ayuda a un administrador.');
  if (q.temporal && q.temporal < Date.now()) throw new Alto(403, 'vencida', 'Tu contraseña temporal ya venció. Pide otra a un administrador.');
  return abre(db, q);
}
// El dueño crea su cuenta, o recupera su contraseña, con CODIGO_DUENO.
async function activar(p, env, req) {
  const db = env.DB, falla = await frena(db, req, '*codigo'), duenio = limpia(env.CODIGO_DUENO);
  if (duenio.length < 16) throw new Alto(500, 'config', 'Falta poner CODIGO_DUENO de 16 letras o números, o más.');
  if (await huella(limpia(p.codigo)) !== await huella(duenio)) { await falla(); throw new Alto(401, 'codigo', 'Ese código no es correcto.'); }
  const u = usuarioDe(p.usuario), q = { usuario: u, nombre: nombreDe(p.nombre), rol: ADMIN, temporal: 0 }, c = await claveDe(u, p.clave);
  await db.batch([
    db.prepare('INSERT INTO usuarios VALUES (?1, ?2, ?3, ?4, 1, 0) ON CONFLICT(usuario) DO UPDATE SET nombre = ?2, rol = ?3, clave = ?4, activa = 1, temporal = 0').bind(u, q.nombre, ADMIN, c),
    db.prepare('DELETE FROM sesiones WHERE persona = ?').bind(u),
  ]);
  return abre(db, q);
}
async function sesion(env, req) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const q = t && await env.DB.prepare('SELECT u.usuario, u.nombre, u.rol, u.temporal, s.vence FROM sesiones s JOIN usuarios u ON u.usuario = s.persona WHERE s.token = ? AND s.vence > ? AND u.activa = 1').bind(await huella(t), Date.now()).first();
  if (!q) throw new Alto(401, 'sesion', 'Tu sesión se cerró. Entra otra vez.');
  return { id: q.usuario, ...q };
}
async function cambiar(p, env, yo) {
  const c = await claveDe(yo.usuario, p.clave), db = env.DB;
  if (c === await db.prepare('SELECT clave FROM usuarios WHERE usuario = ?').bind(yo.usuario).first('clave')) throw new Alto(400, 'igual', 'Elige una contraseña distinta a la que te dieron.');
  await db.batch([db.prepare('UPDATE usuarios SET clave = ?, temporal = 0 WHERE usuario = ?').bind(c, yo.usuario), db.prepare('DELETE FROM sesiones WHERE persona = ?').bind(yo.usuario)]);
  return abre(db, { ...yo, temporal: 0 });
}
async function usuarios(p, env, yo) {
  soloAdmin(yo); const db = env.DB;
  if (p.accion && p.accion !== 'lista') {
    const u = usuarioDe(p.usuario), hay = await db.prepare('SELECT usuario FROM usuarios WHERE usuario = ?').bind(u).first(), sale = db.prepare('DELETE FROM sesiones WHERE persona = ?').bind(u);
    if (u === yo.usuario) throw new Alto(400, 'tuya', 'No puedes cambiar tu propia cuenta desde aquí.');
    if (p.accion === 'crear') {
      if (hay) throw new Alto(400, 'existe', 'Ese usuario ya existe. Prueba con otro.');
      if (!ROLES.includes(p.rol)) throw new Alto(400, 'rol', 'Elige el tipo de cuenta.');
      await db.prepare('INSERT INTO usuarios VALUES (?, ?, ?, ?, 1, ?)').bind(u, nombreDe(p.nombre), p.rol, await claveDe(u, p.clave), Date.now() + 7 * DIA).run();
    } else if (!hay) throw new Alto(404, 'falta', 'Esa cuenta ya no existe.');
    else if (p.accion === 'clave') await db.batch([db.prepare('UPDATE usuarios SET clave = ?, temporal = ? WHERE usuario = ?').bind(await claveDe(u, p.clave), Date.now() + 7 * DIA, u), sale]);
    else if (p.accion === 'activa') await db.batch([db.prepare('UPDATE usuarios SET activa = ? WHERE usuario = ?').bind(p.activa ? 1 : 0, u), sale]);
    else if (p.accion === 'borrar') await db.batch([db.prepare('DELETE FROM usuarios WHERE usuario = ?').bind(u), sale]);
    else throw new Alto(400, 'pedido', 'El pedido no se entiende.');
  }
  const { results } = await db.prepare('SELECT usuario, nombre, rol, activa, temporal FROM usuarios ORDER BY nombre').all();
  return { usuarios: results, gasto: +(await cuanto(db, claveMes())).toFixed(4), tope: Number(env.TOPE_USD_MES) || 10 };
}

// Datos del portal. Todos leen las ventas; solo un administrador las cambia. Cualquiera deja opiniones, sugerencias y avisos, y solo un administrador los lee.
const COL = { app: ['admin', 'admin'], cargas: ['todos', 'admin'], meses: ['todos', 'admin'], ajustes: ['admin', 'admin'], opiniones: ['admin', 'todos'], sugerencias: ['admin', 'todos'], avisos: ['admin', 'todos'] };
async function nube(p, env, yo) {
  const db = env.DB, reg = COL[p.col]; if (!reg) throw new Alto(400, 'pedido', 'El pedido no se entiende.');
  const lee = p.op === 'lista' || p.op === 'trae', puede = reg[lee ? 0 : 1] === 'todos' || yo.rol === ADMIN || (lee && p.op === 'trae' && !p.ids && p.col === 'ajustes' && (['historico', 'metas', 'robot'].includes(p.id) || /^devoluciones-[a-z-]+$/.test(p.id)));
  if (!puede || (p.op === 'borra' && yo.rol !== ADMIN)) throw new Alto(403, 'permiso', 'Tu cuenta no tiene permiso para esto.');
  if (p.op === 'lista') return { docs: (await db.prepare('SELECT id, fecha, meta FROM nube WHERE col = ? AND fecha >= ? ORDER BY fecha DESC LIMIT 5000').bind(p.col, String(p.desde || '')).all()).results };
  if (p.op === 'trae') {
    const ids = (Array.isArray(p.ids) ? p.ids : [p.id]).slice(0, 40).map(String), c = p.ligero ? 'COALESCE(ligero, gz)' : 'gz';
    return { docs: (await db.prepare(`SELECT id, meta, ${c} AS gz FROM nube WHERE col = ? AND id IN (${ids.map(() => '?').join()})`).bind(p.col, ...ids).all()).results };
  }
  const id = String(p.id ?? ''); if (!/^[\w.@-]{1,120}$/.test(id)) throw new Alto(400, 'pedido', 'El pedido no se entiende.');
  if (p.op === 'borra') { await db.prepare('DELETE FROM nube WHERE col = ? AND id = ?').bind(p.col, id).run(); return {}; }
  if (p.op !== 'pon' || typeof p.meta !== 'string') throw new Alto(400, 'pedido', 'El pedido no se entiende.');
  if (yo.rol !== ADMIN) {
    if (p.meta.length > 6000 || p.gz) throw new Alto(413, 'largo', 'Es demasiado largo.');
    if (await suma(db, 'deja|' + yo.usuario + '|' + Math.floor(Date.now() / DIA), 1, Date.now() + 2 * DIA) > 60) throw new Alto(429, 'dia', 'Llegaste al límite de hoy.');
    if (await db.prepare('SELECT 1 AS x FROM nube WHERE col = ? AND id = ?').bind(p.col, id).first() && p.col !== 'avisos') throw new Alto(403, 'permiso', 'Eso ya existe.');
  }
  await db.prepare('INSERT INTO nube VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(col, id) DO UPDATE SET fecha = ?3, meta = ?4, gz = ?5, ligero = ?6').bind(p.col, id, String(p.fecha || ''), p.meta, p.gz ? String(p.gz) : null, p.ligero ? String(p.ligero) : null).run();
  return {};
}

// El robot de la oficina deja las ventas con una llave aparte. Con ella no se puede leer, borrar ni entrar al portal.
async function llave(p, env, yo) {
  soloAdmin(yo); const db = env.DB;
  if (p.accion === 'crear') {
    const k = azar(40);
    await db.prepare("INSERT INTO llaves VALUES ('robot', ?1, ?2, NULL) ON CONFLICT(id) DO UPDATE SET huella = ?1, creada = ?2, usada = NULL").bind(await huella('robot|' + k), new Date().toISOString()).run();
    return { llave: k };
  }
  if (p.accion === 'borrar') await db.prepare("DELETE FROM llaves WHERE id = 'robot'").run();
  const q = await db.prepare("SELECT creada, usada FROM llaves WHERE id = 'robot'").first();
  return { hay: !!q, creada: q?.creada || null, usada: q?.usada || null };
}
const CADENAS = { sears: 'Sears', sanborns: 'Sanborns', 'la-comer': 'La Comer', liverpool: 'Liverpool', soriana: 'Soriana', chedraui: 'Chedraui', walmart: 'Walmart', juguetron: 'Juguetron', 'palacio-de-hierro': 'Palacio de Hierro' };
const zip = t => typeof t === 'string' && t.length > 20 && /^H4sI[A-Za-z0-9+/]+=*$/.test(t);
async function robot(p, env, req) {
  const db = env.DB, falla = await frena(db, req, '*robot'), k = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const q = await db.prepare("SELECT huella FROM llaves WHERE id = 'robot'").first();
  if (!q || !/^[A-Z2-9]{40}$/.test(k) || q.huella !== await huella('robot|' + k)) { await falla(); throw new Alto(401, 'llave', 'La llave del robot no sirve. Crea otra en el portal.'); }
  const ya = new Date().toISOString(), usa = db.prepare("UPDATE llaves SET usada = ? WHERE id = 'robot'").bind(ya), mal = t => { throw new Alto(400, 'pedido', t); };
  if (p.op === 'prueba') { await usa.run(); return { ok: true }; }
  if (p.op === 'estado') {
    if (!Array.isArray(p.cadenas) || p.cadenas.length > 12) mal('El estado no se entiende.');
    const L = p.cadenas.map(c => ({ cadena: CADENAS[c.id] || mal('Cadena desconocida.'), estado: String(c.estado || '').slice(0, 20), texto: String(c.texto || '').slice(0, 200), hasta: /^\d{4}-\d\d-\d\d$/.test(c.hasta) ? c.hasta : '' }));
    await db.batch([usa, db.prepare("INSERT INTO nube VALUES ('ajustes', 'robot', '', ?1, NULL, NULL) ON CONFLICT(col, id) DO UPDATE SET meta = ?1").bind(JSON.stringify({ d: { cuando: ya, cadenas: L } }))]);
    return { ok: true };
  }
  if (p.op === 'devoluciones') { // la lista completa de una cadena: pendientes y las que ya salieron
    const cadena = Object.hasOwn(CADENAS, p.id) ? CADENAS[p.id] : mal('Cadena desconocida.'), T = (v, n = 80) => String(v ?? '').slice(0, n), N = v => Number.isFinite(v) ? Math.round(v * 100) / 100 : mal('Una devolución trae un número que no se entiende.'), F = v => /^\d{4}-\d\d-\d\d$/.test(v) ? v : mal('Una devolución trae otra fecha.');
    F(p.al); if (!Array.isArray(p.filas) || p.filas.length > 3000) mal('Las devoluciones no se entienden.');
    const L = p.filas.map(x => ({ folio: /^[\w-]{1,30}$/.test(x.folio) ? x.folio : mal('Falta un folio.'), tienda: T(x.tienda), fecha: F(x.fecha), total: N(x.total), visto: x.visto ? F(x.visto) : '', salio: x.salio ? F(x.salio) : '', art: Array.isArray(x.art) ? x.art.slice(0, 300).map(a => ({ clave: T(a.clave, 30), sku: T(a.sku, 30), producto: T(a.producto), piezas: N(a.piezas), total: N(a.total) })) : null }));
    const j = JSON.stringify(L); if (j.length > 1500000) mal('Son demasiadas devoluciones.');
    await db.batch([usa, db.prepare("INSERT INTO nube VALUES ('ajustes', ?1, '', ?2, NULL, NULL) ON CONFLICT(col, id) DO UPDATE SET meta = ?2").bind('devoluciones-' + p.id, JSON.stringify({ d: { cadena, al: p.al, subido: ya, json: j } }))]);
    return { ok: true, folios: L.length };
  }
  if (p.op === 'mes') { // un mes de antes: `res` es el resumen por tienda y por juguete, que abre el portal; `det`, los dos juntos, solo se guarda
    const cadena = Object.hasOwn(CADENAS, p.id) ? CADENAS[p.id] : mal('Cadena desconocida.'), F = v => /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v + 'T00:00:00Z'));
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(p.mes) || p.mes < '2020-01' || !F(p.ini) || !F(p.fin) || p.ini > p.fin || p.ini.slice(0, 7) !== p.mes || p.fin.slice(0, 7) !== p.mes || Date.parse(p.fin + 'T00:00:00Z') > Date.now()) mal('El mes no se entiende.');
    if (!zip(p.res) || (p.det && !zip(p.det)) || ![p.filas, p.piezas, p.importe].every(Number.isFinite) || p.filas < 1) mal('El mes llegó incompleto.');
    const m = JSON.stringify({ d: { cadena, mes: p.mes, ini: p.ini, fin: p.fin, filas: p.filas, piezas: p.piezas, importe: p.importe, subido: ya, por: 'robot' } });
    await db.batch([usa, db.prepare("INSERT INTO nube VALUES ('meses', ?1, ?2, ?3, ?4, ?5) ON CONFLICT(col, id) DO UPDATE SET fecha = ?2, meta = ?3, gz = ?4, ligero = ?5").bind(`${p.id}_${p.mes}`, p.ini, m, p.res, p.det || null)]);
    return { ok: true };
  }
  if (p.op !== 'dia') mal('El pedido no se entiende.');
  const cadena = Object.hasOwn(CADENAS, p.id) ? CADENAS[p.id] : mal('Cadena desconocida.'), t = Date.parse(p.fecha + 'T00:00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(p.fecha) || !(t <= Date.now()) || t < Date.now() - 60 * DIA) mal('La fecha está fuera de los últimos 60 días.');
  if (!Array.isArray(p.partes) || !p.partes.length || p.partes.length > 40) mal('Faltan las partes del día.');
  const n = p.partes.length, id = i => `${p.id}_${p.fecha}_${i}`;
  await db.batch([usa, ...p.partes.map((x, i) => {
    if (!zip(x.gz) || !zip(x.ligero) || ![x.filas, x.piezas, x.importe, x.l].every(Number.isFinite) || x.filas < 1 || x.filas > 1500) mal('Una parte del día no se entiende.');
    const m = JSON.stringify({ d: { cadena, fecha: p.fecha, parte: i + 1, partes: n, filas: x.filas, piezas: x.piezas, importe: x.importe, subido: ya, por: 'robot' }, l: x.l });
    return db.prepare('INSERT INTO nube VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(col, id) DO UPDATE SET fecha = ?3, meta = ?4, gz = ?5, ligero = ?6').bind('cargas', id(i + 1), p.fecha, m, x.gz, x.ligero);
  }), db.prepare("DELETE FROM nube WHERE col = 'cargas' AND id LIKE ?1 AND CAST(substr(id, ?2) AS INTEGER) > ?3").bind(`${p.id}_${p.fecha}_%`, p.id.length + 13, n)]);
  return { ok: true, partes: n };
}

// Cuánto queda del tope del mes (lo comparten todas las cuentas) y cuántas preguntas le quedan hoy a esta persona.
async function credito(env, yo) {
  const tope = Number(env.TOPE_USD_MES) || 10, dia = Number(env.CONSULTAS_DIA) || 150;
  const [a, m] = hoyMx().split('-').map(Number), renueva = m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
  return { renueva, queda: +Math.max(0, tope - await cuanto(env.DB, claveMes())).toFixed(2), tope, hoy: Math.max(0, dia - await cuanto(env.DB, claveDia(yo.id))), dia };
}

async function preguntar(p, env, yo) {
  const modelo = MODELOS[p.modo] || MODELOS.rapida, [pe, ps] = PRECIOS[modelo], db = env.DB;
  if (!env.ANTHROPIC_API_KEY) throw new Alto(500, 'config', 'Falta poner la clave de Claude en el servidor.');
  if (typeof p.sistema !== 'string' || !Array.isArray(p.mensajes) || !p.mensajes.length || p.mensajes.length > 60 || !Array.isArray(p.herramientas) || p.herramientas.length > 25) throw new Alto(400, 'pedido', 'La pregunta llegó incompleta.');
  if (await cuanto(db, claveMes()) >= (Number(env.TOPE_USD_MES) || 10)) throw new Alto(429, 'tope', 'Se llegó al tope de gasto del mes. El dueño lo puede subir.');
  if (await suma(db, claveDia(yo.id), 1, Date.now() + 2 * DIA) > (Number(env.CONSULTAS_DIA) || 150)) throw new Alto(429, 'dia', 'Llegaste al límite de hoy. Mañana puedes seguir.');
  const r = await fetch((env.API_URL || 'https://api.anthropic.com') + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: modelo, max_tokens: 4000,
      system: [{ type: 'text', text: p.sistema, cache_control: { type: 'ephemeral' } }],
      tools: p.herramientas, messages: p.mensajes,
      ...(p.ultima ? { tool_choice: { type: 'none' } } : {}),
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error('Claude', r.status, d?.error?.type, d?.error?.message);
    if (r.status === 429 || r.status === 529) throw new Alto(429, 'ocupado', 'Hay muchas preguntas en este momento. Intenta en un minuto.');
    if (r.status === 401 || r.status === 403) throw new Alto(502, 'clave', 'Claude no aceptó la clave del servidor. Avísale al dueño.');
    if (r.status === 402 || /credit|billing/i.test(d?.error?.message || '')) throw new Alto(502, 'saldo', 'Se acabó el saldo de la API. Avísale al dueño.');
    throw new Alto(502, 'claude', 'Claude no pudo contestar. Intenta otra vez.');
  }
  const u = d.usage || {}, costo = ((u.input_tokens || 0) * pe + (u.cache_creation_input_tokens || 0) * pe * 1.25 + (u.cache_read_input_tokens || 0) * pe * .1 + (u.output_tokens || 0) * ps) / 1e6;
  await suma(db, claveMes(), costo, Date.now() + 70 * DIA);
  return { contenido: d.content || [], fin: d.stop_reason, credito: await credito(env, yo) };
}

export default {
  async fetch(req, env) {
    const de = req.headers.get('origin') || '', ok = String(env.ORIGENES || '').split(',').map(x => x.trim()).includes(de);
    const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'Origin', 'x-content-type-options': 'nosniff', ...(ok ? { 'access-control-allow-origin': de, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST', 'access-control-max-age': '86400' } : {}) };
    const da = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: h });
    if (req.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: h });
    const ruta = new URL(req.url).pathname;
    if (req.method === 'GET' && ruta === '/') return da({ servidor: 'Portal de ventas Mi Alegría', version: 8, clave: !!env.ANTHROPIC_API_KEY, codigo: limpia(env.CODIGO_DUENO).length >= 16, base: !!env.DB });
    if (req.method !== 'POST') return da({ error: 'No existe.' }, 404);
    if (!ok && !(ruta === '/robot' && !de)) return da({ error: 'Esta página no tiene permiso.' }, 403);
    try {
      const t = await req.text(); if (t.length > MAX_BYTES) throw new Alto(413, 'largo', 'La plática ya es muy larga. Empieza una nueva.');
      let p; try { p = JSON.parse(t); } catch { throw new Alto(400, 'pedido', 'El pedido no se entiende.'); }
      if (!p || typeof p !== 'object') throw new Alto(400, 'pedido', 'El pedido no se entiende.');
      await tablas(env.DB);
      if (ruta === '/entrar') return da(await entrar(p, env, req));
      if (ruta === '/activar') return da(await activar(p, env, req));
      if (ruta === '/robot') return da(await robot(p, env, req));
      const yo = await sesion(env, req);
      if (ruta === '/clave') return da(await cambiar(p, env, yo));
      if (yo.temporal && ruta !== '/salir') throw new Alto(403, 'cambiar', 'Primero elige tu contraseña.');
      if (ruta === '/portal') {
        const gz = await env.DB.prepare("SELECT gz FROM nube WHERE col = 'app' AND id = 'portal'").first('gz');
        if (!gz) throw new Alto(404, 'sinportal', 'Falta cargar el portal.');
        return da({ gz });
      }
      if (ruta === '/yo') return da({ usuario: yo.usuario, nombre: yo.nombre, rol: yo.rol, vence: yo.vence });
      if (ruta === '/credito') return da(await credito(env, yo));
      if (ruta === '/nube') return da(await nube(p, env, yo));
      if (ruta === '/preguntar') return da(await preguntar(p, env, yo));
      if (ruta === '/usuarios') return da(await usuarios(p, env, yo));
      if (ruta === '/llave') return da(await llave(p, env, yo));
      if (ruta === '/salir') { await env.DB.prepare('DELETE FROM sesiones WHERE token = ?').bind(await huella(req.headers.get('authorization').replace(/^Bearer /, ''))).run(); return da({}); }
      return da({ error: 'No existe.' }, 404);
    } catch (e) {
      if (e instanceof Alto) return da({ error: e.message, codigo: e.codigo }, e.estado);
      console.error(e); return da({ error: 'El servidor falló. Intenta otra vez.', codigo: 'servidor' }, 500);
    }
  },
};
