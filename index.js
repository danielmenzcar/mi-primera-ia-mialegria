// Servidor de "Mi Primera IA Mi Alegría".
// Guarda la clave de Claude, revisa quién entra y pone los topes de gasto. No guarda las preguntas ni las respuestas.
const DIA = 864e5;
const PRECIOS = { // dólares por millón de tokens: [entrada, salida]
  'claude-haiku-5-5': [0.10, 0.50],
  'claude-sonnet-5-5': [2, 10],
};
const MODELOS = { rapida: 'claude-haiku-5-5', fondo: 'claude-sonnet-5-5' };
const MAX_BYTES = 250_000;

class Alto extends Error { constructor(estado, codigo, texto) { super(texto); this.estado = estado; this.codigo = codigo; } }
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const huella = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const ALFA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 letras: sin sesgo al tomar 5 bits
const azar = n => [...crypto.getRandomValues(new Uint8Array(n))].map(x => ALFA[x & 31]).join('');
const limpia = c => String(c ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

let listo;
const tablas = db => listo ??= db.batch([
  'CREATE TABLE IF NOT EXISTS personas (id TEXT PRIMARY KEY, nombre TEXT NOT NULL, codigo TEXT NOT NULL UNIQUE, creada INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sesiones (token TEXT PRIMARY KEY, persona TEXT NOT NULL, vence INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS cuentas (clave TEXT PRIMARY KEY, n REAL NOT NULL, vence INTEGER NOT NULL)',
].map(q => db.prepare(q))).catch(e => { listo = null; throw e; });
const suma = (db, clave, n, vence) => db.prepare('INSERT INTO cuentas VALUES (?1, ?2, ?3) ON CONFLICT(clave) DO UPDATE SET n = n + ?2 RETURNING n').bind(clave, n, vence).first('n');
const cuanto = async (db, clave) => (await db.prepare('SELECT n FROM cuentas WHERE clave = ?').bind(clave).first('n')) || 0;
const claveMes = () => 'gasto|' + new Date().toISOString().slice(0, 7);
const claveDia = id => 'uso|' + id + '|' + new Date().toISOString().slice(0, 10);

async function entrar(p, env, req) {
  const db = env.DB, ahora = Date.now(), ip = await huella('ip|' + (req.headers.get('cf-connecting-ip') || '')), k = 'falla|' + ip.slice(0, 24) + '|' + Math.floor(ahora / 36e5);
  if (await cuanto(db, k) >= 10) throw new Alto(429, 'espera', 'Demasiados intentos. Espera una hora.');
  const c = limpia(p.codigo), duenio = limpia(env.CODIGO_DUENO);
  if (duenio.length < 16) throw new Alto(500, 'config', 'Falta poner CODIGO_DUENO de 16 letras o números, o más.');
  const h = await huella(c);
  const quien = h === await huella(duenio) ? { id: 'duenio', nombre: 'Dueño' } : await db.prepare('SELECT id, nombre FROM personas WHERE codigo = ?').bind(h).first();
  if (!quien) { await suma(db, k, 1, ahora + 2 * 36e5); throw new Alto(401, 'codigo', 'Ese código no es correcto.'); }
  const token = azar(40);
  await db.batch([
    db.prepare('INSERT INTO sesiones VALUES (?, ?, ?)').bind(await huella(token), quien.id, ahora + 7 * DIA),
    db.prepare('DELETE FROM sesiones WHERE vence < ?').bind(ahora),
    db.prepare('DELETE FROM cuentas WHERE vence < ?').bind(ahora),
  ]);
  return { token, nombre: quien.nombre, duenio: quien.id === 'duenio' };
}

async function sesion(env, req) {
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  const s = t && await env.DB.prepare('SELECT s.persona, p.nombre FROM sesiones s LEFT JOIN personas p ON p.id = s.persona WHERE s.token = ? AND s.vence > ?').bind(await huella(t), Date.now()).first();
  if (!s || (s.persona !== 'duenio' && !s.nombre)) throw new Alto(401, 'sesion', 'Tu sesión se cerró. Entra otra vez con tu código.');
  return { id: s.persona, nombre: s.nombre || 'Dueño', duenio: s.persona === 'duenio' };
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
  return { contenido: d.content || [], fin: d.stop_reason };
}

async function personas(p, env, yo) {
  if (!yo.duenio) throw new Alto(403, 'permiso', 'Solo el dueño puede hacer esto.');
  const db = env.DB; let codigo;
  if (p.accion === 'crear') {
    const nombre = String(p.nombre ?? '').trim().slice(0, 60); if (!nombre) throw new Alto(400, 'nombre', 'Escribe el nombre.');
    codigo = azar(16).match(/.{4}/g).join('-');
    await db.prepare('INSERT INTO personas VALUES (?, ?, ?, ?)').bind(azar(12), nombre, await huella(limpia(codigo)), Date.now()).run();
  } else if (p.accion === 'quitar') {
    await db.batch([db.prepare('DELETE FROM personas WHERE id = ?').bind(String(p.id)), db.prepare('DELETE FROM sesiones WHERE persona = ?').bind(String(p.id))]);
  }
  const { results } = await db.prepare('SELECT id, nombre, creada FROM personas ORDER BY nombre').all();
  return { codigo, personas: results, gasto: +(await cuanto(db, claveMes())).toFixed(4), tope: Number(env.TOPE_USD_MES) || 10 };
}

export default {
  async fetch(req, env) {
    const de = req.headers.get('origin') || '', ok = String(env.ORIGENES || '').split(',').map(x => x.trim()).includes(de);
    const h = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'Origin', 'x-content-type-options': 'nosniff', ...(ok ? { 'access-control-allow-origin': de, 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'POST', 'access-control-max-age': '86400' } : {}) };
    const da = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: h });
    if (req.method === 'OPTIONS') return new Response(null, { status: ok ? 204 : 403, headers: h });
    const ruta = new URL(req.url).pathname;
    if (req.method === 'GET' && ruta === '/') return da({ servidor: 'Mi Primera IA Mi Alegría', clave: !!env.ANTHROPIC_API_KEY, codigo: limpia(env.CODIGO_DUENO).length >= 16, base: !!env.DB });
    if (req.method !== 'POST') return da({ error: 'No existe.' }, 404);
    if (!ok) return da({ error: 'Esta página no tiene permiso.' }, 403);
    try {
      const t = await req.text(); if (t.length > MAX_BYTES) throw new Alto(413, 'largo', 'La plática ya es muy larga. Empieza una nueva.');
      let p; try { p = JSON.parse(t); } catch { throw new Alto(400, 'pedido', 'El pedido no se entiende.'); }
      if (!p || typeof p !== 'object') throw new Alto(400, 'pedido', 'El pedido no se entiende.');
      await tablas(env.DB);
      if (ruta === '/entrar') return da(await entrar(p, env, req));
      const yo = await sesion(env, req);
      if (ruta === '/preguntar') return da(await preguntar(p, env, yo));
      if (ruta === '/personas') return da(await personas(p, env, yo));
      if (ruta === '/salir') { await env.DB.prepare('DELETE FROM sesiones WHERE token = ?').bind(await huella(req.headers.get('authorization').replace(/^Bearer /, ''))).run(); return da({}); }
      return da({ error: 'No existe.' }, 404);
    } catch (e) {
      if (e instanceof Alto) return da({ error: e.message, codigo: e.codigo }, e.estado);
      console.error(e); return da({ error: 'El servidor falló. Intenta otra vez.', codigo: 'servidor' }, 500);
    }
  },
};
