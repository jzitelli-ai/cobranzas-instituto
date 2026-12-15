const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));
// Año de trabajo de cada pedido (ver bloque "Años" más arriba)
app.use('/api', (req, res, next) => {
  let a = parseInt(req.headers['x-anio'] || req.query.anio, 10);
  if (!a) a = _anioDefault;
  if (!aniosConocidos.has(a)) return res.status(400).json({ ok: false, error: 'El año ' + a + ' no está abierto' });
  ctxAnio.run({ anio: a, schema: schemaDeAnio(a) }, next);
});

// MODO DEMO — debe estar antes de todo
const DEMO_MODE = process.env.DEMO_MODE === 'true';
const DEMO_MAX_ALUMNOS = 5;
const DB_SCHEMA = DEMO_MODE ? 'demo' : 'public';
if (DEMO_MODE) console.log('🎯 MODO DEMO ACTIVO — schema: demo, máximo 5 alumnos');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

// ───────── Años ─────────
// Cada año de trabajo vive en su propio "schema" de la misma base: 2026 es el schema original
// ("public", sin tocar) y cada año nuevo es "anio_AAAA" con las mismas tablas. Cada pedido
// declara el año con el encabezado X-Anio (o ?anio=) y todas las consultas trabajan sobre ese
// año sin tener que reescribirlas. La tabla "anios" (siempre en public) lista los años abiertos.
const { AsyncLocalStorage } = require('async_hooks');
const ctxAnio = new AsyncLocalStorage();
const ANIO_BASE = 2026;
let _anioDefault = ANIO_BASE;
const aniosConocidos = new Set([ANIO_BASE]);
function schemaDeAnio(a) { return a === ANIO_BASE ? 'public' : 'anio_' + parseInt(a); }
function ANIO() { const st = ctxAnio.getStore(); return st ? st.anio : _anioDefault; }
function enAnio(anio, fn) { return ctxAnio.run({ anio, schema: schemaDeAnio(anio) }, fn); }
// Mes (0-11) "actual" respecto del año que se está viendo: un año ya cerrado está vencido entero,
// y uno futuro todavía no empezó.
function mesDelAnio(d) {
  const hoy = d || new Date(); const a = ANIO(); const y = hoy.getFullYear();
  return a < y ? 11 : (a > y ? -1 : hoy.getMonth());
}

let _vigCache = null; // precios por vigencia (aranceles + aranceles_precios), compartido por todo el reporte
async function q(sql, params = []) {
  if (_vigCache && /^\s*(INSERT|UPDATE|DELETE)/i.test(sql) && /aranceles/i.test(sql)) _vigCache = null;
  const client = await pool.connect();
  try {
    const st = ctxAnio.getStore();
    const schema = DEMO_MODE ? 'demo' : (st ? st.schema : schemaDeAnio(_anioDefault));
    if (client.__sp !== schema) {
      await client.query('SET search_path TO ' + schema + (schema === 'public' ? '' : ', public'));
      client.__sp = schema;
    }
    const res = await client.query(sql, params);
    return res.rows;
  } finally { client.release(); }
}
async function q1(sql, params = []) { const rows = await q(sql, params); return rows[0] || null; }

const MESES_TODO_EL_MES = [1, 5];

// Fechas de vencimiento bonificado por cuota (dia/mes) — se pueden editar desde el panel admin
const VENCIMIENTOS_DEFAULT = [
  '31/03/2026', // C1
  '09/04/2026', // C2
  '11/05/2026', // C3
  '10/06/2026', // C4
  '30/07/2026', // C5
  '10/08/2026', // C6
  '10/09/2026', // C7
  '08/10/2026', // C8
  '10/11/2026', // C9
  '10/12/2026', // C10
];

async function getVencimientos() {
  const row = await q1("SELECT valor FROM config WHERE clave='vencimientos_bonif'");
  if (row) { try { return JSON.parse(row.valor); } catch(e) {} }
  return VENCIMIENTOS_DEFAULT.map(v => v.replace('/2026', '/' + ANIO()));
}

async function getMoraPorcentaje() {
  const row = await q1("SELECT valor FROM config WHERE clave='mora_porcentaje'");
  return row ? parseFloat(row.valor) || 0 : 0;
}
const MESES_NOMBRE_ALL = ['Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
const MESES_IDX = [2,3,4,5,6,7,8,9,10,11];

async function getPrecioConVenc(alumno, numCuota, fechaPago, vencimientos) {
  // fechaPago: 'dd/mm/yyyy' o 'yyyy-mm-dd'
  if (MESES_TODO_EL_MES.includes(numCuota)) return parseFloat(alumno.precio_bonificado);
  const venc = vencimientos[numCuota - 1];
  if (!venc || !fechaPago) return parseFloat(alumno.precio_normal);
  // Parsear fecha de pago — usar solo año/mes/dia sin hora para evitar problemas de timezone
  let dp;
  if (String(fechaPago).includes('/')) {
    const [d,m,y] = String(fechaPago).split('/');
    dp = new Date(parseInt(y), parseInt(m)-1, parseInt(d), 12, 0, 0);
  } else {
    const parts = String(fechaPago).split('-');
    dp = new Date(parseInt(parts[0]), parseInt(parts[1])-1, parseInt(parts[2]), 12, 0, 0);
  }
  // Parsear vencimiento — fijar hora al fin del dia para incluir el dia completo
  const [dv,mv,yv] = venc.split('/');
  const dVenc = new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23, 59, 59);
  const esBonif = dp <= dVenc;
  return esBonif ? parseFloat(alumno.precio_bonificado) : parseFloat(alumno.precio_normal);
}

function getPrecio(alumno, numCuota, dia, vencimientos) {
  if (MESES_TODO_EL_MES.includes(numCuota)) return parseFloat(alumno.precio_bonificado);
  // Si tenemos vencimientos, comparar la fecha de vencimiento de la cuota con hoy
  if (vencimientos && vencimientos[numCuota - 1]) {
    const venc = vencimientos[numCuota - 1];
    const [dv, mv, yv] = venc.split('/');
    const dVenc = new Date(parseInt(yv), parseInt(mv) - 1, parseInt(dv), 23, 59, 59);
    const hoy = new Date();
    return hoy <= dVenc ? parseFloat(alumno.precio_bonificado) : parseFloat(alumno.precio_normal);
  }
  // Fallback: usar día del mes
  const esBonif = dia <= 10;
  return esBonif ? parseFloat(alumno.precio_bonificado) : parseFloat(alumno.precio_normal);
}

// ¿Este año se bonifica la cuota 10? (config 'cuota10_activa'; por defecto sí). Se decide año por año.
const _c10Cache = {};
async function cuota10Activa() {
  const sch = (ctxAnio.getStore()||{}).schema || schemaDeAnio(_anioDefault);
  const c = _c10Cache[sch];
  if (c && Date.now() - c.t < 5000) return c.v;
  const row = await q1("SELECT valor FROM config WHERE clave='cuota10_activa'");
  const v = row ? row.valor !== '0' : true;
  _c10Cache[sch] = { t: Date.now(), v };
  return v;
}
app.get('/api/cuota10-config', async (req,res) => {
  res.json({ok:true, activa: await cuota10Activa(), anio: ANIO()});
});
app.post('/api/cuota10-config', async (req,res) => {
  const activa = !!(req.body && req.body.activa);
  await q("INSERT INTO config (clave,valor) VALUES ('cuota10_activa',$1) ON CONFLICT (clave) DO UPDATE SET valor=$1", [activa ? '1' : '0']);
  delete _c10Cache[(ctxAnio.getStore()||{}).schema || schemaDeAnio(_anioDefault)];
  res.json({ok:true, activa});
});

async function cuota10Gratis(alumnoId, alumno, cuotasPrec) {
  if (!(await cuota10Activa())) return false;
  const cuotas19 = cuotasPrec
    ? cuotasPrec.filter(c=>c.numero_cuota<=9)
    : await q('SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota<=9', [alumnoId]);
  if (cuotas19.length < 9) return false;
  return cuotas19.every(c => c.estado === 'pagada' && (MESES_TODO_EL_MES.includes(c.numero_cuota) || parseFloat(c.monto_pagado) <= parseFloat(alumno.precio_bonificado)));
}

// Devuelve una función fecha->{precio_normal,precio_bonificado} que consulta qué precio
// tenía este alumno en la vigencia que regía en esa fecha (no el precio actual). Así, un
// cambio de precio nuevo no reinterpreta retroactivamente cuotas de meses anteriores.
async function cargarVigencias() {
  const _sch = (ctxAnio.getStore()||{}).schema || schemaDeAnio(_anioDefault);
  if (_vigCache && _vigCache.schema === _sch && Date.now() - _vigCache.t < 10000) return _vigCache;
  const vigencias = await q('SELECT id,desde FROM aranceles ORDER BY desde ASC');
  const filas = vigencias.length ? await q('SELECT arancel_id,alumno_id,precio_normal,precio_bonificado FROM aranceles_precios') : [];
  const porClave = {};
  filas.forEach(r => { porClave[r.arancel_id + '_' + r.alumno_id] = { precio_normal: parseFloat(r.precio_normal)||0, precio_bonificado: parseFloat(r.precio_bonificado)||0 }; });
  _vigCache = { t: Date.now(), schema: _sch, vigencias, porClave };
  return _vigCache;
}

async function getPreciosPorFecha(alumnoId, alumnoFallback) {
  const fallback = { precio_normal: parseFloat(alumnoFallback.precio_normal)||0, precio_bonificado: parseFloat(alumnoFallback.precio_bonificado)||0 };
  const cache = await cargarVigencias();
  const vigencias = cache.vigencias;
  if (!vigencias.length) return () => fallback;
  const preciosPorVigencia = {};
  for (const v of vigencias) preciosPorVigencia[v.id] = cache.porClave[v.id + '_' + alumnoId] || null;
  function parseDesde(desdeStr) {
    // 'desde' se guarda como YYYY-MM-DD
    const s = String(desdeStr).slice(0,10);
    const [y,m,d] = s.split('-');
    return new Date(parseInt(y), parseInt(m)-1, parseInt(d));
  }
  return function(fechaStr) {
    if (!fechaStr) return fallback;
    const p = String(fechaStr).split('/');
    if (p.length !== 3) return fallback;
    const d = new Date(parseInt(p[2]), parseInt(p[1])-1, parseInt(p[0]));
    let elegida = null;
    for (const v of vigencias) {
      if (parseDesde(v.desde) <= d) elegida = v; else break;
    }
    if (elegida && preciosPorVigencia[elegida.id]) return preciosPorVigencia[elegida.id];
    return fallback;
  };
}

function normalizarFechaAR(f) {
  if (!f) return '';
  const s = String(f).trim().split(' ')[0]; // quitar hora si viene con timestamp
  // Formato yyyy-mm-dd → convertir a dd/mm/yyyy
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) return isoMatch[3]+'/'+isoMatch[2]+'/'+isoMatch[1];
  // Formato dd/mm/yyyy → normalizar padding
  const partes = s.split('/');
  if (partes.length === 3) {
    return partes[0].padStart(2,'0')+'/'+partes[1].padStart(2,'0')+'/'+partes[2];
  }
  return s;
}

function normalizarCuit(valor) {
  if (!valor && valor !== 0) return null;
  const s = String(valor).replace(/[^0-9]/g, '');
  // Aceptar CUIT (11 dígitos) o DNI (7-8 dígitos)
  if (s.length === 11 || s.length === 8 || s.length === 7) return s;
  const match = s.match(/\d{11}/) || s.match(/\d{8}/) || s.match(/\d{7}/);
  return match ? match[0] : null;
}

function parsearMonto(valor) {
  if (!valor && valor !== 0) return 0;
  let s = String(valor).trim().replace(/\$\s*/g, '').trim();
  if (/^\d{1,3}(\.\d{3})*(,\d{1,2})?$/.test(s)) { s = s.replace(/\./g, '').replace(',', '.'); }
  else if (/^\d{1,3}(,\d{3})*(\.\d{1,2})?$/.test(s)) { s = s.replace(/,/g, ''); }
  else { s = s.replace(/[^0-9,\.]/g, ''); const lc=s.lastIndexOf(','),ld=s.lastIndexOf('.'); if(lc>ld){s=s.replace(/\./g,'').replace(',','.');}else{s=s.replace(/,/g,'');} }
  return parseFloat(s) || 0;
}


// ───────── Identidad del alumno: apellido, nombre, documento ─────────
function componerNombre(apellidos, nombres) {
  const a = String(apellidos||'').trim(), n = String(nombres||'').trim();
  return (n ? a + ', ' + n : a).toUpperCase();
}
// Propuesta de separación para nombres cargados en una sola celda. Es una sugerencia: queda para revisar.
function splitNombre(nombre) {
  const t = String(nombre||'').trim().replace(/\s+/g, ' ');
  if (/^FLIA\b/i.test(t)) return { apellidos: t, nombres: '' };
  if (t.includes(',')) { const [a, ...r] = t.split(','); return { apellidos: a.trim(), nombres: r.join(',').trim() }; }
  const p = t.split(' ');
  if (p.length <= 1) return { apellidos: t, nombres: '' };
  const k = p.length <= 3 ? 1 : Math.ceil(p.length / 2);
  return { apellidos: p.slice(0, k).join(' '), nombres: p.slice(k).join(' ') };
}
// Columnas nuevas de alumnos (se aplica a cada año). No toca "nombre": la información original queda.
async function migrarIdentidad() {
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS apellidos TEXT");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS nombres TEXT");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS documento TEXT DEFAULT ''");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS persona_id INTEGER");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS nombre_revisado BOOLEAN DEFAULT FALSE");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS nombre_original TEXT");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS integrantes TEXT DEFAULT ''");
  await q("UPDATE alumnos SET persona_id=id WHERE persona_id IS NULL");
  const sin = await q("SELECT id,nombre FROM alumnos WHERE apellidos IS NULL");
  for (const a of sin) {
    const sp = splitNombre(a.nombre);
    await q("UPDATE alumnos SET apellidos=$1,nombres=$2 WHERE id=$3", [sp.apellidos, sp.nombres, a.id]);
  }
}

// ───────── Apertura de un año nuevo ─────────
async function abrirAnio(anio, origen, copiarAlumnos = true) {
  anio = parseInt(anio); origen = parseInt(origen);
  if (!anio || anio < 2000 || anio > 2100) throw new Error('Año inválido');
  if (aniosConocidos.has(anio)) throw new Error('El año ' + anio + ' ya está abierto');
  if (!aniosConocidos.has(origen)) throw new Error('El año de origen ' + origen + ' no existe');
  const dst = schemaDeAnio(anio), src = schemaDeAnio(origen);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE SCHEMA ' + dst);
    const tablas = (await client.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name<>'anios'")).rows.map(r => r.table_name);
    for (const t of tablas) await client.query(`CREATE TABLE ${dst}."${t}" (LIKE public."${t}" INCLUDING ALL)`);
    await client.query(`CREATE TRIGGER trg_recalcular_saldo_favor AFTER INSERT OR UPDATE ON ${dst}.cuotas FOR EACH ROW EXECUTE FUNCTION public.fn_recalcular_saldo_favor()`);
    await client.query(`INSERT INTO ${dst}.cursos (nombre,activo) SELECT nombre,activo FROM ${src}.cursos`);
    const arOrigen = (await client.query(`SELECT id FROM ${src}.aranceles ORDER BY desde DESC LIMIT 1`)).rows[0];
    const cols = 'nombre,apellidos,nombres,documento,persona_id,nombre_revisado,nombre_original,curso,cuits,precio_normal,precio_bonificado,activo,telefono,precio_especial,saldo_favor,metodo_resolucion,integrantes';
    const sel = `a.nombre,a.apellidos,a.nombres,a.documento,COALESCE(a.persona_id,a.id),a.nombre_revisado,a.nombre_original,a.curso,a.cuits,` +
      (arOrigen ? `COALESCE(ap.precio_normal,a.precio_normal),COALESCE(ap.precio_bonificado,a.precio_bonificado)` : `a.precio_normal,a.precio_bonificado`) +
      `,TRUE,a.telefono,a.precio_especial,0,'fecha',a.integrantes`;
    const join = arOrigen ? `LEFT JOIN ${src}.aranceles_precios ap ON ap.alumno_id=a.id AND ap.arancel_id=${parseInt(arOrigen.id)}` : '';
    const rAl = copiarAlumnos
      ? await client.query(`INSERT INTO ${dst}.alumnos (${cols}) SELECT ${sel} FROM ${src}.alumnos a ${join} WHERE a.activo=TRUE ORDER BY a.id`)
      : { rowCount: 0 };
    const ar = (await client.query(`INSERT INTO ${dst}.aranceles (desde,descripcion,creado) VALUES ($1,$2,$3) RETURNING id`, [anio + '-03-01', 'Inicio ' + anio, new Date().toISOString()])).rows[0];
    await client.query(`INSERT INTO ${dst}.aranceles_precios (arancel_id,alumno_id,precio_normal,precio_bonificado) SELECT $1,id,precio_normal,precio_bonificado FROM ${dst}.alumnos`, [ar.id]);
    if (arOrigen) await client.query(`INSERT INTO ${dst}.aranceles_cursos (arancel_id,curso,precio_normal,precio_bonificado) SELECT $1,curso,precio_normal,precio_bonificado FROM ${src}.aranceles_cursos WHERE arancel_id=$2`, [ar.id, arOrigen.id]);
    // configuración: vencimientos (mismas fechas, año nuevo — hay que revisarlas) y mora
    const cfg = (await client.query(`SELECT clave,valor FROM ${src}.config WHERE clave IN ('vencimientos_bonif','mora_porcentaje','cuota10_activa')`)).rows;
    let tieneVenc = false;
    for (const c of cfg) {
      let v = c.valor;
      if (c.clave === 'vencimientos_bonif') { tieneVenc = true; v = v.split('/' + origen).join('/' + anio); }
      await client.query(`INSERT INTO ${dst}.config (clave,valor) VALUES ($1,$2)`, [c.clave, v]);
    }
    if (!tieneVenc) await client.query(`INSERT INTO ${dst}.config (clave,valor) VALUES ('vencimientos_bonif',$1)`, [JSON.stringify(VENCIMIENTOS_DEFAULT.map(v => v.replace('/2026', '/' + anio)))]);
    await client.query(`INSERT INTO ${dst}.config (clave,valor) VALUES ('iniciado','anio')`);
    await client.query(`INSERT INTO public.anios (anio,estado,creado) VALUES ($1,'abierto',$2)`, [anio, new Date().toISOString()]);
    await client.query('COMMIT');
    aniosConocidos.add(anio); _vigCache = null;
    return { anio, origen, alumnos: rAl.rowCount };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { client.release(); }
}

app.get('/api/anios', async (req, res) => {
  const filas = await enAnio(ANIO_BASE, () => q('SELECT anio,estado,creado FROM public.anios ORDER BY anio'));
  res.json({ ok: true, anios: filas, actual: ANIO(), defecto: _anioDefault });
});
app.post('/api/anios/abrir', async (req, res) => {
  try { res.json({ ok: true, ...(await abrirAnio(req.body.anio, req.body.origen, req.body.copiarAlumnos !== false)) }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});
// Busca, en los OTROS años, alumnos que parezcan el mismo (mismo DNI, o mismo apellido y nombre).
const _norm = t => String(t||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim();
app.get('/api/alumnos/previos', async (req, res) => {
  const doc = String(req.query.documento||'').replace(/\D/g,'');
  const ap = _norm(req.query.apellidos), no = _norm(req.query.nombres);
  const actual = ANIO();
  const out = [];
  for (const a of [...aniosConocidos].filter(x => x !== actual).sort((x,y) => y - x)) {
    const filas = await enAnio(a, () => q("SELECT id,nombre,apellidos,nombres,documento,curso,cuits,telefono,persona_id,activo FROM alumnos"));
    for (const f of filas) {
      const porDoc = doc && String(f.documento||'').replace(/\D/g,'') === doc;
      const porNombre = ap && _norm(f.apellidos) === ap && _norm(f.nombres) === no;
      if (porDoc || porNombre) out.push({ anio: a, id: f.id, nombre: f.nombre, documento: f.documento||'', curso: f.curso, cuits: f.cuits||'', telefono: f.telefono||'', persona_id: f.persona_id, activo: f.activo, coincide: porDoc ? 'DNI' : 'nombre' });
    }
  }
  res.json({ ok: true, previos: out.slice(0, 5) });
});
app.post('/api/anios/defecto', async (req, res) => {
  const a = parseInt(req.body.anio);
  if (!aniosConocidos.has(a)) return res.json({ ok: false, error: 'Año no abierto' });
  _anioDefault = a;
  await enAnio(ANIO_BASE, () => q("INSERT INTO config (clave,valor) VALUES ('anio_default',$1) ON CONFLICT (clave) DO UPDATE SET valor=$1", [String(a)]));
  res.json({ ok: true, defecto: a });
});

// Revisión de apellido / nombre / documento
app.get('/api/alumnos/normalizacion', async (req, res) => {
  const filas = await q("SELECT id,nombre,apellidos,nombres,documento,nombre_revisado,curso,activo FROM alumnos ORDER BY nombre_revisado, apellidos, nombres");
  res.json({ ok: true, anio: ANIO(), total: filas.length, pendientes: filas.filter(f => !f.nombre_revisado).length, alumnos: filas });
});
async function guardarIdentidad(id, apellidos, nombres, documento) {
  const ap = String(apellidos||'').trim().toUpperCase(), no = String(nombres||'').trim().toUpperCase();
  if (!ap) throw new Error('Falta el apellido');
  const doc = String(documento||'').replace(/\D/g, '');
  const nom = componerNombre(ap, no);
  await q('UPDATE alumnos SET nombre_original=COALESCE(nombre_original,nombre), nombre=$1, apellidos=$2, nombres=$3, documento=$4, nombre_revisado=TRUE WHERE id=$5', [nom, ap, no, doc, id]);
  await q('UPDATE pagos SET alumno_nombre=$1 WHERE alumno_id=$2', [nom, id]);
  const dup = doc ? await q("SELECT id,nombre FROM alumnos WHERE documento=$1 AND id<>$2 AND activo=TRUE", [doc, id]) : [];
  return { nombre: nom, documento: doc, repetido_en: dup.map(d => d.nombre) };
}
app.put('/api/alumnos/:id/identidad', async (req, res) => {
  try { res.json({ ok: true, ...(await guardarIdentidad(parseInt(req.params.id), req.body.apellidos, req.body.nombres, req.body.documento)) }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});
app.put('/api/alumnos-normalizar-lote', async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  let ok = 0; const errores = [];
  for (const it of items) {
    try { await guardarIdentidad(parseInt(it.id), it.apellidos, it.nombres, it.documento); ok++; }
    catch (e) { errores.push({ id: it.id, error: e.message }); }
  }
  res.json({ ok: true, guardados: ok, errores });
});

async function inicializarDB() {
  // Crear schema demo si corresponde
  if (DEMO_MODE) {
    const client = await pool.connect();
    try { await client.query('CREATE SCHEMA IF NOT EXISTS demo'); } finally { client.release(); }
  }
  await q(`
    CREATE TABLE IF NOT EXISTS cursos (id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, activo BOOLEAN DEFAULT TRUE);
    CREATE TABLE IF NOT EXISTS alumnos (id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, curso TEXT NOT NULL, cuits TEXT DEFAULT '', precio_normal NUMERIC DEFAULT 0, precio_bonificado NUMERIC DEFAULT 0, activo BOOLEAN DEFAULT TRUE, telefono TEXT DEFAULT '', saldo_favor NUMERIC DEFAULT 0);
    CREATE TABLE IF NOT EXISTS cuotas (id SERIAL PRIMARY KEY, alumno_id INTEGER NOT NULL, numero_cuota INTEGER NOT NULL, estado TEXT DEFAULT 'pendiente', fecha_pago TEXT DEFAULT '', monto_pagado NUMERIC DEFAULT 0, compensada BOOLEAN DEFAULT FALSE, UNIQUE(alumno_id, numero_cuota));
    CREATE TABLE IF NOT EXISTS pagos (id SERIAL PRIMARY KEY, fecha TEXT NOT NULL, alumno_id INTEGER NOT NULL, alumno_nombre TEXT NOT NULL, curso TEXT NOT NULL, monto NUMERIC NOT NULL, concepto TEXT NOT NULL, medio TEXT NOT NULL, origen TEXT NOT NULL, saldo_favor NUMERIC DEFAULT 0);
    CREATE TABLE IF NOT EXISTS aranceles (id SERIAL PRIMARY KEY, desde TEXT NOT NULL, descripcion TEXT DEFAULT '', creado TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS aranceles_precios (id SERIAL PRIMARY KEY, arancel_id INTEGER NOT NULL, alumno_id INTEGER NOT NULL, precio_normal NUMERIC DEFAULT 0, precio_bonificado NUMERIC DEFAULT 0);
    CREATE TABLE IF NOT EXISTS aranceles_cursos (id SERIAL PRIMARY KEY, arancel_id INTEGER NOT NULL, curso TEXT NOT NULL, precio_normal NUMERIC DEFAULT 0, precio_bonificado NUMERIC DEFAULT 0, UNIQUE(arancel_id, curso));
    CREATE TABLE IF NOT EXISTS config (clave TEXT PRIMARY KEY, valor TEXT);
    ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS precio_especial BOOLEAN DEFAULT FALSE;
    CREATE TABLE IF NOT EXISTS snapshots (id SERIAL PRIMARY KEY, creado TIMESTAMP DEFAULT NOW(), etiqueta TEXT DEFAULT '', datos JSONB NOT NULL);
  `);
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS saldo_favor NUMERIC DEFAULT 0");
  await q("ALTER TABLE alumnos ADD COLUMN IF NOT EXISTS metodo_resolucion TEXT DEFAULT 'concepto'");

  // Trigger de consistencia: cada vez que se inserta o actualiza una fila en "cuotas",
  // recalcula automáticamente saldo_favor del alumno a partir de sus datos reales
  // (total pagado en "pagos" menos lo efectivamente aplicado a cuotas). Así, sin importar
  // qué endpoint toque "cuotas" — actual o uno que se agregue en el futuro — saldo_favor
  // nunca puede quedar desactualizado, sin tener que acordarse de llamarlo a mano en cada lugar.
  await q(`
    CREATE OR REPLACE FUNCTION fn_recalcular_saldo_favor() RETURNS TRIGGER AS $$
    DECLARE
      v_alumno_id INTEGER;
      v_total_pagado NUMERIC;
      v_total_aplicado NUMERIC;
    BEGIN
      v_alumno_id := COALESCE(NEW.alumno_id, OLD.alumno_id);
      SELECT COALESCE(SUM(monto),0) INTO v_total_pagado FROM pagos WHERE alumno_id = v_alumno_id AND medio != 'Bonificación';
      SELECT COALESCE(SUM(monto_pagado),0) INTO v_total_aplicado FROM cuotas
        WHERE alumno_id = v_alumno_id AND (estado='pagada' OR (estado='pendiente' AND monto_pagado>0));
      UPDATE alumnos SET saldo_favor = GREATEST(0, v_total_pagado - v_total_aplicado) WHERE id = v_alumno_id;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_recalcular_saldo_favor ON cuotas;
    CREATE TRIGGER trg_recalcular_saldo_favor
      AFTER INSERT OR UPDATE ON cuotas
      FOR EACH ROW EXECUTE FUNCTION fn_recalcular_saldo_favor();
  `);

  const iniciado = await q1("SELECT valor FROM config WHERE clave='iniciado'");
  if (!iniciado) {
    if (!DEMO_MODE) await cargarDatosIniciales();
    else await q("INSERT INTO config (clave,valor) VALUES ('iniciado','demo') ON CONFLICT DO NOTHING");
  }

  if (!DEMO_MODE) {
    // Registro de años: 2026 es el schema original; el resto se lee de public.anios
    await q("CREATE TABLE IF NOT EXISTS public.anios (anio INTEGER PRIMARY KEY, estado TEXT DEFAULT 'abierto', creado TEXT DEFAULT '')");
    await q("INSERT INTO public.anios (anio,estado,creado) VALUES ($1,'abierto',$2) ON CONFLICT DO NOTHING", [ANIO_BASE, new Date().toISOString()]);
    (await q("SELECT anio FROM public.anios ORDER BY anio")).forEach(r => aniosConocidos.add(r.anio));
    const def = await q1("SELECT valor FROM config WHERE clave='anio_default'");
    if (def && aniosConocidos.has(parseInt(def.valor))) _anioDefault = parseInt(def.valor);
    for (const a of aniosConocidos) await enAnio(a, migrarIdentidad);
  } else {
    await migrarIdentidad();
  }
}

async function generarCuotas(alumnoId) {
  const mesActual = mesDelAnio();
  for (let i = 0; i < MESES_IDX.length; i++) {
    if (MESES_IDX[i] <= mesActual) await q('INSERT INTO cuotas (alumno_id,numero_cuota,estado) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [alumnoId, i+1, 'pendiente']);
  }
}

async function cargarDatosIniciales() {
  const cursos = ['1ST','1ST INT','2ND YEAR','5TH INT','6TH INT','7TH INT','CHILDREN','FAMILIA','JUNIORS 3','JUNIORS 4','KIDS 1','KIDS 2','KIDS 3','PLAY 2','PLY1'];
  for (const c of cursos) await q('INSERT INTO cursos (nombre) VALUES ($1) ON CONFLICT DO NOTHING', [c]);

  const alumnosData = [
    ['CARABAJAL ANA PAULA','1ST INT','',76000,73000],['MAURIN GIANA','1ST INT','',76000,73000],['MARTINEZ CARBAJO IVAN','1ST INT','23282612984',76000,73000],['NIEVA GUEMES MIA ISABELLA','1ST INT','',76000,73000],['BENICIO BELEN','1ST INT','27258005762',76000,73000],['CARI, NIRVANA','2ND YEAR','',55500,52500],['DIAZ LOLA','2ND YEAR','27267806093',55500,52500],['NUGHES, LEON','2ND YEAR','27306379599',55500,52500],['TRONCOSO ALMA','1ST','27365805771',55500,52500],['ALCALA, MATEO','5TH INT','',85500,81500],['APAZA BORELLI, VERONICA','5TH INT','27258929123',85500,81500],['GARCIA, NICOLE','5TH INT','27288309111',85500,81500],['GUZMAN, INAKI','5TH INT','20271755946',85500,81500],['LARA LUCIO','5TH INT','',85500,81500],['LOPEZ BERRUEZO, PILAR','5TH INT','27288676793',85500,81500],['RUSSO RADA, FRANCESCA','5TH INT','27282480781',85500,81500],['MORALES BELLIDO ALVARO','5TH INT','',85500,81500],['MARTINEZ RUIZ BAUTISTA','5TH INT','',85500,81500],['ALTOBELLI, ANA','6TH INT','27115395063',85500,81500],['MARTINEZ ARGANARAZ ARIEL','6TH INT','20258023685',85500,81500],['LOPEZ GARCIA VALENTINA','6TH INT','',85500,81500],['CARDENAS, ARACELI','6TH INT','20348469127',85500,81500],['MORALES, JUANA','6TH INT','27295951015',85500,81500],['MORALES, LAUTARO','6TH INT','',85500,73000],['VILLARREAL, MELANIE','6TH INT','',85500,81500],['VERCELLINO IGNACIO','6TH INT','',85500,81500],['PALACIOS ERNESTINA','6TH INT','',85500,81500],['CASAS, GUILLERMINA','7TH INT','23364482299',87000,82500],['DIAZ TORRES, JOSEFINA','7TH INT','27248759653',87000,82500],['LOPEZ, AGNES','7TH INT','27312280855',87000,82500],['MICOL, FRANCISCO','7TH INT','',87000,82500],['VITALE GUADALUPE','7TH INT','20254376699',87000,82500],['CAMACHO AMPARO','CHILDREN','',42500,40500],['CANABIDES, ALLEGRA','CHILDREN','27407097608',42500,40500],['FERNANDEZ AMARELIS','CHILDREN','27311264538',42500,40500],['LUNA, SANTINO','CHILDREN','',42500,40500],['NUNEZ, ALEXANDER','CHILDREN','27293369254',42500,40500],['QUIROGA AMPARO','CHILDREN','20320624321',42500,40500],['SOSA, SANTIAGO','CHILDREN','27303913721',42500,40500],['TOLABA CARABAJAL KARLA ARIANA','CHILDREN','27316391236',42500,40500],['ZARATE LUCIA','CHILDREN','27368022484',42500,40500],['ALVAREZ LOURDES','CHILDREN','20364482729,27137473769',42500,36200],['CABRERA AMADEO BENICIO','CHILDREN','',42500,36200],['GUANCA PATRICIO MATIAS FEDERICO','CHILDREN','27418299822',42500,36200],['CARRASCO, GAEL TIZIANO','CHILDREN','27376022752',42500,40500],['FLIA AMADO RUSSO','FAMILIA','',171000,155500],['FLIA BRITO','FAMILIA','27267018788',144500,132500],['FLIA COTINI','FAMILIA','27321621142',111000,100000],['FLIA CAYO E Y RAFAELA','FAMILIA','20288773433',112000,101500],['FLIA CAYO A Y TAIEL','FAMILIA','27254603614',146000,133500],['FLIA DIAZ MORALES','FAMILIA','23316390064',112000,95000],['FLIA LACURI','FAMILIA','27296663080',95500,87000],['FLIA MAMANI RUIZ','FAMILIA','27214634215',172500,156500],['FLIA MARTINEZ','FAMILIA','',82000,75500],['FLIA MOYA','FAMILIA','27319484596',144500,132500],['FLIA ORTEGA','FAMILIA','',133500,122500],['FLIA RAMIREZ ORTUNO','FAMILIA','20248024918',101500,92500],['FLIA RIVERO','FAMILIA','27319488230',144500,132500],['FLIA ROSAS','FAMILIA','27282480021',197500,170200],['FLIA RUANO','FAMILIA','',98000,89000],['FLIA OLIVEIRA BEJARANO','FAMILIA','',129500,119000],['FLIA SANTAFE','FAMILIA','',112000,101500],['FLIA GITIAN','FAMILIA','20346167697',140000,128000],['FLIA SARAVIA','FAMILIA','27282481516',138500,127000],['FLIA SUAREZ','FAMILIA','27334286733',95500,87000],['FLIA TACTAGI','FAMILIA','',144500,132500],['FLIA TEJERINA','FAMILIA','27255163413',146000,133500],['FLIA TOLABA','FAMILIA','27349603697',106000,96000],['FLIA VACA MONASTEROLO','FAMILIA','27315574353',172500,156500],['FLIA VERCELLINO R','FAMILIA','27301102025',95500,87000],['FLIA VILLAFANE GUITIAN','FAMILIA','27374198683',112000,101500],['FLIA LIENDRO','FAMILIA','27335819131',181000,167500],['FLIA CARI','FAMILIA','',107000,97000],['FLIA RIOS','FAMILIA','',145500,132500],['FLIA MARTINEZ ISAIAS TOBIAS','FAMILIA','27385076342',58000,52500],['FLIA GASPAR GUITIAN','FAMILIA','',141000,131500],['FLIA FECCIA','FAMILIA','20346477408',101000,95700],['FLIA RIOS THIAGO RUTH','FAMILIA','27368059000',138500,127000],['FLIA CASIMIRO','FAMILIA','',129000,118500],['ANTUNA MAITENA','JUNIORS 3','27292956849',59000,56000],['CABRAL SIMON','JUNIORS 3','20303571990',59000,56000],['CARDENAS, MAILEN','JUNIORS 3','',59000,56000],['CRUZ, LUDMILA','JUNIORS 3','',59000,56000],['GUANCA, YAHIR','JUNIORS 3','20310629171',59000,56000],['SORIA LIENDRO, LIA','JUNIORS 3','',59000,56000],['CRUZ, EMA ISABELLA','JUNIORS 3','',59000,56000],['ROJAS, JAZMIN','JUNIORS 3','27291201879',59000,56000],['REALES, LAUTARO','JUNIORS 3','27268670713',59000,56000],['SEGURA, VICTORIA','JUNIORS 3','23365052794',59000,56000],['SOTILLO CATALINA','JUNIORS 3','27343488276,27177350988',59000,56000],['YAPURA, BAUTISTA','JUNIORS 3','27363389053',59000,50000],['ROBLEDO MAXIMO','JUNIORS 3','27274659500',59000,56000],['LAIME, DAIANA','JUNIORS 4','27364483479',59000,56000],['ORELLANA, ORIANA','JUNIORS 4','',59000,56000],['RICCO, TIZIANO','JUNIORS 4','27318028066',59000,56000],['RODRIGUEZ, GENESIS','JUNIORS 4','',59000,56000],['TOLABA, JEREMIAS','JUNIORS 4','23292955154',59000,56000],['ALCALA BAUTISTA','JUNIORS 4','20341849560',59000,50000],['MOLINA GUADALUPE','JUNIORS 4','',59000,50000],['CARRASCO, MATEO','KIDS 1','27297913927',48000,45500],['CESPEDES PUPPI, JUAN EMILIO','KIDS 1','27244539683',48000,45500],['CHOQUE JESUS GABRIEL','KIDS 1','',48000,45500],['GARCIA CARBAJAL, VALENTINO GABRIEL','KIDS 1','',48000,45500],['FLORES LUCAS','KIDS 1','',48000,45500],['GERON CARMEN','KIDS 1','20367917238',48000,45500],['GUTIERREZ, EMMA','KIDS 1','27339705335',48000,45500],['MONTES, LOLA','KIDS 1','27316391112',48000,45500],['PARRILLA, VALENTINA','KIDS 1','',48000,45500],['POSADAS, JEREMIAS','KIDS 1','',48000,45500],['RIVERO, AGUSTIN','KIDS 1','',48000,45500],['SANGUEZO MIRANDA, LUZ','KIDS 1','27365365747',48000,45500],['TERCERO, MATEO','KIDS 1','',48000,45500],['VEDIA, FELIPE','KIDS 1','',48000,45500],['VELA, NAHIARA','KIDS 1','23405161184',48000,45500],['ZARATE FRANCESCA','KIDS 1','',48000,45500],['NERI SALVADOR','KIDS 1','27332356877',48000,45500],['CARMEN GUILLERMINA','KIDS 1','',48000,45500],['ABALOS, AYLEN','KIDS 3','',53000,50500],['ACOSTA MIA','KIDS 2','20313357563',53000,50500],['AGUILERA, MIA','KIDS 2','',53000,50500],['ANTONELLI, DONATO','KIDS 2','27328042105',53000,50500],['CAMPOS GIOVANI','KIDS 2','',53000,50500],['CASTRO, AGUSTIN','KIDS 2','27335929883',53000,50500],['GOMEZ, NAZARENO','KIDS 2','27252624207',53000,50500],['GUTIERREZ, ZOEMI','KIDS 2','27335929441',53000,45000],['PERALES, MARIA CECILIA','KIDS 2','27306922187',53000,50500],['PERCINO, NAHIARA','KIDS 2','',53000,50500],['TOLABA, ESTEFANIA','KIDS 2','20270840419',53000,50500],['TOMASINI AGUSTIN','KIDS 2','27285994786',53000,50500],['YURKINA, MISAEL','KIDS 2','27310629516',53000,45000],['VARGAS THIAGO','KIDS 2','27350272769',53000,50500],['TAGLIOLI ANA','KIDS 2','20250786728',53000,50500],['VILCA ESPERANZA','KIDS 2','',53000,50500],['FACCHIN, OLIVIA','KIDS 3','27339704258',53000,50500],['LOPEZ ESTEFANIA','KIDS 3','27377456756',53000,45000],['MANSILLA, ABRIL','KIDS 3','',53000,50500],['MONDAQUE SABRINA','KIDS 3','',53000,50500],['REMENTERIA ISABEL','KIDS 3','20259313172',53000,50500],['MOSA, TADEO','KIDS 3','24276610933',53000,50500],['OROZCO, LAUTARO','KIDS 3','27285769634',53000,50500],['ORTEGA MARCOS','KIDS 3','',53000,50500],['VILLANUEVA CARLOS','KIDS 3','27316392135',53000,50500],['GUAYMAS ZERPA, CIRO','KIDS 3','27279737615',53000,45000],['CABELLO ALMA','KIDS 3','20361302975',53000,45000],['FIRME TIZIANO','KIDS 3','27253759432',53000,45000],['CHAVEZ DI PAULI CATALINA','PLAY 2','20445017478',29000,27500],['MAMANI, FELICITAS','PLAY 2','27288676769',29000,27500],['ALANCAY DEMIR','PLAY 2','',29000,27500],['RAMPULLA, GINO','PLAY 2','27340666378',29000,27500],['ZERPA, MATHEO','PLAY 2','27392176336',29000,24700],['APARICIO ROYANO NAHYARA','PLAY 2','27304026672',29000,27500],['VILTE PAZ LORENA SOL','PLAY 2','',29000,27500],['CORONEL LAUTARO','PLY1','27390380335',29000,27500],['VILLANUEVA FRANCISCO','PLY1','27448181729',29000,27500]
  ];
  for (const a of alumnosData) await q('INSERT INTO alumnos (nombre,curso,cuits,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4,$5)', a);

  const mesActual = mesDelAnio();
  const pagosHist = [{id:1,c:[true,true,false]},{id:2,c:[true,true,false]},{id:3,c:[true,true,false]},{id:4,c:[true,false,false]},{id:5,c:[true,true,true]},{id:6,c:[false,false,true]},{id:7,c:[true,true,true]},{id:8,c:[true,true,true]},{id:9,c:[true,true,false]},{id:10,c:[false,false,false]},{id:11,c:[true,true,true]},{id:12,c:[true,true,true]},{id:13,c:[false,true,true]},{id:14,c:[true,true,false]},{id:15,c:[true,true,true]},{id:16,c:[true,true,true]},{id:17,c:[true,true,true]},{id:18,c:[true,true,true]},{id:19,c:[true,true,true]},{id:20,c:[false,true,false]},{id:21,c:[false,false,false]},{id:22,c:[true,true,true]},{id:23,c:[true,true,true]},{id:24,c:[true,true,false]},{id:25,c:[true,true,true]},{id:26,c:[true,false,false]},{id:27,c:[true,true,true]},{id:28,c:[true,true,true]},{id:29,c:[true,true,false]},{id:30,c:[true,true,false]},{id:31,c:[false,false,false]},{id:32,c:[true,true,true]},{id:33,c:[true,true,false]},{id:34,c:[true,true,true]},{id:35,c:[false,true,true]},{id:36,c:[true,true,false]},{id:37,c:[true,true,true]},{id:38,c:[true,true,true]},{id:39,c:[true,true,true]},{id:40,c:[true,true,true]},{id:41,c:[true,true,true]},{id:42,c:[true,true,true]},{id:43,c:[true,true,false]},{id:44,c:[true,true,false]},{id:45,c:[true,true,false]},{id:46,c:[true,true,false]},{id:47,c:[true,true,true]},{id:48,c:[true,true,false]},{id:49,c:[true,true,true]},{id:50,c:[true,true,false]},{id:51,c:[true,true,false]},{id:52,c:[true,true,false]},{id:53,c:[true,true,false]},{id:54,c:[true,true,false]},{id:55,c:[false,true,false]},{id:56,c:[false,false,false]},{id:57,c:[true,true,true]},{id:58,c:[true,true,false]},{id:59,c:[true,true,true]},{id:60,c:[true,true,true]},{id:61,c:[false,true,true]},{id:62,c:[true,true,true]},{id:63,c:[true,true,true]},{id:64,c:[true,true,true]},{id:65,c:[true,true,true]},{id:66,c:[true,true,true]},{id:67,c:[true,true,true]},{id:68,c:[false,true,true]},{id:69,c:[true,true,true]},{id:70,c:[true,true,true]},{id:71,c:[true,true,true]},{id:72,c:[true,true,true]},{id:73,c:[true,true,false]},{id:74,c:[true,true,false]},{id:75,c:[true,true,true]},{id:76,c:[false,false,false]},{id:77,c:[true,true,true]},{id:78,c:[true,true,false]},{id:79,c:[true,true,false]},{id:80,c:[true,true,true]},{id:81,c:[true,true,true]},{id:82,c:[false,false,false]},{id:83,c:[false,false,false]},{id:84,c:[true,true,false]},{id:85,c:[true,true,true]},{id:86,c:[true,true,false]},{id:87,c:[false,true,true]},{id:88,c:[true,true,false]},{id:89,c:[true,true,false]},{id:90,c:[true,true,false]},{id:91,c:[true,true,true]},{id:92,c:[true,true,true]},{id:93,c:[true,true,true]},{id:94,c:[true,true,true]},{id:95,c:[true,true,true]},{id:96,c:[true,true,true]},{id:97,c:[true,true,true]},{id:98,c:[true,true,true]},{id:99,c:[false,false,false]},{id:100,c:[true,true,true]},{id:101,c:[true,true,true]},{id:102,c:[true,true,false]},{id:103,c:[true,false,false]},{id:104,c:[true,true,true]},{id:105,c:[false,true,false]},{id:106,c:[true,true,true]},{id:107,c:[true,true,true]},{id:108,c:[true,true,true]},{id:109,c:[true,true,true]},{id:110,c:[true,true,false]},{id:111,c:[true,true,true]},{id:112,c:[true,false,false]},{id:113,c:[true,true,true]},{id:114,c:[true,true,false]},{id:115,c:[true,true,false]},{id:116,c:[true,true,false]},{id:117,c:[true,true,false]},{id:118,c:[true,false,true]},{id:119,c:[true,true,true]},{id:120,c:[true,true,false]},{id:121,c:[true,true,false]},{id:122,c:[false,false,false]},{id:123,c:[true,true,false]},{id:124,c:[true,true,true]},{id:125,c:[true,true,true]},{id:126,c:[true,true,false]},{id:127,c:[true,true,true]},{id:128,c:[false,true,false]},{id:129,c:[true,true,true]},{id:130,c:[true,true,true]},{id:131,c:[false,true,false]},{id:132,c:[true,true,true]},{id:133,c:[true,true,true]},{id:134,c:[true,true,true]},{id:135,c:[true,true,false]},{id:136,c:[true,true,false]},{id:137,c:[true,true,true]},{id:138,c:[true,true,true]},{id:139,c:[true,true,true]},{id:140,c:[true,true,true]},{id:141,c:[true,false,false]},{id:142,c:[true,true,true]},{id:143,c:[true,true,true]},{id:144,c:[false,true,true]},{id:145,c:[true,true,true]},{id:146,c:[true,true,true]},{id:147,c:[true,true,false]},{id:148,c:[false,true,false]},{id:149,c:[true,true,true]},{id:150,c:[true,true,true]},{id:151,c:[true,true,true]},{id:152,c:[true,true,true]},{id:153,c:[true,true,true]},{id:154,c:[true,true,true]}];

  const FECHAS={"CARABAJAL ANA PAULA":{"1":"2026-03-31","2":"","3":""},"MAURIN GIANA":{"1":"2026-03-10","2":"2026-04-09","3":""},"MARTINEZ CARBAJO IVAN":{"1":"2026-03-12","2":"2026-04-09","3":""},"NIEVA GUEMES MIA ISABELLA":{"1":"2026-03-31","2":"","3":""},"BENICIO BELEN":{"1":"2026-03-21","2":"2026-04-09","3":"2026-05-08"},"CARI, NIRVANA":{"1":"","2":"","3":"2026-05-11"},"DIAZ LOLA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-09"},"NUGHES, LEON":{"1":"2026-03-02","2":"","3":"2026-05-12"},"TRONCOSO ALMA":{"1":"2026-03-26","2":"2026-04-23","3":""},"ALCALA, MATEO":{"1":"","2":"","3":""},"APAZA BORELLI, VERONICA":{"1":"2026-03-04","2":"2026-04-09","3":"2026-05-07"},"GARCIA, NICOLE":{"1":"2026-03-10","2":"2026-04-07","3":"2026-05-05"},"GUZMAN, INAKI":{"1":"","2":"2026-04-09","3":"2026-05-10"},"LARA LUCIO":{"1":"2026-04-07","2":"2026-04-07","3":""},"LOPEZ BERRUEZO, PILAR":{"1":"2026-03-12","2":"2026-04-09","3":"2026-05-11"},"RUSSO RADA, FRANCESCA":{"1":"2026-03-03","2":"2026-04-07","3":"2026-05-08"},"MORALES BELLIDO ALVARO":{"1":"2026-03-26","2":"2026-05-04","3":"2026-05-04"},"MARTINEZ RUIZ BAUTISTA":{"1":"2026-03-10","2":"2026-05-14","3":"2026-05-14"},"ALTOBELLI, ANA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-06"},"MARTINEZ ARGANARAZ ARIEL":{"1":"","2":"2026-04-13","3":""},"LOPEZ GARCIA VALENTINA":{"1":"","2":"","3":""},"CARDENAS, ARACELI":{"1":"2026-03-10","2":"2026-04-10","3":"2026-05-11"},"MORALES, JUANA":{"1":"2026-03-12","2":"2026-04-07","3":"2026-05-05"},"MORALES, LAUTARO":{"1":"2026-03-09","2":"2026-04-06","3":""},"VILLARREAL, MELANIE":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-06"},"VERCELLINO IGNACIO":{"1":"2026-04-06","2":"","3":""},"PALACIOS ERNESTINA":{"1":"2026-03-09","2":"2026-03-31","3":"2026-05-05"},"CASAS, GUILLERMINA":{"1":"2026-03-02","2":"2026-04-01","3":"2026-05-01"},"DIAZ TORRES, JOSEFINA":{"1":"2026-03-03","2":"","3":""},"LOPEZ, AGNES":{"1":"2026-03-09","2":"2026-04-30","3":""},"MICOL, FRANCISCO":{"1":"","2":"","3":""},"VITALE GUADALUPE":{"1":"2026-03-09","2":"2026-04-07","3":"2026-05-08"},"CAMACHO AMPARO":{"1":"2026-03-17","2":"2026-04-09","3":""},"CANABIDES, ALLEGRA":{"1":"2026-03-19","2":"2026-04-09","3":"2026-05-11"},"FERNANDEZ AMARELIS":{"1":"","2":"2026-04-15","3":"2026-05-14"},"LUNA, SANTINO":{"1":"2026-03-17","2":"2026-04-09","3":""},"NUNEZ, ALEXANDER":{"1":"2026-03-10","2":"2026-04-07","3":"2026-05-05"},"QUIROGA AMPARO":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-11"},"SOSA, SANTIAGO":{"1":"2026-03-03","2":"2026-04-01","3":"2026-05-05"},"TOLABA CARABAJAL KARLA ARIANA":{"1":"2026-03-03","2":"2026-04-07","3":"2026-05-07"},"ZARATE LUCIA":{"1":"2026-03-05","2":"2026-04-09","3":"2026-05-11"},"ALVAREZ LOURDES":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-07"},"CABRERA AMADEO BENICIO":{"1":"2026-04-14","2":"2026-04-16","3":""},"GUANCA PATRICIO MATIAS FEDERICO":{"1":"2026-03-19","2":"2026-04-09","3":""},"CARRASCO, GAEL TIZIANO":{"1":"2026-03-02","2":"2026-04-15","3":""},"FLIA AMADO RUSSO":{"1":"2026-03-02","2":"2026-04-06","3":""},"FLIA BRITO":{"1":"","2":"2026-04-23","3":"2026-05-12"},"FLIA COTINI":{"1":"2026-03-26","2":"2026-04-30","3":""},"FLIA CAYO E Y RAFAELA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-09"},"FLIA CAYO A Y TAIEL":{"1":"2026-03-04","2":"2026-04-01","3":""},"FLIA DIAZ MORALES":{"1":"2026-03-10","2":"2026-04-09","3":""},"FLIA LACURI":{"1":"2026-03-03","2":"2026-04-09","3":""},"FLIA MAMANI RUIZ":{"1":"2026-03-04","2":"2026-03-30","3":""},"FLIA MARTINEZ":{"1":"2026-04-06","2":"2026-04-06","3":""},"FLIA MOYA":{"1":"","2":"2026-04-19","3":""},"FLIA ORTEGA":{"1":"","2":"","3":""},"FLIA RAMIREZ ORTUNO":{"1":"2026-03-12","2":"2026-04-09","3":"2026-05-11"},"FLIA RIVERO":{"1":"2026-03-05","2":"2026-04-08","3":""},"FLIA ROSAS":{"1":"2026-03-05","2":"2026-04-07","3":"2026-05-03"},"FLIA RUANO":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-06"},"FLIA OLIVEIRA BEJARANO":{"1":"","2":"2026-04-07","3":"2026-05-11"},"FLIA SANTAFE":{"1":"2026-03-03","2":"2026-04-09","3":"2026-05-06"},"FLIA GITIAN":{"1":"2026-04-07","2":"2026-04-07","3":"2026-05-11"},"FLIA SARAVIA":{"1":"2026-03-31","2":"2026-04-10","3":"2026-05-04"},"FLIA SUAREZ":{"1":"2026-03-11","2":"2026-04-09","3":"2026-05-11"},"FLIA TACTAGI":{"1":"2026-03-05","2":"2026-04-06","3":"2026-05-06"},"FLIA TEJERINA":{"1":"2026-03-10","2":"2026-04-10","3":"2026-05-10"},"FLIA TOLABA":{"1":"","2":"2026-04-09","3":"2026-05-11"},"FLIA VACA MONASTEROLO":{"1":"2026-03-05","2":"2026-04-08","3":"2026-05-05"},"FLIA VERCELLINO R":{"1":"2026-03-04","2":"2026-04-04","3":"2026-05-02"},"FLIA VILLAFANE GUITIAN":{"1":"2026-03-08","2":"2026-04-07","3":"2026-05-08"},"FLIA LIENDRO":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-11"},"FLIA CARI":{"1":"2026-03-09","2":"2026-04-01","3":""},"FLIA RIOS":{"1":"2026-03-09","2":"2026-04-07","3":""},"FLIA MARTINEZ ISAIAS TOBIAS":{"1":"2026-03-10","2":"2026-04-08","3":"2026-05-11"},"FLIA GASPAR GUITIAN":{"1":"","2":"","3":""},"FLIA FECCIA":{"1":"2026-03-31","2":"2026-04-08","3":"2026-05-11"},"FLIA RIOS THIAGO RUTH":{"1":"2026-03-31","2":"2026-04-13","3":""},"FLIA CASIMIRO":{"1":"2026-03-13","2":"2026-04-20","3":""},"ANTUNA MAITENA":{"1":"2026-03-05","2":"2026-04-05","3":"2026-05-04"},"CABRAL SIMON":{"1":"2026-03-03","2":"2026-04-09","3":"2026-05-06"},"CARDENAS, MAILEN":{"1":"","2":"","3":""},"CRUZ, LUDMILA":{"1":"","2":"","3":""},"GUANCA, YAHIR":{"1":"2026-03-09","2":"2026-04-09","3":""},"SORIA LIENDRO, LIA":{"1":"2026-03-10","2":"2026-05-13","3":"2026-05-13"},"CRUZ, EMA ISABELLA":{"1":"2026-05-11","2":"2026-05-11","3":""},"ROJAS, JAZMIN":{"1":"","2":"2026-04-09","3":"2026-05-08"},"REALES, LAUTARO":{"1":"","2":"2026-04-27","3":""},"SEGURA, VICTORIA":{"1":"2026-03-09","2":"2026-04-08","3":""},"SOTILLO CATALINA":{"1":"2026-03-15","2":"2026-04-09","3":""},"YAPURA, BAUTISTA":{"1":"2026-03-06","2":"2026-04-09","3":"2026-05-04"},"ROBLEDO MAXIMO":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-10"},"LAIME, DAIANA":{"1":"2026-03-04","2":"2026-04-08","3":"2026-05-04"},"ORELLANA, ORIANA":{"1":"2026-03-20","2":"2026-04-07","3":"2026-05-08"},"RICCO, TIZIANO":{"1":"2026-03-04","2":"2026-04-07","3":"2026-05-06"},"RODRIGUEZ, GENESIS":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-04"},"TOLABA, JEREMIAS":{"1":"2026-03-09","2":"2026-04-09","3":"2026-05-11"},"ALCALA BAUTISTA":{"1":"2026-03-06","2":"2026-04-07","3":"2026-05-07"},"MOLINA GUADALUPE":{"1":"","2":"","3":""},"CARRASCO, MATEO":{"1":"2026-03-04","2":"2026-04-01","3":"2026-05-05"},"CESPEDES PUPPI, JUAN EMILIO":{"1":"2026-03-03","2":"2026-04-08","3":"2026-05-05"},"CHOQUE JESUS GABRIEL":{"1":"2026-03-10","2":"2026-04-16","3":""},"GARCIA CARBAJAL, VALENTINO GABRIEL":{"1":"2026-03-31","2":"","3":""},"FLORES LUCAS":{"1":"2026-03-09","2":"2026-04-13","3":"2026-04-13"},"GERON CARMEN":{"1":"","2":"2026-04-14","3":""},"GUTIERREZ, EMMA":{"1":"2026-03-09","2":"2026-04-06","3":"2026-05-07"},"MONTES, LOLA":{"1":"2026-03-10","2":"2026-04-08","3":"2026-05-06"},"PARRILLA, VALENTINA":{"1":"2026-03-05","2":"2026-04-09","3":"2026-05-14"},"POSADAS, JEREMIAS":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-06"},"RIVERO, AGUSTIN":{"1":"2026-03-05","2":"2026-04-07","3":""},"SANGUEZO MIRANDA, LUZ":{"1":"2026-03-31","2":"2026-04-08","3":"2026-05-12"},"TERCERO, MATEO":{"1":"2026-04-06","2":"","3":""},"VEDIA, FELIPE":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-04"},"VELA, NAHIARA":{"1":"2026-03-09","2":"2026-04-09","3":""},"ZARATE FRANCESCA":{"1":"2026-04-09","2":"2026-04-09","3":""},"NERI SALVADOR":{"1":"2026-04-09","2":"2026-04-09","3":""},"CARMEN GUILLERMINA":{"1":"2026-04-09","2":"2026-04-09","3":""},"ABALOS, AYLEN":{"1":"2026-03-09","2":"","3":"2026-05-11"},"ACOSTA MIA":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-07"},"AGUILERA, MIA":{"1":"2026-03-02","2":"2026-04-01","3":""},"ANTONELLI, DONATO":{"1":"2026-03-10","2":"2026-04-09","3":""},"CAMPOS GIOVANI":{"1":"","2":"","3":""},"CASTRO, AGUSTIN":{"1":"2026-03-05","2":"2026-04-28","3":""},"GOMEZ, NAZARENO":{"1":"2026-03-09","2":"2026-04-06","3":"2026-05-04"},"GUTIERREZ, ZOEMI":{"1":"2026-03-10","2":"2026-04-10","3":"2026-05-10"},"PERALES, MARIA CECILIA":{"1":"2026-03-02","2":"2026-04-09","3":""},"PERCINO, NAHIARA":{"1":"2026-03-17","2":"2026-04-16","3":"2026-05-14"},"TOLABA, ESTEFANIA":{"1":"","2":"2026-04-27","3":""},"TOMASINI AGUSTIN":{"1":"2026-03-03","2":"2026-04-07","3":"2026-05-05"},"YURKINA, MISAEL":{"1":"2026-03-09","2":"2026-04-09","3":"2026-05-11"},"VARGAS THIAGO":{"1":"","2":"2026-04-09","3":""},"TAGLIOLI ANA":{"1":"2026-03-30","2":"2026-04-08","3":"2026-05-06"},"VILCA ESPERANZA":{"1":"2026-03-17","2":"2026-04-08","3":"2026-05-06"},"FACCHIN, OLIVIA":{"1":"2026-03-09","2":"2026-04-09","3":"2026-05-11"},"LOPEZ ESTEFANIA":{"1":"2026-04-09","2":"2026-04-09","3":""},"MANSILLA, ABRIL":{"1":"2026-03-10","2":"2026-03-31","3":""},"MONDAQUE SABRINA":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-06"},"REMENTERIA ISABEL":{"1":"2026-03-31","2":"2026-04-09","3":"2026-05-07"},"MOSA, TADEO":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-05"},"OROZCO, LAUTARO":{"1":"2026-03-06","2":"2026-04-07","3":"2026-05-07"},"ORTEGA MARCOS":{"1":"2026-04-20","2":"","3":""},"VILLANUEVA CARLOS":{"1":"2026-03-04","2":"2026-04-07","3":"2026-05-05"},"GUAYMAS ZERPA, CIRO":{"1":"2026-03-06","2":"2026-04-09","3":"2026-05-11"},"CABELLO ALMA":{"1":"","2":"2026-04-09","3":"2026-05-09"},"FIRME TIZIANO":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-04"},"CHAVEZ DI PAULI CATALINA":{"1":"2026-03-03","2":"2026-04-06","3":"2026-05-08"},"MAMANI, FELICITAS":{"1":"2026-03-19","2":"2026-04-20","3":""},"ALANCAY DEMIR":{"1":"","2":"2026-04-09","3":""},"RAMPULLA, GINO":{"1":"2026-03-09","2":"2026-04-06","3":"2026-05-08"},"ZERPA, MATHEO":{"1":"2026-03-10","2":"2026-04-07","3":"2026-05-07"},"APARICIO ROYANO NAHYARA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-11"},"VILTE PAZ LORENA SOL":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-05"},"CORONEL LAUTARO":{"1":"2026-03-26","2":"2026-04-09","3":"2026-05-06"},"VILLANUEVA FRANCISCO":{"1":"2026-04-13","2":"2026-04-09","3":"2026-05-11"}};
  const MONTOS={"CARABAJAL ANA PAULA":{"1":73000,"2":0,"3":0},"MAURIN GIANA":{"1":73000,"2":73000,"3":0},"MARTINEZ CARBAJO IVAN":{"1":73000,"2":73000,"3":0},"NIEVA GUEMES MIA ISABELLA":{"1":73000,"2":0,"3":0},"BENICIO BELEN":{"1":73000,"2":73000,"3":73000},"CARI, NIRVANA":{"1":0,"2":0,"3":52500},"DIAZ LOLA":{"1":52500,"2":52500,"3":52500},"NUGHES, LEON":{"1":52500,"2":52500,"3":52500},"TRONCOSO ALMA":{"1":52500,"2":55000,"3":0},"ALCALA, MATEO":{"1":0,"2":0,"3":0},"APAZA BORELLI, VERONICA":{"1":81500,"2":81500,"3":81500},"GARCIA, NICOLE":{"1":81500,"2":81500,"3":81500},"GUZMAN, INAKI":{"1":0,"2":81500,"3":81500},"LARA LUCIO":{"1":85500,"2":81500,"3":0},"LOPEZ BERRUEZO, PILAR":{"1":81500,"2":81500,"3":81500},"RUSSO RADA, FRANCESCA":{"1":81500,"2":81500,"3":81500},"MORALES BELLIDO ALVARO":{"1":81500,"2":81500,"3":4000},"MARTINEZ RUIZ BAUTISTA":{"1":81500,"2":81500,"3":81500},"ALTOBELLI, ANA":{"1":81500,"2":81500,"3":81500},"MARTINEZ ARGANARAZ ARIEL":{"1":0,"2":171000,"3":0},"LOPEZ GARCIA VALENTINA":{"1":0,"2":0,"3":0},"CARDENAS, ARACELI":{"1":81500,"2":81500,"3":81500},"MORALES, JUANA":{"1":85500,"2":81500,"3":81500},"MORALES, LAUTARO":{"1":73000,"2":73000,"3":0},"VILLARREAL, MELANIE":{"1":81500,"2":81500,"3":81500},"VERCELLINO IGNACIO":{"1":85500,"2":0,"3":0},"PALACIOS ERNESTINA":{"1":81500,"2":81500,"3":81500},"CASAS, GUILLERMINA":{"1":82500,"2":82500,"3":82500},"DIAZ TORRES, JOSEFINA":{"1":82500,"2":82500,"3":0},"LOPEZ, AGNES":{"1":82500,"2":82500,"3":0},"MICOL, FRANCISCO":{"1":0,"2":0,"3":0},"VITALE GUADALUPE":{"1":133000,"2":82500,"3":82500},"CAMACHO AMPARO":{"1":40500,"2":40500,"3":0},"CANABIDES, ALLEGRA":{"1":40500,"2":40500,"3":40500},"FERNANDEZ AMARELIS":{"1":0,"2":42500,"3":42500},"LUNA, SANTINO":{"1":40500,"2":40500,"3":0},"NUNEZ, ALEXANDER":{"1":40500,"2":40500,"3":40500},"QUIROGA AMPARO":{"1":40500,"2":40500,"3":40500},"SOSA, SANTIAGO":{"1":40500,"2":40500,"3":40500},"TOLABA CARABAJAL KARLA ARIANA":{"1":40500,"2":40500,"3":40500},"ZARATE LUCIA":{"1":40500,"2":40500,"3":40000},"ALVAREZ LOURDES":{"1":40500,"2":40500,"3":40500},"CABRERA AMADEO BENICIO":{"1":42500,"2":42500,"3":0},"GUANCA PATRICIO MATIAS FEDERICO":{"1":40500,"2":40500,"3":0},"CARRASCO, GAEL TIZIANO":{"1":40500,"2":42500,"3":0},"FLIA AMADO RUSSO":{"1":155500,"2":155500,"3":0},"FLIA BRITO":{"1":132500,"2":144500,"3":132500},"FLIA COTINI":{"1":100000,"2":100000,"3":0},"FLIA CAYO E Y RAFAELA":{"1":101500,"2":101500,"3":101500},"FLIA CAYO A Y TAIEL":{"1":133000,"2":267000,"3":0},"FLIA DIAZ MORALES":{"1":95000,"2":95000,"3":0},"FLIA LACURI":{"1":87000,"2":87000,"3":0},"FLIA MAMANI RUIZ":{"1":156500,"2":156500,"3":0},"FLIA MARTINEZ":{"1":82000,"2":75500,"3":0},"FLIA MOYA":{"1":0,"2":144500,"3":0},"FLIA ORTEGA":{"1":0,"2":0,"3":0},"FLIA RAMIREZ ORTUNO":{"1":92500,"2":92500,"3":92500},"FLIA RIVERO":{"1":132500,"2":132500,"3":0},"FLIA ROSAS":{"1":170500,"2":170500,"3":170500},"FLIA RUANO":{"1":89000,"2":89000,"3":89000},"FLIA OLIVEIRA BEJARANO":{"1":0,"2":118500,"3":119000},"FLIA SANTAFE":{"1":101500,"2":101500,"3":101500},"FLIA GITIAN":{"1":87000,"2":261000,"3":128000},"FLIA SARAVIA":{"1":127000,"2":127000,"3":127000},"FLIA SUAREZ":{"1":87000,"2":87000,"3":87000},"FLIA TACTAGI":{"1":132500,"2":132500,"3":132500},"FLIA TEJERINA":{"1":133000,"2":133000,"3":133000},"FLIA TOLABA":{"1":0,"2":202000,"3":106000},"FLIA VACA MONASTEROLO":{"1":156000,"2":156000,"3":156000},"FLIA VERCELLINO R":{"1":87000,"2":87000,"3":89000},"FLIA VILLAFANE GUITIAN":{"1":101500,"2":101500,"3":101500},"FLIA LIENDRO":{"1":167500,"2":167500,"3":167500},"FLIA CARI":{"1":101200,"2":97000,"3":0},"FLIA RIOS":{"1":132500,"2":132500,"3":0},"FLIA MARTINEZ ISAIAS TOBIAS":{"1":52500,"2":52500,"3":52500},"FLIA GASPAR GUITIAN":{"1":0,"2":0,"3":0},"FLIA FECCIA":{"1":91500,"2":91500,"3":91500},"FLIA RIOS THIAGO RUTH":{"1":154000,"2":138500,"3":0},"FLIA CASIMIRO":{"1":118000,"2":129000,"3":0},"ANTUNA MAITENA":{"1":56000,"2":50000,"3":50000},"CABRAL SIMON":{"1":56000,"2":56000,"3":56000},"CARDENAS, MAILEN":{"1":0,"2":0,"3":0},"CRUZ, LUDMILA":{"1":0,"2":0,"3":0},"GUANCA, YAHIR":{"1":56000,"2":56000,"3":0},"SORIA LIENDRO, LIA":{"1":56000,"2":56000,"3":56000},"CRUZ, EMA ISABELLA":{"1":56000,"2":5950,"3":0},"ROJAS, JAZMIN":{"1":0,"2":56000,"3":56000},"REALES, LAUTARO":{"1":59000,"2":59000,"3":0},"SEGURA, VICTORIA":{"1":56000,"2":56000,"3":0},"SOTILLO CATALINA":{"1":59000,"2":56000,"3":0},"YAPURA, BAUTISTA":{"1":56000,"2":50000,"3":50000},"ROBLEDO MAXIMO":{"1":56000,"2":56000,"3":56000},"LAIME, DAIANA":{"1":56000,"2":56000,"3":112000},"ORELLANA, ORIANA":{"1":56000,"2":56000,"3":56000},"RICCO, TIZIANO":{"1":56000,"2":56000,"3":112000},"RODRIGUEZ, GENESIS":{"1":56000,"2":56000,"3":56000},"TOLABA, JEREMIAS":{"1":56000,"2":56000,"3":56000},"ALCALA BAUTISTA":{"1":56000,"2":56000,"3":56000},"MOLINA GUADALUPE":{"1":0,"2":0,"3":0},"CARRASCO, MATEO":{"1":45500,"2":45500,"3":45500},"CESPEDES PUPPI, JUAN EMILIO":{"1":45500,"2":45500,"3":45500},"CHOQUE JESUS GABRIEL":{"1":45500,"2":48000,"3":0},"GARCIA CARBAJAL, VALENTINO GABRIEL":{"1":45500,"2":0,"3":0},"FLORES LUCAS":{"1":45500,"2":48000,"3":45500},"GERON CARMEN":{"1":0,"2":96000,"3":0},"GUTIERREZ, EMMA":{"1":45500,"2":45500,"3":45500},"MONTES, LOLA":{"1":45500,"2":45500,"3":45000},"PARRILLA, VALENTINA":{"1":45500,"2":45500,"3":45500},"POSADAS, JEREMIAS":{"1":45500,"2":45500,"3":45500},"RIVERO, AGUSTIN":{"1":45500,"2":45500,"3":0},"SANGUEZO MIRANDA, LUZ":{"1":45500,"2":91000,"3":45500},"TERCERO, MATEO":{"1":48000,"2":0,"3":0},"VEDIA, FELIPE":{"1":45500,"2":45500,"3":45500},"VELA, NAHIARA":{"1":45500,"2":45500,"3":0},"ZARATE FRANCESCA":{"1":45500,"2":45500,"3":0},"NERI SALVADOR":{"1":45500,"2":45500,"3":0},"CARMEN GUILLERMINA":{"1":48000,"2":45500,"3":0},"ABALOS, AYLEN":{"1":50500,"2":0,"3":50500},"ACOSTA MIA":{"1":50500,"2":50500,"3":50500},"AGUILERA, MIA":{"1":50500,"2":50500,"3":0},"ANTONELLI, DONATO":{"1":50500,"2":50500,"3":0},"CAMPOS GIOVANI":{"1":0,"2":0,"3":0},"CASTRO, AGUSTIN":{"1":50500,"2":50500,"3":0},"GOMEZ, NAZARENO":{"1":50500,"2":50500,"3":50500},"GUTIERREZ, ZOEMI":{"1":45500,"2":45000,"3":45000},"PERALES, MARIA CECILIA":{"1":50500,"2":50500,"3":0},"PERCINO, NAHIARA":{"1":50500,"2":53000,"3":50500},"TOLABA, ESTEFANIA":{"1":0,"2":53000,"3":0},"TOMASINI AGUSTIN":{"1":50500,"2":50500,"3":50500},"YURKINA, MISAEL":{"1":45000,"2":45500,"3":45500},"VARGAS THIAGO":{"1":0,"2":50500,"3":0},"TAGLIOLI ANA":{"1":53000,"2":50500,"3":50500},"VILCA ESPERANZA":{"1":50500,"2":50500,"3":50500},"FACCHIN, OLIVIA":{"1":50500,"2":50500,"3":50500},"LOPEZ ESTEFANIA":{"1":111000,"2":90000,"3":0},"MANSILLA, ABRIL":{"1":50500,"2":50500,"3":0},"MONDAQUE SABRINA":{"1":50500,"2":50500,"3":50500},"REMENTERIA ISABEL":{"1":93000,"2":50500,"3":50500},"MOSA, TADEO":{"1":50500,"2":50500,"3":50500},"OROZCO, LAUTARO":{"1":50500,"2":50500,"3":50500},"ORTEGA MARCOS":{"1":53000,"2":0,"3":0},"VILLANUEVA CARLOS":{"1":50500,"2":50500,"3":50500},"GUAYMAS ZERPA, CIRO":{"1":45000,"2":45000,"3":45000},"CABELLO ALMA":{"1":0,"2":50500,"3":53000},"FIRME TIZIANO":{"1":53000,"2":50500,"3":50500},"CHAVEZ DI PAULI CATALINA":{"1":29000,"2":27500,"3":27500},"MAMANI, FELICITAS":{"1":27500,"2":29000,"3":0},"ALANCAY DEMIR":{"1":0,"2":27500,"3":0},"RAMPULLA, GINO":{"1":27500,"2":27500,"3":27500},"ZERPA, MATHEO":{"1":24700,"2":24700,"3":24700},"APARICIO ROYANO NAHYARA":{"1":27500,"2":27500,"3":27500},"VILTE PAZ LORENA SOL":{"1":27500,"2":27500,"3":27500},"CORONEL LAUTARO":{"1":29000,"2":27500,"3":27500},"VILLANUEVA FRANCISCO":{"1":29000,"2":25000,"3":27500}};

  const alumnos = await q('SELECT id,nombre FROM alumnos ORDER BY id');
  for (let i = 0; i < pagosHist.length; i++) {
    const p = pagosHist[i];
    const alumno = alumnos[i];
    if (!alumno) continue;
    const nombre = alumno.nombre;
    const fa = FECHAS[nombre]||{};
    const ma = MONTOS[nombre]||{};
    for (let n = 1; n <= 10; n++) {
      const mi = MESES_IDX[n-1];
      if (mi <= mesActual) {
        let estado='pendiente', fp='', mp=0;
        if (n<=3 && p.c[n-1]) { estado='pagada'; fp=fa[String(n)]||''; mp=ma[String(n)]||0; }
        await q('INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [alumno.id,n,estado,fp,mp]);
        if (estado==='pagada') {
          const fecha = fp || `${ANIO()}-0${mi+1}-01`;
          await q('INSERT INTO pagos (fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen) SELECT $1,$2,a.nombre,a.curso,$3,$4,$5,$6 FROM alumnos a WHERE a.id=$2', [fecha,alumno.id,mp,`Cuota ${n} (${MESES_NOMBRE_ALL[n-1]} ${ANIO()})`,'Importado','Importado desde planilla']);
        }
      }
    }
  }
  await q("INSERT INTO config (clave,valor) VALUES ('iniciado','1') ON CONFLICT DO NOTHING");
}

// RUTAS
// Migrar datos a Supabase
app.post('/api/migrar-a-supabase', async (req, res) => {
  const { supabaseUrl } = req.body;
  if (!supabaseUrl) return res.json({ ok: false, error: 'Falta supabaseUrl' });

  try {
    const { Pool: PgPool } = require('pg');
    const dest = new PgPool({ connectionString: supabaseUrl, ssl: { rejectUnauthorized: false } });

    // Crear tablas en destino
    await dest.query(`
      CREATE TABLE IF NOT EXISTS cursos (id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, activo BOOLEAN DEFAULT TRUE);
      CREATE TABLE IF NOT EXISTS alumnos (id SERIAL PRIMARY KEY, nombre TEXT NOT NULL, curso TEXT NOT NULL, cuits TEXT DEFAULT '', precio_normal NUMERIC DEFAULT 0, precio_bonificado NUMERIC DEFAULT 0, activo BOOLEAN DEFAULT TRUE, telefono TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS cuotas (id SERIAL PRIMARY KEY, alumno_id INTEGER NOT NULL, numero_cuota INTEGER NOT NULL, estado TEXT DEFAULT 'pendiente', fecha_pago TEXT DEFAULT '', monto_pagado NUMERIC DEFAULT 0, compensada BOOLEAN DEFAULT FALSE, UNIQUE(alumno_id, numero_cuota));
      CREATE TABLE IF NOT EXISTS pagos (id SERIAL PRIMARY KEY, fecha TEXT NOT NULL, alumno_id INTEGER NOT NULL, alumno_nombre TEXT NOT NULL, curso TEXT NOT NULL, monto NUMERIC NOT NULL, concepto TEXT NOT NULL, medio TEXT NOT NULL, origen TEXT NOT NULL, saldo_favor NUMERIC DEFAULT 0);
      CREATE TABLE IF NOT EXISTS aranceles (id SERIAL PRIMARY KEY, desde TEXT NOT NULL, descripcion TEXT DEFAULT '', creado TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS aranceles_precios (id SERIAL PRIMARY KEY, arancel_id INTEGER NOT NULL, alumno_id INTEGER NOT NULL, precio_normal NUMERIC DEFAULT 0, precio_bonificado NUMERIC DEFAULT 0);
      CREATE TABLE IF NOT EXISTS config (clave TEXT PRIMARY KEY, valor TEXT);
    `);

    // Exportar datos del origen
    const cursos = await q('SELECT * FROM cursos ORDER BY id');
    const alumnos = await q('SELECT * FROM alumnos ORDER BY id');
    const cuotas = await q('SELECT * FROM cuotas ORDER BY id');
    const pagos = await q('SELECT * FROM pagos ORDER BY id');

    // Limpiar destino
    await dest.query('TRUNCATE pagos, cuotas, alumnos, cursos, config RESTART IDENTITY CASCADE');

    // Insertar cursos
    for (const c of cursos) {
      await dest.query('INSERT INTO cursos (id, nombre, activo) VALUES ($1,$2,$3)', [c.id, c.nombre, c.activo]);
    }
    await dest.query(`SELECT setval('cursos_id_seq', (SELECT MAX(id) FROM cursos))`);

    // Insertar alumnos
    for (const a of alumnos) {
      await dest.query('INSERT INTO alumnos (id,nombre,curso,cuits,precio_normal,precio_bonificado,activo,telefono) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [a.id,a.nombre,a.curso,a.cuits,a.precio_normal,a.precio_bonificado,a.activo,a.telefono]);
    }
    await dest.query(`SELECT setval('alumnos_id_seq', (SELECT MAX(id) FROM alumnos))`);

    // Insertar cuotas
    for (const c of cuotas) {
      await dest.query('INSERT INTO cuotas (id,alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [c.id,c.alumno_id,c.numero_cuota,c.estado,c.fecha_pago,c.monto_pagado,c.compensada]);
    }
    await dest.query(`SELECT setval('cuotas_id_seq', (SELECT MAX(id) FROM cuotas))`);

    // Insertar pagos
    for (const p of pagos) {
      await dest.query('INSERT INTO pagos (id,fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen,saldo_favor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [p.id,p.fecha,p.alumno_id,p.alumno_nombre,p.curso,p.monto,p.concepto,p.medio,p.origen,p.saldo_favor]);
    }
    await dest.query(`SELECT setval('pagos_id_seq', (SELECT MAX(id) FROM pagos))`);

    // Marcar como iniciado
    await dest.query("INSERT INTO config (clave,valor) VALUES ('iniciado','true') ON CONFLICT DO NOTHING");

    await dest.end();
    res.json({ ok: true, cursos: cursos.length, alumnos: alumnos.length, cuotas: cuotas.length, pagos: pagos.length });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Exportar todos los datos para migración
app.get('/api/exportar/todo', async (req,res) => {
  const alumnos = await q('SELECT * FROM alumnos ORDER BY id');
  const cuotas = await q('SELECT * FROM cuotas ORDER BY id');
  const pagos = await q('SELECT * FROM pagos ORDER BY id');
  const cursos = await q('SELECT * FROM cursos ORDER BY id');
  const aranceles = await q('SELECT * FROM aranceles ORDER BY id');
  const aranceles_precios = await q('SELECT * FROM aranceles_precios ORDER BY id');
  res.json({ alumnos, cuotas, pagos, cursos, aranceles, aranceles_precios, exportado: new Date().toISOString() });
});

app.get('/api/demo-info', (req,res) => {
  res.json({ demo: DEMO_MODE, maxAlumnos: DEMO_MAX_ALUMNOS });
});

app.get('/api/cursos', async (req,res) => { res.json(await q('SELECT * FROM cursos WHERE activo=TRUE ORDER BY nombre')); });
// --- Mora ---
app.get('/api/mora', async (req,res) => {
  const pct = await getMoraPorcentaje();
  res.json({ok:true, porcentaje:pct});
});

app.post('/api/mora', async (req,res) => {
  const {porcentaje} = req.body;
  const pct = parseFloat(porcentaje);
  if (isNaN(pct) || pct < 0 || pct > 100) return res.json({ok:false,error:'Porcentaje inválido'});
  await q("INSERT INTO config (clave,valor) VALUES ('mora_porcentaje',$1) ON CONFLICT (clave) DO UPDATE SET valor=$1", [String(pct)]);
  res.json({ok:true});
});

// --- Bonificar mora ---
app.post('/api/bonificar-mora', async (req,res) => {
  const {alumnoId, moraMonto, motivo} = req.body;
  const alumno = await q1('SELECT * FROM alumnos WHERE id=$1', [alumnoId]);
  if (!alumno) return res.json({ok:false, error:'Alumno no encontrado'});
  const fecha = new Date().toLocaleDateString('es-AR');
  const concepto = 'Bonificación de mora'+(motivo?' — '+motivo:'');
  // Registrar como pago especial de mora bonificada en pagos
  await q('INSERT INTO pagos (fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [fecha, alumnoId, alumno.nombre, alumno.curso, 0, concepto, 'Bonificación', 'Admin']);
  res.json({ok:true});
});

// --- Vencimientos bonificado ---
app.get('/api/vencimientos', async (req,res) => {
  const v = await getVencimientos();
  res.json({ok:true, vencimientos:v});
});

app.post('/api/vencimientos', async (req,res) => {
  const {vencimientos} = req.body;
  if (!Array.isArray(vencimientos) || vencimientos.length !== 10) return res.json({ok:false,error:'Array de 10 fechas requerido'});
  await q("INSERT INTO config (clave,valor) VALUES ('vencimientos_bonif',$1) ON CONFLICT (clave) DO UPDATE SET valor=$1", [JSON.stringify(vencimientos)]);
  res.json({ok:true});
});

app.post('/api/cursos', async (req,res) => { const r=await q('INSERT INTO cursos (nombre) VALUES ($1) RETURNING id',[req.body.nombre.trim().toUpperCase()]); res.json({ok:true,id:r[0].id}); });
app.delete('/api/cursos/:id', async (req,res) => { await q('UPDATE cursos SET activo=FALSE WHERE id=$1',[req.params.id]); res.json({ok:true}); });

app.get('/api/alumnos', async (req,res) => {
  // El precio que se muestra y se cobra es el de la vigencia que rige hoy (la misma tabla que usa
  // la cuenta corriente), no una copia que pueda haber quedado desactualizada.
  const alumnos = await q('SELECT * FROM alumnos ORDER BY nombre');
  const v = await vigenciaActual();
  if (v) {
    const filas = await q('SELECT alumno_id,precio_normal,precio_bonificado FROM aranceles_precios WHERE arancel_id=$1', [v.id]);
    const m = {}; filas.forEach(f => { m[f.alumno_id] = f; });
    alumnos.forEach(a => { const f = m[a.id]; if (f) { a.precio_normal = f.precio_normal; a.precio_bonificado = f.precio_bonificado; } });
  }
  res.json(alumnos);
});
app.post('/api/alumnos', async (req,res) => {
  // Límite demo
  if (DEMO_MODE) {
    const count = await q1('SELECT COUNT(*) as n FROM alumnos WHERE activo=TRUE');
    if (parseInt(count?.n||0) >= DEMO_MAX_ALUMNOS) {
      return res.json({ ok: false, error: `Versión demo limitada a ${DEMO_MAX_ALUMNOS} alumnos` });
    }
  }
  const {nombre:nombreIn,apellidos:apIn,nombres:noIn,documento,curso,cuits,precio_normal,precio_bonificado,telefono,persona_id:personaIn,precio_especial:espIn,integrantes:intIn}=req.body;
  const sp=(apIn!==undefined&&String(apIn).trim())?{apellidos:String(apIn).trim().toUpperCase(),nombres:String(noIn||'').trim().toUpperCase()}:splitNombre(nombreIn);
  const nombre=(apIn!==undefined&&String(apIn).trim())?componerNombre(sp.apellidos,sp.nombres):String(nombreIn||'');
  const r=await q('INSERT INTO alumnos (nombre,apellidos,nombres,documento,curso,cuits,precio_normal,precio_bonificado,telefono,nombre_revisado,precio_especial,integrantes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id',[nombre.trim().toUpperCase(),sp.apellidos,sp.nombres,String(documento||'').replace(/\D/g,''),curso,cuits||'',precio_normal||0,precio_bonificado||0,telefono||'',apIn!==undefined,!!espIn||curso==='FAMILIA',String(intIn||'').trim()]);
  await q('UPDATE alumnos SET persona_id=COALESCE($2,id) WHERE id=$1',[r[0].id, parseInt(personaIn)||null]);
  await generarCuotas(r[0].id);
  // Agregarlo también a la vigencia de precios más reciente, si existe — si no, un alumno
  // nuevo queda invisible en "Tabla de precios vigente" hasta que se cree la próxima vigencia.
  const ultimoArancel = await q1('SELECT id FROM aranceles ORDER BY desde DESC LIMIT 1');
  if (ultimoArancel) {
    await q('INSERT INTO aranceles_precios (arancel_id,alumno_id,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4)',
      [ultimoArancel.id, r[0].id, precio_normal||0, precio_bonificado||0]);
  }
  res.json({ok:true,id:r[0].id});
});
// Vigencia que rige hoy: la más reciente cuya fecha "desde" ya pasó.
async function vigenciaActual() {
  const hoy = new Date().toISOString().slice(0,10);
  // Si el año todavía no empezó (ninguna vigencia desde <= hoy), rige la primera del año.
  return (await q1("SELECT id,desde FROM aranceles WHERE desde <= $1 ORDER BY desde DESC LIMIT 1", [hoy]))
      || (await q1("SELECT id,desde FROM aranceles ORDER BY desde ASC LIMIT 1"));
}

// Mantiene alineados el precio "plano" del alumno y la fila de la vigencia que rige HOY
// (aranceles_precios), que es la que usa la cuenta corriente. Sin esto, editar un alumno cambiaba
// un valor y la cuenta corriente seguía leyendo el otro.
async function sincronizarVigenciaActual(alumnoId, pn, pb) {
  const v = await vigenciaActual();
  if (!v) return;
  const ex = await q1('SELECT id FROM aranceles_precios WHERE arancel_id=$1 AND alumno_id=$2', [v.id, alumnoId]);
  if (ex) await q('UPDATE aranceles_precios SET precio_normal=$1,precio_bonificado=$2 WHERE arancel_id=$3 AND alumno_id=$4', [pn, pb, v.id, alumnoId]);
  else await q('INSERT INTO aranceles_precios (arancel_id,alumno_id,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4)', [v.id, alumnoId, pn, pb]);
  _vigCache = null;
}

app.put('/api/alumnos/:id', async (req,res) => {
  const {nombre:nombreIn,apellidos:apIn,nombres:noIn,documento,curso,cuits,precio_normal,precio_bonificado,telefono,precio_especial:espIn,integrantes:intIn}=req.body;
  const alumnoId=parseInt(req.params.id);
  const conIdentidad = apIn!==undefined && String(apIn).trim();
  const nombre = conIdentidad ? componerNombre(String(apIn).trim().toUpperCase(), String(noIn||'').trim().toUpperCase()) : String(nombreIn||'');
  const pb=parseFloat(precio_bonificado)||0;
  const pn=parseFloat(precio_normal)||0;
  const previo = await q1('SELECT precio_normal,precio_bonificado FROM alumnos WHERE id=$1',[alumnoId]);
  await q('UPDATE alumnos SET nombre=$1,curso=$2,cuits=$3,precio_normal=$4,precio_bonificado=$5,telefono=$6,precio_especial=COALESCE($8,precio_especial),integrantes=COALESCE($9,integrantes) WHERE id=$7',[nombre.trim().toUpperCase(),curso,cuits||'',pn,pb,telefono||'',alumnoId,(espIn===undefined?null:(!!espIn||curso==='FAMILIA')),(intIn===undefined?null:String(intIn||'').trim())]);
  if (conIdentidad) {
    const actual = await q1('SELECT nombre_original, nombre FROM alumnos WHERE id=$1',[alumnoId]);
    await q('UPDATE alumnos SET apellidos=$1,nombres=$2,documento=$3,nombre_revisado=TRUE WHERE id=$4',[String(apIn).trim().toUpperCase(),String(noIn||'').trim().toUpperCase(),String(documento||'').replace(/\D/g,''),alumnoId]);
    await q('UPDATE pagos SET alumno_nombre=$1 WHERE alumno_id=$2',[nombre.trim().toUpperCase(),alumnoId]);
  }
  if (!previo || parseFloat(previo.precio_normal)!==pn || parseFloat(previo.precio_bonificado)!==pb) await sincronizarVigenciaActual(alumnoId, pn, pb);
  
  // Recalcular estado de cuotas según nuevo precio
  // Si monto_pagado >= precio_bonificado → pagada
  // Si 0 < monto_pagado < precio_bonificado → pendiente (parcial)
  // Si monto_pagado = 0 → pendiente
  const cuotas = await q('SELECT * FROM cuotas WHERE alumno_id=$1', [alumnoId]);
  const vencimientos = await getVencimientos();
  for (const c of cuotas) {
    const mp = parseFloat(c.monto_pagado)||0;
    if (mp <= 0) continue;
    // Determinar precio correcto según fecha de pago
    let precioRef = pn;
    if (c.fecha_pago && vencimientos[c.numero_cuota-1]) {
      const venc = vencimientos[c.numero_cuota-1];
      const [dv,mv,yv] = venc.split('/');
      const dVenc = new Date(parseInt(yv),parseInt(mv)-1,parseInt(dv),23,59,59);
      let dp;
      if (String(c.fecha_pago).includes('/')) {
        const [d,m,y]=String(c.fecha_pago).split('/');
        dp=new Date(parseInt(y),parseInt(m)-1,parseInt(d),12);
      } else {
        const pts=String(c.fecha_pago).split('-');
        dp=new Date(parseInt(pts[0]),parseInt(pts[1])-1,parseInt(pts[2]),12);
      }
      precioRef = dp<=dVenc ? pb : pn;
    }
    const nuevoEstado = mp >= precioRef ? 'pagada' : 'pendiente';
    if (nuevoEstado !== c.estado) {
      await q('UPDATE cuotas SET estado=$1 WHERE id=$2', [nuevoEstado, c.id]);
    }
  }
  
  res.json({ok:true});
});
app.patch('/api/alumnos/:id/baja', async (req,res) => { await q('UPDATE alumnos SET activo=FALSE WHERE id=$1',[req.params.id]); res.json({ok:true}); });
app.patch('/api/alumnos/:id/alta', async (req,res) => { await q('UPDATE alumnos SET activo=TRUE WHERE id=$1',[req.params.id]); res.json({ok:true}); });

app.get('/api/cuotas/:alumnoId', async (req,res) => { res.json(await q('SELECT * FROM cuotas WHERE alumno_id=$1 ORDER BY numero_cuota',[req.params.alumnoId])); });

app.get('/api/pagos', async (req,res) => { res.json(await q('SELECT * FROM pagos ORDER BY id DESC')); });
// Solo lectura — para inspeccionar el concepto real de los pagos de un alumno puntual
app.get('/api/alumno/:id/pagos-raw', async (req,res) => {
  const pagos = await q('SELECT id,fecha,monto,concepto,medio,origen FROM pagos WHERE alumno_id=$1 ORDER BY fecha,id', [req.params.id]);
  res.json({ ok:true, pagos });
});
// Solo lectura — ver tal cual quedó guardada la tabla cuotas de un alumno, para comparar
// contra lo que muestra la cuenta corriente (que se recalcula siempre en vivo)
app.get('/api/alumno/:id/cuotas-raw', async (req,res) => {
  const cuotas = await q('SELECT numero_cuota,estado,monto_pagado,fecha_pago,compensada FROM cuotas WHERE alumno_id=$1 ORDER BY numero_cuota', [req.params.id]);
  res.json({ ok:true, cuotas });
});
// Precio de este alumno en cada vigencia (ya resuelto, con su precio actual como respaldo
// si no tiene fila propia en esa vigencia) — para que la cuenta corriente del frontend use
// el precio que regía en la fecha de cada cuota, no el precio de hoy.
app.get('/api/alumno/:id/vigencias-precios', async (req,res) => {
  const alumno = await q1('SELECT * FROM alumnos WHERE id=$1', [req.params.id]);
  if (!alumno) return res.json({ ok:false, error:'Alumno no encontrado' });
  const vigencias = await q('SELECT id,desde FROM aranceles ORDER BY desde ASC');
  const resultado = [];
  for (const v of vigencias) {
    const row = await q1('SELECT precio_normal,precio_bonificado FROM aranceles_precios WHERE arancel_id=$1 AND alumno_id=$2', [v.id, req.params.id]);
    resultado.push({
      desde: v.desde,
      precio_normal: row ? parseFloat(row.precio_normal)||0 : parseFloat(alumno.precio_normal)||0,
      precio_bonificado: row ? parseFloat(row.precio_bonificado)||0 : parseFloat(alumno.precio_bonificado)||0
    });
  }
  res.json({ ok:true, vigencias: resultado });
});
// Solo lectura — buscar un alumno por nombre (activo o no) y ver en qué vigencias de
// precios tiene fila, para diagnosticar por qué no aparece en "Tabla de precios vigente"
app.get('/api/buscar-alumno', async (req,res) => {
  const nombre = (req.query.nombre || '').toUpperCase();
  if (!nombre) return res.json({ ok:false, error:'Falta ?nombre=' });
  const alumnos = await q("SELECT id,nombre,curso,activo,precio_normal,precio_bonificado,precio_especial FROM alumnos WHERE UPPER(nombre) LIKE $1", ['%'+nombre+'%']);
  const resultado = [];
  for (const a of alumnos) {
    const vigencias = await q(
      `SELECT ar.id, ar.desde, ap.precio_normal, ap.precio_bonificado FROM aranceles ar
       JOIN aranceles_precios ap ON ap.arancel_id=ar.id AND ap.alumno_id=$1
       ORDER BY ar.desde DESC`, [a.id]
    );
    resultado.push({ ...a, enVigencias: vigencias });
  }
  res.json({ ok:true, resultado });
});
app.get('/api/exportar/pagos', async (req,res) => { res.json(await q('SELECT * FROM pagos ORDER BY id')); });

// Recalcula saldo_favor real de un alumno a partir de sus pagos y cuotas actuales
async function recalcularSaldoFavor(alumnoId) {
  // Las bonificaciones ("medio='Bonificación'") registran perdón de deuda, no plata real cobrada.
  // Si se suman acá como si fueran plata, aparece un "saldo a favor" fantasma.
  const totalPagado = parseFloat((await q1("SELECT COALESCE(SUM(monto),0) as t FROM pagos WHERE alumno_id=$1 AND medio != 'Bonificación'",[alumnoId]))?.t||0);
  const cuotas = await q('SELECT * FROM cuotas WHERE alumno_id=$1',[alumnoId]);
  const totalAplicado = cuotas.reduce((s,c)=>s+parseFloat(c.monto_pagado||0),0);
  const saldo = Math.max(0, totalPagado - totalAplicado);
  await q('UPDATE alumnos SET saldo_favor=$1 WHERE id=$2', [saldo, alumnoId]);
  return saldo;
}

// Pagos de tipo "Bonificación" (creados por /api/bonificar o /api/bonificar-mora) registran
// el perdón de una cuota como un pago de $0 (o del monto que se decida perdonar) con
// concepto "Cuota N (Mes) — Bonificada...". NO son plata real que compita por "disponible"
// como un pago cualquiera: si los tratáramos así, al no alcanzar el precio de la cuota el
// motor la devolvería a "pendiente" y la bonificación otorgada se perdería. Se detectan acá
// y se aplican aparte, DESPUÉS de resolver las cuotas con la plata real.
function detectarBonificaciones(pagos) {
  const map = {};
  for (const p of pagos) {
    if (p.medio !== 'Bonificación') continue;
    const conc = p.concepto || '';
    const m = conc.match(/cuota\s+(\d+)/i);
    if (!m) continue;
    const num = parseInt(m[1]);
    if (num < 1 || num > 10) continue;
    const fecha = normalizarFechaAR(String(p.fecha).split(' ')[0]);
    const monto = parseFloat(p.monto) || 0;
    if (!map[num]) map[num] = { monto: 0, fecha };
    map[num].monto += monto;
  }
  return map;
}

// Resincroniza las cuotas de un alumno a partir del CONCEPTO de sus pagos reales —
// la misma lógica que arma la cuenta corriente en el frontend (cuál cuota menciona cada
// pago, y el sobrante como compensación en la siguiente). Reemplaza el criterio cronológico
// "a la cuota pendiente más vieja" que usaba antes, para que cuenta corriente, reporte de
// deuda y saldo a favor sean siempre el mismo número, calculado de la misma forma.
async function resincronizarAlumnoDesdeConceptos(alumnoId, alumno, vencimientos) {
  const pagosCompletos = await q('SELECT * FROM pagos WHERE alumno_id=$1', [alumnoId]);
  if (!pagosCompletos.length) return { ok:false, error:'No hay pagos registrados' };
  const bonificaciones = detectarBonificaciones(pagosCompletos);
  const pagos = pagosCompletos.filter(p => p.medio !== 'Bonificación');

  function parseFechaLocal(f) {
    const s = normalizarFechaAR(String(f||'').split(' ')[0]);
    const p = s.split('/');
    if (p.length===3) return new Date(parseInt(p[2]), parseInt(p[1])-1, parseInt(p[0]));
    return new Date(0);
  }
  pagos.sort((a,b) => parseFechaLocal(a.fecha) - parseFechaLocal(b.fecha) || a.id - b.id);

  const preciosPorFecha = await getPreciosPorFecha(alumnoId, alumno);
  function precioBonifDe(num) { return preciosPorFecha(vencimientos[num-1]).precio_bonificado; }
  function precioNormalDe(num) { return preciosPorFecha(vencimientos[num-1]).precio_normal; }

  function dVencDe(num) {
    const venc = vencimientos[num-1];
    if (!venc) return null;
    const [dv,mv,yv] = venc.split('/');
    return new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23,59,59);
  }
  function esATiempoDe(num, fechaStr) {
    const dVenc = dVencDe(num);
    if (!dVenc) return false;
    return parseFechaLocal(fechaStr) <= dVenc;
  }

  // ---- PASE 1: repartir cada pago entre las cuotas que menciona su concepto ----
  // Se usa el precio NORMAL (el techo más alto posible) como tope provisorio para no
  // cortarle plata de más a una cuota antes de saber si en definitiva le corresponde
  // bonificado o normal — eso recién se resuelve en el Pase 2.
  const aportes = {};
  for (let n=1;n<=10;n++) aportes[n] = [];

  for (const pago of pagos) {
    const conc = pago.concepto || '';
    const montoTotal = parseFloat(pago.monto) || 0;
    const fechaP = normalizarFechaAR(String(pago.fecha).split(' ')[0]);
    const cuotasEnConc = [];
    const reg = /cuota\s+(\d+)/gi;
    let m;
    while ((m = reg.exec(conc)) !== null) {
      const num = parseInt(m[1]);
      if (num>=1 && num<=10 && cuotasEnConc.indexOf(num)<0) cuotasEnConc.push(num);
    }
    if (cuotasEnConc.length === 0) {
      // Sin ninguna cuota mencionada (ej. "Saldo a favor: $X" cargado a mano): en vez de
      // mandarlo siempre a la cuota 1, recorrer desde la 1 en adelante y aplicarlo a la
      // primera que todavía tenga lugar en esa fecha — igual que el reordenamiento por fecha.
      let restanteSC = montoTotal;
      for (let numSC=1; numSC<=10 && restanteSC > 0.5; numSC++) {
        const yaAsignadoATiempoSC = aportes[numSC].filter(x=>esATiempoDe(numSC,x.fecha)).reduce((s,x)=>s+x.monto,0);
        const yaAsignadoSC = aportes[numSC].reduce((s,x)=>s+x.monto,0);
        const disponibleSC = (yaAsignadoATiempoSC >= precioBonifDe(numSC) - 1) ? 0 : Math.max(0, precioNormalDe(numSC) - yaAsignadoSC);
        const montoEstaSC = Math.min(disponibleSC, restanteSC);
        if (montoEstaSC > 0.5) aportes[numSC].push({monto:montoEstaSC, fecha:fechaP});
        restanteSC -= montoEstaSC;
      }
      if (restanteSC > 0.5) aportes[10].push({monto:restanteSC, fecha:fechaP});
      continue;
    }
    let restante = montoTotal;
    const parcialMatch = conc.match(/pago parcial [$]?([0-9.,]+)/i);
    for (let idx=0; idx<cuotasEnConc.length; idx++) {
      if (restante <= 0) break;
      const num = cuotasEnConc[idx];
      const eUltima = idx===cuotasEnConc.length-1;
      let montoEsta;
      let esParcialIncompleta = false;
      if (eUltima && parcialMatch) {
        // El texto declara explícitamente cuánto va a esta cuota — se respeta tal cual.
        montoEsta = parseFloat(parcialMatch[1].replace(/\./g,'').replace(',','.')) || restante;
        montoEsta = Math.min(montoEsta, restante);
        if (montoEsta < restante) esParcialIncompleta = true;
      } else {
        // Cerrada de verdad solo si lo que juntó A TIEMPO ya alcanza el bonificado — recién
        // ahí se bloquea. Si el bonificado se completó con plata tardía, todavía puede
        // necesitar más (hasta el normal), así que sigue aceptando.
        const yaAsignadoATiempo = aportes[num].filter(x=>esATiempoDe(num,x.fecha)).reduce((s,x)=>s+x.monto,0);
        const yaAsignado = aportes[num].reduce((s,x)=>s+x.monto,0);
        const disponible = (yaAsignadoATiempo >= precioBonifDe(num) - 1) ? 0 : Math.max(0, precioNormalDe(num) - yaAsignado);
        montoEsta = Math.min(disponible, restante);
      }
      aportes[num].push({monto:montoEsta, fecha:fechaP});
      restante -= montoEsta;
      if (esParcialIncompleta) {
        // No debe pasar de largo a la cuota siguiente: el texto dice que ÉSTA sigue
        // debiendo, así que el resto del pago se queda acá — sin pasarse del bonificado,
        // para no cerrarla por error.
        const disponibleSinCerrar = Math.max(0, precioBonifDe(num) - 1 - aportes[num].reduce((s,x)=>s+x.monto,0));
        const aAgregar = Math.min(disponibleSinCerrar, restante);
        aportes[num].push({monto:aAgregar, fecha:fechaP});
        restante -= aAgregar;
      }
    }
    if (restante > 0.5) {
      const ultima = cuotasEnConc[cuotasEnConc.length-1];
      // No volcar todo en una sola cuota siguiente sin revisar si ella misma tiene lugar —
      // seguir en cadena, cuota por cuota, hasta encontrar dónde realmente entra.
      for (let numSig=ultima+1; numSig<=10 && restante > 0.5; numSig++) {
        const yaAsignadoATiempoSig = aportes[numSig].filter(x=>esATiempoDe(numSig,x.fecha)).reduce((s,x)=>s+x.monto,0);
        const yaAsignadoSig = aportes[numSig].reduce((s,x)=>s+x.monto,0);
        const disponibleSig = (yaAsignadoATiempoSig >= precioBonifDe(numSig) - 1) ? 0 : Math.max(0, precioNormalDe(numSig) - yaAsignadoSig);
        const montoEstaSig = Math.min(disponibleSig, restante);
        if (montoEstaSig > 0.5) aportes[numSig].push({monto:montoEstaSig, fecha:fechaP});
        restante -= montoEstaSig;
      }
      if (restante > 0.5) aportes[10].push({monto:restante, fecha:fechaP});
    }
  }

  // ---- PASE 2: por cada cuota, ¿lo que llegó A TIEMPO alcanza el bonificado? ----
  // Si sí: cierra bonificada, y todo lo que sobre (lo que llegó a tiempo de más, más
  // cualquier pago tardío) viaja a la cuota siguiente. Si no llegó a tiempo pero el total
  // (a tiempo + tardío) alcanza el normal: cierra a precio normal, con el mismo traspaso
  // de sobrante. Si ni así se completa: queda pendiente con lo que efectivamente se juntó.
  const resultado = {};
  for (let n=1;n<=10;n++) resultado[n] = {monto:0, fecha:null, estado:'pendiente'};

  for (let n=1;n<=10;n++) {
    const lista = aportes[n];
    if (!lista.length) continue;
    lista.sort((a,b)=> parseFechaLocal(a.fecha) - parseFechaLocal(b.fecha));

    const esGratis = n===10 && await cuota10Gratis(alumnoId, alumno);
    if (esGratis) { resultado[n] = {monto:0, fecha:lista[0].fecha, estado:'pagada'}; continue; }

    const precioBonifN = precioBonifDe(n);
    // "Todo el mes bonificado": el techo alto es igual al bonificado, no hay precio normal distinto
    const precioNormalN = MESES_TODO_EL_MES.includes(n) ? precioBonifDe(n) : precioNormalDe(n);

    const vencN = vencimientos[n-1];
    let dVenc = null;
    if (vencN) {
      const [dv,mv,yv] = vencN.split('/');
      dVenc = new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23,59,59);
    }
    function esATiempo(fechaStr) {
      if (!dVenc) return false;
      const p = String(fechaStr).split('/');
      const d = new Date(parseInt(p[2]), parseInt(p[1])-1, parseInt(p[0]), 12);
      return d <= dVenc;
    }

    const aTiempoSum = lista.filter(x=>esATiempo(x.fecha)).reduce((s,x)=>s+x.monto,0);
    const totalTodo = lista.reduce((s,x)=>s+x.monto,0);
    const primeraFecha = lista[0].fecha;
    let exceso = 0;

    if (aTiempoSum >= precioBonifN - 1) {
      resultado[n] = {monto:precioBonifN, fecha:primeraFecha, estado:'pagada'};
      exceso = totalTodo - precioBonifN;
    } else if (totalTodo >= precioNormalN - 1) {
      resultado[n] = {monto:precioNormalN, fecha:primeraFecha, estado:'pagada'};
      exceso = totalTodo - precioNormalN;
    } else {
      // Cuota que queda pendiente: su fecha es la del ÚLTIMO aporte (cuando se completó lo que se pudo pagar),
      // no la del primero (puede ser un sobrante arrastrado de una cuota anterior). De esa fecha depende si el
      // saldo que falta se cobra a precio bonificado o normal en el reporte de deuda.
      resultado[n] = {monto:totalTodo, fecha:lista[lista.length-1].fecha, estado:'pendiente'};
    }
    if (exceso > 0.5 && n < 10) {
      aportes[n+1].push({monto:exceso, fecha:lista[lista.length-1].fecha});
    }
  }

  // ---- Aplicar bonificaciones: fuerzan 'pagada' sin exigir que se alcance el precio,
  // conservando la plata real ya acumulada (si había un pago parcial antes de bonificar).
  for (const numStr in bonificaciones) {
    const n = parseInt(numStr);
    const b = bonificaciones[n];
    resultado[n] = { monto: resultado[n].monto, fecha: resultado[n].fecha || b.fecha, estado: 'pagada' };
  }

  // ---- Persistir ----
  await q('UPDATE cuotas SET estado=$1, monto_pagado=0, fecha_pago=$2 WHERE alumno_id=$3', ['pendiente','',alumnoId]);
  for (let n=1;n<=10;n++) {
    const r = resultado[n];
    if (r.monto <= 0 && r.estado !== 'pagada') continue;
    const existente = await q1('SELECT id FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2', [alumnoId, n]);
    if (existente) {
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4', [r.estado, r.fecha||'', r.monto, existente.id]);
    } else {
      await q('INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,false)', [alumnoId, n, r.estado, r.fecha||'', r.monto]);
    }
  }
  // Limpieza: sacar cuotas de meses que todavia no llegaron y quedaron en $0 (restos de
  // una resincronizacion anterior, ej. una corrida con una version vieja del motor)
  const mesActualLimpieza = mesDelAnio();
  for (let n=1;n<=10;n++) {
    if (MESES_IDX[n-1] > mesActualLimpieza) {
      await q('DELETE FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2 AND monto_pagado<=0', [alumnoId, n]);
    }
  }
  return { ok:true, pagosReaplicados: pagos.length };
}

// Solo lectura — calcula, PARA CADA ALUMNO, el resultado de los dos métodos de reordenar
// (por concepto y por fecha) sin guardar nada en la base, y devuelve en cuáles difieren.
// Sirve para estimar el impacto de correr "Reordenar todos por fecha" antes de aplicarlo.
function b_fecha(b){ return b ? b.fecha : null; }
async function calcularResultadoPuro(pagosOriginal, alumno, alumnoId, vencimientos, porFecha) {
  const bonificaciones = detectarBonificaciones(pagosOriginal);
  const pagos = pagosOriginal.filter(p => p.medio !== 'Bonificación');
  function parseFechaLocal(f) {
    const s = normalizarFechaAR(String(f||'').split(' ')[0]);
    const p = s.split('/');
    if (p.length===3) return new Date(parseInt(p[2]), parseInt(p[1])-1, parseInt(p[0]));
    return new Date(0);
  }
  pagos.sort((a,b) => parseFechaLocal(a.fecha) - parseFechaLocal(b.fecha) || a.id - b.id);
  const preciosPorFecha = await getPreciosPorFecha(alumnoId, alumno);
  function precioBonifDe(num) { return preciosPorFecha(vencimientos[num-1]).precio_bonificado; }
  function precioNormalDe(num) { return preciosPorFecha(vencimientos[num-1]).precio_normal; }
  function dVencDe(num) {
    const venc = vencimientos[num-1];
    if (!venc) return null;
    const [dv,mv,yv] = venc.split('/');
    return new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23,59,59);
  }
  function esATiempoDe(num, fechaStr) {
    const dVenc = dVencDe(num);
    if (!dVenc) return false;
    return parseFechaLocal(fechaStr) <= dVenc;
  }
  const aportes = {};
  for (let n=1;n<=10;n++) aportes[n] = [];
  // Cuánto cubre un pago de esa fecha en la cuota n: si el pago llega EN FECHA, la cuota se cierra
  // con el precio bonificado (no hace falta más que lo que falta para llegar a él); si llega
  // fuera de fecha, hace falta llegar al precio normal. Así un pago en fecha nunca "rellena"
  // de más una cuota que ya puede cerrar con descuento, y el resto pasa a la cuota siguiente.
  function disponibleDe(num, fechaP) {
    const ya = aportes[num].reduce((s,x)=>s+x.monto,0);
    const yaT = aportes[num].filter(x=>esATiempoDe(num,x.fecha)).reduce((s,x)=>s+x.monto,0);
    if (yaT >= precioBonifDe(num) - 1) return 0;
    if (esATiempoDe(num, fechaP)) return Math.max(0, precioBonifDe(num) - yaT);
    return Math.max(0, (MESES_TODO_EL_MES.includes(num) ? precioBonifDe(num) : precioNormalDe(num)) - ya);
  }
  // Las bonificaciones NO son plata, pero sí cubren parte de la cuota en su fecha: se meten como
  // aporte "bonif" en orden cronológico, para que el pago siguiente no rellene ese hueco.
  const eventos = pagos.slice();
  for (const numStr in bonificaciones) {
    const bn = parseInt(numStr);
    eventos.push({ _bonif:true, _n:bn, monto:bonificaciones[bn].monto, fecha:bonificaciones[bn].fecha, id:1e12+bn });
  }
  // Una bonificación que cubre la cuota ENTERA (perdón total) cierra esa cuota sin importar la fecha
  // en que se cargó: la plata cobrada antes no era para esa cuota. Se aplica antes que los pagos.
  const bonifTotal = new Set();
  for (const numStr in bonificaciones) {
    const bn = parseInt(numStr);
    if (bonificaciones[bn].monto >= precioNormalDe(bn) - 1) bonifTotal.add(bn);
  }
  const eventosOrd = eventos.slice().sort((x,y) => parseFechaLocal(x.fecha) - parseFechaLocal(y.fecha) || x.id - y.id);
  eventos.length = 0;
  eventosOrd.filter(e => e._bonif && bonifTotal.has(e._n)).forEach(e => eventos.push(e));
  eventosOrd.filter(e => !(e._bonif && bonifTotal.has(e._n))).forEach(e => eventos.push(e));
  function aplicarBonif(ev) {
    const n = ev._n, fechaB = normalizarFechaAR(String(ev.fecha).split(' ')[0]);
    const ya = aportes[n].reduce((s,x)=>s+x.monto,0);
    const tope = MESES_TODO_EL_MES.includes(n) ? precioBonifDe(n) : precioNormalDe(n);
    const m = Math.min(parseFloat(ev.monto)||0, Math.max(0, tope - ya));
    if (m > 0.5) aportes[n].push({monto:m, fecha:fechaB, bonif:true});
  }

  if (porFecha) {
    for (const pago of eventos) {
      if (pago._bonif) { aplicarBonif(pago); continue; }
      const montoTotal = parseFloat(pago.monto) || 0;
      const fechaP = normalizarFechaAR(String(pago.fecha).split(' ')[0]);
      let restante = montoTotal;
      for (let num=1; num<=10 && restante > 0.5; num++) {
        const disponible = disponibleDe(num, fechaP);
        const montoEsta = Math.min(disponible, restante);
        if (montoEsta > 0.5) aportes[num].push({monto:montoEsta, fecha:fechaP});
        restante -= montoEsta;
      }
      if (restante > 0.5) aportes[10].push({monto:restante, fecha:fechaP});
    }
  } else {
    for (const pago of eventos) {
      if (pago._bonif) { aplicarBonif(pago); continue; }
      const conc = pago.concepto || '';
      const montoTotal = parseFloat(pago.monto) || 0;
      const fechaP = normalizarFechaAR(String(pago.fecha).split(' ')[0]);
      const cuotasEnConc = [];
      const reg = /cuota\s+(\d+)/gi;
      let m;
      while ((m = reg.exec(conc)) !== null) {
        const num = parseInt(m[1]);
        if (num>=1 && num<=10 && cuotasEnConc.indexOf(num)<0) cuotasEnConc.push(num);
      }
      if (cuotasEnConc.length === 0) {
        let restanteSC = montoTotal;
        for (let numSC=1; numSC<=10 && restanteSC > 0.5; numSC++) {
          const disponibleSC = disponibleDe(numSC, fechaP);
          const montoEstaSC = Math.min(disponibleSC, restanteSC);
          if (montoEstaSC > 0.5) aportes[numSC].push({monto:montoEstaSC, fecha:fechaP});
          restanteSC -= montoEstaSC;
        }
        if (restanteSC > 0.5) aportes[10].push({monto:restanteSC, fecha:fechaP});
        continue;
      }
      let restante = montoTotal;
      const parcialMatch = conc.match(/pago parcial [$]?([0-9.,]+)/i);
      for (let idx=0; idx<cuotasEnConc.length; idx++) {
        if (restante <= 0) break;
        const num = cuotasEnConc[idx];
        const eUltima = idx===cuotasEnConc.length-1;
        let montoEsta;
        let esParcialIncompleta = false;
        if (eUltima && parcialMatch) {
          montoEsta = parseFloat(parcialMatch[1].replace(/\./g,'').replace(',','.')) || restante;
          montoEsta = Math.min(montoEsta, restante);
          if (montoEsta < restante) esParcialIncompleta = true;
        } else {
          const disponible = disponibleDe(num, fechaP);
          montoEsta = Math.min(disponible, restante);
        }
        aportes[num].push({monto:montoEsta, fecha:fechaP});
        restante -= montoEsta;
        if (esParcialIncompleta) {
          const disponibleSinCerrar = Math.max(0, precioBonifDe(num) - aportes[num].reduce((s,x)=>s+x.monto,0));
          const aAgregar = Math.min(disponibleSinCerrar, restante);
          aportes[num].push({monto:aAgregar, fecha:fechaP});
          restante -= aAgregar;
        }
      }
      if (restante > 0.5) {
        const ultima = cuotasEnConc[cuotasEnConc.length-1];
        for (let numSig=ultima+1; numSig<=10 && restante > 0.5; numSig++) {
          const disponibleSig = disponibleDe(numSig, fechaP);
          const montoEstaSig = Math.min(disponibleSig, restante);
          if (montoEstaSig > 0.5) aportes[numSig].push({monto:montoEstaSig, fecha:fechaP});
          restante -= montoEstaSig;
        }
        if (restante > 0.5) aportes[10].push({monto:restante, fecha:fechaP});
      }
    }
  }

  const resultado = {};
  for (let n=1;n<=10;n++) resultado[n] = {monto:0, fecha:null, estado:'pendiente'};
  for (let n=1;n<=10;n++) {
    const lista = aportes[n];
    if (!lista.length) continue;
    lista.sort((a,b)=> parseFechaLocal(a.fecha) - parseFechaLocal(b.fecha));
    const esGratis = n===10 && await cuota10Gratis(alumnoId, alumno);
    if (esGratis) { resultado[n] = {monto:0, fecha:lista[0].fecha, estado:'pagada'}; continue; }
    const precioBonifN = precioBonifDe(n);
    const precioNormalN = MESES_TODO_EL_MES.includes(n) ? precioBonifDe(n) : precioNormalDe(n);
    const aTiempoSum = lista.filter(x=>esATiempoDe(n,x.fecha)).reduce((s,x)=>s+x.monto,0);
    const totalTodo = lista.reduce((s,x)=>s+x.monto,0);
    let exceso = 0;
    const primeraFechaP = lista[0].fecha;
    const bonifSum = lista.filter(x=>x.bonif).reduce((s,x)=>s+x.monto,0);
    const cashSum = totalTodo - bonifSum;
    if (aTiempoSum >= precioBonifN - 1) {
      resultado[n] = {monto:precioBonifN, fecha:primeraFechaP, estado:'pagada'};
      exceso = totalTodo - precioBonifN;
    } else if (totalTodo >= precioNormalN - 1) {
      resultado[n] = {monto:precioNormalN, fecha:primeraFechaP, estado:'pagada'};
      exceso = totalTodo - precioNormalN;
    } else {
      resultado[n] = {monto:totalTodo, fecha:primeraFechaP, estado:'pendiente'};
    }
    resultado[n].bonif = bonifSum;
    exceso = Math.min(exceso, cashSum);
    if (exceso > 0.5 && n < 10) aportes[n+1].push({monto:exceso, fecha:lista[lista.length-1].fecha});
  }
  for (const numStr in bonificaciones) {
    const n = parseInt(numStr);
    resultado[n] = { monto: resultado[n].monto, fecha: resultado[n].fecha || b_fecha(bonificaciones[n]), estado: 'pagada', bonif: resultado[n].bonif||0 };
  }
  return resultado;
}

// Auditoría SOLO LECTURA: compara las cuotas GUARDADAS de cada alumno contra lo que calcula el motor
// con sus pagos reales. El Reporte de deuda y el panel ya no dependen de las cuotas guardadas (se
// calculan en vivo), así que una diferencia acá NO cambia la deuda que se ve; sirve para saber a
// quién conviene "Reordenar imputaciones" para que lo guardado coincida con lo que se muestra.
app.get('/api/auditoria/cuotas-vs-motor', async (req, res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const vencimientos = await getVencimientos();
    const mapPagos = await pagosPorAlumno(alumnos.map(a=>a.id));
    const todasCuotas = await q('SELECT * FROM cuotas WHERE alumno_id=ANY($1)', [alumnos.map(a=>a.id)]);
    const mesActual = mesDelAnio();
    const hallazgos = [];
    for (const al of alumnos) {
      const pagos = mapPagos[al.id] || [];
      if (!pagos.length) continue;
      const cuotas = todasCuotas.filter(c=>c.alumno_id===al.id);
      const porFecha = al.metodo_resolucion === 'fecha';
      const motor = await calcularResultadoPuro(pagos, al, al.id, vencimientos, porFecha);
      const cuotasDistintas = [];
      for (let n=1;n<=10;n++) {
        const g = cuotas.find(c=>c.numero_cuota===n);
        const gEstado = g ? g.estado : 'pendiente', gMonto = g ? (parseFloat(g.monto_pagado)||0) : 0;
        const m = motor[n];
        if (m.estado !== gEstado || Math.abs(m.monto - gMonto) > 1) cuotasDistintas.push({ cuota:n, guardado:{estado:gEstado,monto:gMonto}, motor:{estado:m.estado,monto:m.monto} });
      }
      if (cuotasDistintas.length) {
        const f = await calcularFilaReporte(al, pagos, vencimientos, mesActual);
        hallazgos.push({ id: al.id, nombre: al.nombre, curso: al.curso, metodo: porFecha?'fecha':'concepto', deudaEnReporte: f.deudaReal, saldoAFavor: f.creditoNeto, cuotasDistintas });
      }
    }
    res.json({ ok:true, revisados: alumnos.length, conCuotasDesactualizadas: hallazgos.length, hallazgos });
  } catch(e) {
    res.json({ ok:false, error: e.message });
  }
});

app.get('/api/simular-comparacion-reordenamientos', async (req, res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const vencimientos = await getVencimientos();
    const diferencias = [];
    let sinCambios = 0;
    for (const alumno of alumnos) {
      const pagos = await q('SELECT * FROM pagos WHERE alumno_id=$1', [alumno.id]);
      if (!pagos.length) continue;
      const rConcepto = await calcularResultadoPuro(pagos, alumno, alumno.id, vencimientos, false);
      const rFecha = await calcularResultadoPuro(pagos, alumno, alumno.id, vencimientos, true);
      let difiere = false;
      let diferenciaMonto = 0;
      const cuotasDistintas = [];
      for (let n=1;n<=10;n++) {
        const c = rConcepto[n], f = rFecha[n];
        if (c.estado !== f.estado || Math.abs(c.monto - f.monto) > 1) {
          difiere = true;
          diferenciaMonto += Math.abs(c.monto - f.monto);
          cuotasDistintas.push({ cuota:n, porConcepto:c, porFecha:f });
        }
      }
      if (difiere) {
        diferencias.push({ id: alumno.id, nombre: alumno.nombre, diferenciaMonto, cuotasDistintas });
      } else {
        sinCambios++;
      }
    }
    diferencias.sort((a,b)=>b.diferenciaMonto-a.diferenciaMonto);
    res.json({ ok:true, revisados: alumnos.length, sinCambios, conDiferencias: diferencias.length, diferencias });
  } catch(e) {
    res.json({ ok:false, error: e.message });
  }
});


// FECHA de cada pago, y lo aplica a la cuota pendiente más vieja, en orden cronológico
// estricto — para los casos donde el concepto quedó mal cargado y no representa la
// realidad. Comparte la misma lógica de cierre (a tiempo/bonificado vs tardío/normal) que
// la versión por concepto, pero repartiendo secuencialmente en vez de leer el texto.
async function resincronizarAlumnoPorFecha(alumnoId, alumno, vencimientos) {
  const pagosCompletos = await q('SELECT * FROM pagos WHERE alumno_id=$1', [alumnoId]);
  if (!pagosCompletos.length) return { ok:false, error:'No hay pagos registrados' };
  const bonificaciones = detectarBonificaciones(pagosCompletos);
  const pagos = pagosCompletos.filter(p => p.medio !== 'Bonificación');

  function parseFechaLocal(f) {
    const s = normalizarFechaAR(String(f||'').split(' ')[0]);
    const p = s.split('/');
    if (p.length===3) return new Date(parseInt(p[2]), parseInt(p[1])-1, parseInt(p[0]));
    return new Date(0);
  }
  pagos.sort((a,b) => parseFechaLocal(a.fecha) - parseFechaLocal(b.fecha) || a.id - b.id);

  const preciosPorFecha = await getPreciosPorFecha(alumnoId, alumno);
  function precioBonifDe(num) { return preciosPorFecha(vencimientos[num-1]).precio_bonificado; }
  function precioNormalDe(num) { return preciosPorFecha(vencimientos[num-1]).precio_normal; }

  function dVencDe(num) {
    const venc = vencimientos[num-1];
    if (!venc) return null;
    const [dv,mv,yv] = venc.split('/');
    return new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23,59,59);
  }
  function esATiempoDe(num, fechaStr) {
    const dVenc = dVencDe(num);
    if (!dVenc) return false;
    return parseFechaLocal(fechaStr) <= dVenc;
  }

  // ---- PASE 1 (por fecha): cada pago se reparte empezando por la cuota 1 y avanzando en
  // orden, sin mirar el concepto — la misma cuota puede recibir aportes de varios pagos
  // hasta llenarse (a tiempo → bonificado; si no, hasta el normal).
  const aportes = {};
  for (let n=1;n<=10;n++) aportes[n] = [];

  for (const pago of pagos) {
    const montoTotal = parseFloat(pago.monto) || 0;
    const fechaP = normalizarFechaAR(String(pago.fecha).split(' ')[0]);
    let restante = montoTotal;
    for (let num=1; num<=10 && restante > 0.5; num++) {
      const yaAsignadoATiempo = aportes[num].filter(x=>esATiempoDe(num,x.fecha)).reduce((s,x)=>s+x.monto,0);
      const yaAsignado = aportes[num].reduce((s,x)=>s+x.monto,0);
      const disponible = (yaAsignadoATiempo >= precioBonifDe(num) - 1) ? 0 : Math.max(0, precioNormalDe(num) - yaAsignado);
      const montoEsta = Math.min(disponible, restante);
      if (montoEsta > 0.5) aportes[num].push({monto:montoEsta, fecha:fechaP});
      restante -= montoEsta;
    }
    if (restante > 0.5) aportes[10].push({monto:restante, fecha:fechaP}); // desborda todo el año
  }

  // ---- PASE 2: idéntico al de la versión por concepto ----
  const resultado = {};
  for (let n=1;n<=10;n++) resultado[n] = {monto:0, fecha:null, estado:'pendiente'};

  for (let n=1;n<=10;n++) {
    const lista = aportes[n];
    if (!lista.length) continue;
    lista.sort((a,b)=> parseFechaLocal(a.fecha) - parseFechaLocal(b.fecha));

    const esGratis = n===10 && await cuota10Gratis(alumnoId, alumno);
    if (esGratis) { resultado[n] = {monto:0, fecha:lista[0].fecha, estado:'pagada'}; continue; }

    const precioBonifN = precioBonifDe(n);
    const precioNormalN = MESES_TODO_EL_MES.includes(n) ? precioBonifDe(n) : precioNormalDe(n);

    const vencN = vencimientos[n-1];
    let dVenc = null;
    if (vencN) {
      const [dv,mv,yv] = vencN.split('/');
      dVenc = new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23,59,59);
    }
    function esATiempo(fechaStr) {
      if (!dVenc) return false;
      const p = String(fechaStr).split('/');
      const d = new Date(parseInt(p[2]), parseInt(p[1])-1, parseInt(p[0]), 12);
      return d <= dVenc;
    }

    const aTiempoSum = lista.filter(x=>esATiempo(x.fecha)).reduce((s,x)=>s+x.monto,0);
    const totalTodo = lista.reduce((s,x)=>s+x.monto,0);
    const primeraFecha = lista[0].fecha;
    let exceso = 0;

    if (aTiempoSum >= precioBonifN - 1) {
      resultado[n] = {monto:precioBonifN, fecha:primeraFecha, estado:'pagada'};
      exceso = totalTodo - precioBonifN;
    } else if (totalTodo >= precioNormalN - 1) {
      resultado[n] = {monto:precioNormalN, fecha:primeraFecha, estado:'pagada'};
      exceso = totalTodo - precioNormalN;
    } else {
      // Cuota que queda pendiente: su fecha es la del ÚLTIMO aporte (cuando se completó lo que se pudo pagar),
      // no la del primero (puede ser un sobrante arrastrado de una cuota anterior). De esa fecha depende si el
      // saldo que falta se cobra a precio bonificado o normal en el reporte de deuda.
      resultado[n] = {monto:totalTodo, fecha:lista[lista.length-1].fecha, estado:'pendiente'};
    }
    if (exceso > 0.5 && n < 10) {
      aportes[n+1].push({monto:exceso, fecha:lista[lista.length-1].fecha});
    }
  }

  // ---- Aplicar bonificaciones: fuerzan 'pagada' sin exigir que se alcance el precio,
  // conservando la plata real ya acumulada (si había un pago parcial antes de bonificar).
  for (const numStr in bonificaciones) {
    const n = parseInt(numStr);
    const b = bonificaciones[n];
    resultado[n] = { monto: resultado[n].monto, fecha: resultado[n].fecha || b.fecha, estado: 'pagada' };
  }

  // ---- Persistir ----
  await q('UPDATE cuotas SET estado=$1, monto_pagado=0, fecha_pago=$2 WHERE alumno_id=$3', ['pendiente','',alumnoId]);
  for (let n=1;n<=10;n++) {
    const r = resultado[n];
    if (r.monto <= 0 && r.estado !== 'pagada') continue;
    const existente = await q1('SELECT id FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2', [alumnoId, n]);
    if (existente) {
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4', [r.estado, r.fecha||'', r.monto, existente.id]);
    } else {
      await q('INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,false)', [alumnoId, n, r.estado, r.fecha||'', r.monto]);
    }
  }
  // Limpieza: sacar cuotas de meses que todavia no llegaron y quedaron en $0 (restos de
  // una resincronizacion anterior, ej. una corrida con una version vieja del motor)
  const mesActualLimpieza = mesDelAnio();
  for (let n=1;n<=10;n++) {
    if (MESES_IDX[n-1] > mesActualLimpieza) {
      await q('DELETE FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2 AND monto_pagado<=0', [alumnoId, n]);
    }
  }
  return { ok:true, pagosReaplicados: pagos.length };
}

app.post('/api/alumno/:id/reordenar-por-fecha', async (req, res) => {
  try {
    const alumnoId = parseInt(req.params.id);
    const alumno = await q1('SELECT * FROM alumnos WHERE id=$1', [alumnoId]);
    if (!alumno) return res.json({ ok: false, error: 'Alumno no encontrado' });
    const vencimientos = await getVencimientos();
    const resultado = await resincronizarAlumnoPorFecha(alumnoId, alumno, vencimientos);
    if (resultado.ok) {
      await recalcularSaldoFavor(alumnoId);
      await q("UPDATE alumnos SET metodo_resolucion='fecha' WHERE id=$1", [alumnoId]);
    }
    res.json(resultado);
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});


app.put('/api/pagos/:id', async (req,res) => {
  const {monto,concepto,medio,fecha}=req.body;
  const pago=await q1('SELECT * FROM pagos WHERE id=$1',[req.params.id]);
  await q('UPDATE pagos SET monto=$1,concepto=$2,medio=$3,fecha=$4 WHERE id=$5',[monto,concepto,medio,fecha,req.params.id]);
  if(pago) await recalcularSaldoFavor(pago.alumno_id);
  res.json({ok:true});
});

app.delete('/api/pagos/:id', async (req,res) => {
  const revertir=req.query.revertir==='1';
  const pago=await q1('SELECT * FROM pagos WHERE id=$1',[req.params.id]);
  if(!pago) return res.json({ok:false});
  if(revertir) {
    const matches=(pago.concepto||'').match(/Cuota (\d+)/g)||[];
    for(const m of matches) { const n=parseInt(m.replace('Cuota ','')); await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',['pendiente','',0,pago.alumno_id,n]); }
  }
  await q('DELETE FROM pagos WHERE id=$1',[req.params.id]);
  await recalcularSaldoFavor(pago.alumno_id);
  res.json({ok:true});
});

app.post('/api/cobro', async (req,res) => {
  const {alumnoId,monto,medio,origen,cuotasSeleccionadas,fechaManual}=req.body;
  const alumno=await q1('SELECT * FROM alumnos WHERE id=$1',[alumnoId]);
  if(!alumno) return res.json({ok:false,error:'Alumno no encontrado'});
  
  const fechaBase = fechaManual ? new Date(fechaManual+'T12:00:00') : new Date();
  const fechaPago = normalizarFechaAR(fechaBase.toLocaleDateString('es-AR'));
  const fechaCompleta = fechaPago+' '+fechaBase.toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit'});
  const vencimientos = await getVencimientos();
  const conceptos = [];

  if(cuotasSeleccionadas && cuotasSeleccionadas.length > 0){
    // Cobro manual con cuotas seleccionadas por el usuario — respetar la selección
    let restante = monto;
    for(const numC of cuotasSeleccionadas){
      if(restante <= 0) break;
      const esGratis = numC===10 && await cuota10Gratis(alumnoId, alumno);
      // Precio según fecha de pago vs vencimiento de la cuota
      const precio = esGratis ? 0 : await getPrecioConVenc(alumno, numC, fechaPago, vencimientos);
      const cuotaExistente = await q1('SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2',[alumnoId, numC]);
      const yaAbonado = cuotaExistente ? parseFloat(cuotaExistente.monto_pagado)||0 : 0;
      const falta = precio - yaAbonado;
      let nuevoMonto, nuevoEstado;
      if(restante >= falta){
        nuevoMonto = precio;
        nuevoEstado = 'pagada';
        restante -= falta;
      } else {
        nuevoMonto = yaAbonado + restante;
        nuevoEstado = 'pendiente';
        restante = 0;
      }
      const label = `Cuota ${numC} (${MESES_NOMBRE_ALL[numC-1]} ${ANIO()})${esGratis?' (GRATIS)':''}`;
      if(cuotaExistente){
        await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',[nuevoEstado,fechaPago,nuevoMonto,alumnoId,numC]);
      } else {
        await q('INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,false)',[alumnoId,numC,nuevoEstado,fechaPago,nuevoMonto]);
      }
      if(nuevoEstado==='pagada') conceptos.push(label);
      else conceptos.push(`${label} — pago parcial $${nuevoMonto.toLocaleString('es-AR')}, saldo pendiente $${(precio-nuevoMonto).toLocaleString('es-AR')}`);
    }
    // Si sobra saldo después de cubrir las cuotas que el usuario seleccionó a mano,
    // NO aplicarlo automáticamente a otra cuota (eso ignoraría la selección manual).
    // Queda como saldo a favor del alumno.
    if(restante > 0){
      conceptos.push(`Saldo a favor: $${restante.toLocaleString('es-AR')}`);
    }
  } else {
    // Sin selección manual — aplicar lógica automática cronológica
    const {conceptos: conceptosAuto} = await aplicarPagoYCrearCuotas(alumnoId, alumno, monto, fechaPago, vencimientos);
    conceptos.push(...conceptosAuto);
  }

  const r=await q('INSERT INTO pagos (fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
    [fechaCompleta, alumnoId, alumno.nombre, alumno.curso, monto, conceptos.join(', '), medio, origen]);
  // Dejar saldo_favor consistente con lo realmente pagado vs. lo realmente aplicado a cuotas
  await recalcularSaldoFavor(alumnoId);
  res.json({ok:true,pagoId:r[0].id,fecha:fechaCompleta,conceptos});
});

// Reprocesar pagos históricos con lógica de saldo correcta
app.post('/api/reprocesar-historicos', async (req,res) => {
  const alumnos = await q('SELECT * FROM alumnos ORDER BY id');
  let reprocesados = 0, corregidos = 0;

  for (const alumno of alumnos) {
    // Solo procesar alumnos con pagos importados
    const pagosAlumno = await q(
      "SELECT * FROM pagos WHERE alumno_id=$1 AND (origen LIKE '%Importado%' OR origen LIKE '%Banco%') ORDER BY fecha ASC, id ASC",
      [alumno.id]
    );
    if (!pagosAlumno.length) continue;

    // Obtener cuotas actuales del alumno (1-3)
    const cuotasActuales = await q(
      'SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota<=3 ORDER BY numero_cuota',
      [alumno.id]
    );

    // Calcular total pagado vs total de cuotas marcadas como pagadas
    const totalPagado = pagosAlumno.reduce((s, p) => s + parseFloat(p.monto), 0);
    const cuotasPagadas = cuotasActuales.filter(c => c.estado === 'pagada');

    // Si hay exceso de pago sobre las cuotas marcadas, puede haber cuotas adicionales a cubrir
    let totalCuotasPagadas = 0;
    for (const c of cuotasPagadas) {
      totalCuotasPagadas += parseFloat(c.monto_pagado) || 0;
    }

    const exceso = totalPagado - totalCuotasPagadas;

    if (exceso >= 100) { // Hay exceso significativo
      // Verificar si puede cubrir cuotas pendientes
      const pendientes = await q(
        'SELECT * FROM cuotas WHERE alumno_id=$1 AND estado=$2 AND numero_cuota<=3 ORDER BY numero_cuota',
        [alumno.id, 'pendiente']
      );

      let disponible = exceso;
      for (const c of pendientes) {
        if (disponible <= 0) break;
        const esBonif = MESES_TODO_EL_MES.includes(c.numero_cuota); // Solo meses especiales
        const precio = esBonif ? parseFloat(alumno.precio_bonificado) : parseFloat(alumno.precio_normal);

        // Si el exceso cubre la cuota pendiente, marcarla como pagada
        if (disponible >= precio * 0.9) { // 90% del precio como mínimo
          const ultimoPago = pagosAlumno[pagosAlumno.length - 1];
          await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4',
            ['pagada', ultimoPago.fecha, Math.min(disponible, precio), c.id]);
          disponible -= precio;
          corregidos++;
        }
      }
    }
    reprocesados++;
  }

  res.json({ ok: true, reprocesados, corregidos, mensaje: `${reprocesados} alumnos procesados, ${corregidos} cuotas corregidas por exceso de pago` });
});

// Función central: aplica un monto a cuotas pendientes de más antigua a más nueva
// Si sobra saldo, lo aplica a la siguiente cuota que venza
// Función central: aplicar un pago cronológicamente y crear cuotas anticipadas si es necesario
async function aplicarPagoYCrearCuotas(alumnoId, alumno, monto, fechaPago, vencimientos) {
  if (!vencimientos) vencimientos = await getVencimientos();
  
  // Parsear fecha de pago
  let fechaDP;
  if (String(fechaPago).includes('/')) {
    const [d,m,y] = String(fechaPago).split('/');
    fechaDP = new Date(parseInt(y), parseInt(m)-1, parseInt(d), 12);
  } else {
    const parts = String(fechaPago).replace(/[^0-9-]/g,'').split('-');
    fechaDP = new Date(parseInt(parts[0]), parseInt(parts[1])-1, parseInt(parts[2]), 12);
  }
  
  // Precio de una cuota según su vencimiento vs fecha de pago
  const getPrecioConVencLocal = (numCuota) => {
    // Meses "todo el mes bonificado" — precio con descuento siempre, sin importar la fecha de pago
    if (MESES_TODO_EL_MES.includes(numCuota)) return parseFloat(alumno.precio_bonificado);
    const venc = vencimientos[numCuota-1];
    if (!venc) return parseFloat(alumno.precio_normal);
    const [dv,mv,yv] = venc.split('/');
    const dVenc = new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23, 59, 59);
    return fechaDP <= dVenc ? parseFloat(alumno.precio_bonificado) : parseFloat(alumno.precio_normal);
  };
  
  // Cuota objetivo según mes del pago
  const CUOTA_MES = {3:1,4:2,5:3,6:4,7:5,8:6,9:7,10:8,11:9,12:10};
  const cuotaObj = CUOTA_MES[fechaDP.getMonth()+1] || null;
  
  // Obtener cuotas existentes
  const cuotasExistentes = await q('SELECT * FROM cuotas WHERE alumno_id=$1 ORDER BY numero_cuota', [alumnoId]);
  const cuotaMap = {};
  cuotasExistentes.forEach(c => cuotaMap[c.numero_cuota] = c);
  
  // Todas las cuotas 1-10 (crear si no existen)
  const estado = {};
  for (let n=1; n<=10; n++) {
    if (cuotaMap[n]) {
      estado[n] = {id: cuotaMap[n].id, estado: cuotaMap[n].estado, monto_pagado: parseFloat(cuotaMap[n].monto_pagado)||0, existe: true};
    } else {
      estado[n] = {id: null, estado: 'pendiente', monto_pagado: 0, existe: false};
    }
  }
  
  // Ordenar: primero pendientes anteriores a objetivo, luego desde objetivo
  // Excluir cuotas cuyo mes aún no llegó (futuras)
  const mesActualPago = mesDelAnio(); // mes actual 0-based
  const pendientesAntes = [];
  const desdeObj = [];
  for (let n=1; n<=10; n++) {
    if (estado[n].estado !== 'pendiente') continue;
    // Excluir si el mes de la cuota aún no llegó
    if (MESES_IDX[n-1] > mesActualPago) continue;
    if (cuotaObj && n < cuotaObj) pendientesAntes.push(n);
    else desdeObj.push(n);
  }
  const orden = [...pendientesAntes, ...desdeObj];
  
  let restante = monto;
  const conceptos = [];
  const fechaStr = normalizarFechaAR(fechaDP.toLocaleDateString('es-AR'));
  
  for (const n of orden) {
    if (restante <= 0) break;
    const esGratis = n === 10 && await cuota10Gratis(alumnoId, alumno);
    const yaAbonado = estado[n].monto_pagado;
    let precio;
    if (esGratis) {
      precio = 0;
    } else if (yaAbonado > 0) {
      // Si ya hay un pago parcial (por ej. compensación de saldo del mes anterior):
      // - si ese parcial por sí solo ya cubre el valor bonificado completo, la cuota queda a precio bonificado
      // - si es parcial e insuficiente, el precio final depende de cuándo se complete el pago
      //   (esta misma llamada), no del momento en que llegó el parcial anterior
      const precioBonif = parseFloat(alumno.precio_bonificado);
      precio = yaAbonado >= precioBonif ? precioBonif : getPrecioConVencLocal(n);
    } else {
      precio = getPrecioConVencLocal(n);
    }
    const falta = precio - yaAbonado;

    if (falta <= 0) {
      // Si ya abonó igual o más que el precio actual, marcar como pagada si no lo estaba
      if (yaAbonado >= precio && estado[n].estado !== 'pagada' && estado[n].existe) {
        await q('UPDATE cuotas SET estado=$1 WHERE id=$2', ['pagada', estado[n].id]);
        estado[n].estado = 'pagada';
      }
      continue;
    }
    
    let nuevoMonto, nuevoEstado;
    if (restante >= falta) {
      nuevoMonto = precio;
      nuevoEstado = 'pagada';
      restante -= falta;
    } else {
      nuevoMonto = yaAbonado + restante;
      nuevoEstado = 'pendiente';
      restante = 0;
    }
    
    const label = `Cuota ${n} (${MESES_NOMBRE_ALL[n-1]} ${ANIO()})${esGratis?' (GRATIS)':''}`;
    
    if (estado[n].existe) {
      // Si ya tenía monto pagado de un pago anterior, conservar la fecha anterior para el monto previo
      // Solo actualizar fecha si es el primer pago o si el nuevo monto es mayor
      const fechaFinal = (estado[n].monto_pagado > 0 && nuevoMonto > estado[n].monto_pagado) 
        ? fechaStr  // nuevo pago completa la cuota
        : (estado[n].monto_pagado > 0 
          ? cuotaMap[n].fecha_pago  // conservar fecha original del pago parcial previo
          : fechaStr);
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4', [nuevoEstado, fechaFinal, nuevoMonto, estado[n].id]);
    } else {
      // Crear cuota anticipada
      const r = await q('INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,false) RETURNING id', [alumnoId, n, nuevoEstado, fechaStr, nuevoMonto]);
      estado[n].id = r[0].id;
      estado[n].existe = true;
    }
    estado[n].estado = nuevoEstado;
    estado[n].monto_pagado = nuevoMonto;
    
    if (nuevoEstado === 'pagada') conceptos.push(label);
    else {
      const saldoPendiente = precio - nuevoMonto;
      conceptos.push(`${label} — pago parcial $${nuevoMonto.toLocaleString('es-AR')}, saldo pendiente $${saldoPendiente.toLocaleString('es-AR')}`);
    }
  }
  
  // Saldo a favor: siempre reflejar el valor real (incluso si quedó en 0)
  await q('UPDATE alumnos SET saldo_favor=$1 WHERE id=$2', [restante, alumnoId]);
  if (restante > 0) {
    conceptos.push(`Saldo a favor: $${restante.toLocaleString('es-AR')}`);
  }
  
  return { conceptos, saldoRestante: restante };
}

async function aplicarPagoConSaldo(alumnoId, alumno, monto, fecha, origen, vencimientos=null) {
  if (!vencimientos) vencimientos = await getVencimientos();
  // Determinar dia y mes de la transferencia para aplicar a la cuota correcta
  const dia = parseInt((fecha||'').split('/')[0]) || new Date().getDate();

  // Detectar mes de la fecha para saber cuál es la cuota objetivo
  // fecha puede venir como "dd/mm/yyyy" o "yyyy-mm-dd"
  let mesFecha = null;
  if (fecha) {
    let partes = fecha.includes('/') ? fecha.split('/') : fecha.split('-');
    if (fecha.includes('/')) {
      // dd/mm/yyyy
      mesFecha = parseInt(partes[1]);
    } else {
      // yyyy-mm-dd
      mesFecha = parseInt(partes[1]);
    }
  }
  // Cuota objetivo: el numero de cuota que corresponde al mes de la transferencia
  // MESES_IDX = [2,3,4,5,6,7,8,9,10,11] => cuota 1=marzo(2), cuota 2=abril(3), etc.
  let cuotaObjetivo = null;
  if (mesFecha) {
    const idx = MESES_IDX.indexOf(mesFecha - 1); // mesFecha es 1-based, MESES_IDX tiene mes 0-based
    // Correccion: MESES_IDX tiene [2,3,4,...] que son indices de mes 0-based (marzo=2, abril=3)
    // fecha mes 3 (marzo) => MESES_IDX[0]=2 => no coincide directo
    // Mejor: buscar cuota cuyo MESES_IDX[i] === mesFecha-1
    for (let i = 0; i < MESES_IDX.length; i++) {
      if (MESES_IDX[i] === mesFecha - 1) { cuotaObjetivo = i + 1; break; }
    }
  }

  const mesActualPagoCS = mesDelAnio(); // mes actual 0-based
  const todasPendientes = (await q('SELECT * FROM cuotas WHERE alumno_id=$1 AND estado=$2 ORDER BY numero_cuota', [alumnoId, 'pendiente']))
    .filter(c => MESES_IDX[c.numero_cuota - 1] <= mesActualPagoCS); // excluir cuotas futuras
  let restante = monto;
  const conceptos = [];

  // Ordenar pendientes: siempre en orden ascendente (cuota 1, 2, 3...)
  // La cuota objetivo define hasta dónde aplicar en primera pasada.
  // Si hay cuotas anteriores a la objetivo pendientes, se pagan primero.
  // Cuotas posteriores a la objetivo se pagan solo si sobra saldo.
  let ordenadas = todasPendientes;
  if (cuotaObjetivo) {
    const hastaObjetivo = todasPendientes.filter(c => c.numero_cuota <= cuotaObjetivo);
    const despues       = todasPendientes.filter(c => c.numero_cuota > cuotaObjetivo);
    ordenadas = [...hastaObjetivo, ...despues];
  }

  for (const c of ordenadas) {
    if (restante <= 0) break;
    const esGratis = c.numero_cuota === 10 && await cuota10Gratis(alumnoId, alumno);
    const precio = esGratis ? 0 : await getPrecioConVenc(alumno, c.numero_cuota, fecha, vencimientos);
    const yaAbonado = parseFloat(c.monto_pagado) || 0;
    const saldoCuota = precio - yaAbonado; // lo que falta para completar esta cuota

    if (saldoCuota <= 0) {
      // Si el monto pagado cubre o supera el precio actual, marcar como pagada y seguir
      // (cubre el caso donde se pagó precio bonificado pero la cuota ya venció y subió a normal)
      if (yaAbonado >= precio && c.estado !== 'pagada') {
        await q('UPDATE cuotas SET estado=$1 WHERE id=$2', ['pagada', c.id]);
      }
      continue;
    }
    if (precio === 0 || restante >= saldoCuota) {
      // Pago completo de la cuota
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4', ['pagada', fecha, precio, c.id]);
      conceptos.push(`Cuota ${c.numero_cuota} (${MESES_NOMBRE_ALL[c.numero_cuota-1]} ${ANIO()})${esGratis?' (GRATIS)':''}${c.numero_cuota < (cuotaObjetivo||1) ? ' [cuota anterior]' : ''}`);
      restante -= saldoCuota;
    } else {
      // Pago parcial
      const nuevoAbonado = yaAbonado + restante;
      const saldoPendiente = precio - nuevoAbonado;
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4', ['pendiente', fecha, nuevoAbonado, c.id]);
      conceptos.push(`Cuota ${c.numero_cuota} (${MESES_NOMBRE_ALL[c.numero_cuota-1]} ${ANIO()}) — pago parcial $${nuevoAbonado.toLocaleString('es-AR')}, saldo pendiente $${saldoPendiente.toLocaleString('es-AR')}`);
      restante = 0;
    }
  }

  return { conceptos, saldoRestante: restante };
}

// Criterio ÚNICO de duplicado para el import bancario (lo usan el preview y la importación real):
// mismo alumno + mismo monto + misma fecha exacta (día/mes/año), sin importar el formato en que
// esté guardada la fecha del pago existente (dd/mm/yyyy, d/m/yyyy, yyyy-mm-dd, con hora).
// Dos transferencias del mismo monto en el mismo mes pero en días distintos son pagos distintos.
// Cuenta los pagos ya cargados que corresponden a la MISMA transferencia: mismo alumno, monto y día, y
// que vengan del mismo CUIT (o de una carga manual, que puede ser esa misma transferencia). Una
// transferencia de OTRO CUIT (otra persona que paga por el mismo alumno) es un pago distinto.
async function contarPagosExistentes(alumnoId, monto, fechaStr, cuit) {
  const candidatos = await q('SELECT id,fecha,origen FROM pagos WHERE alumno_id=$1 AND monto=$2 AND medio != $3', [alumnoId, monto, 'Bonificación']);
  const parse = f => {
    const s = normalizarFechaAR(String(f||'').split(' ')[0]);
    const p = s.split('/');
    return p.length === 3 ? [parseInt(p[0]), parseInt(p[1]), parseInt(p[2])].join('/') : '';
  };
  const objetivo = fechaStr ? parse(fechaStr) : null;
  return candidatos.filter(c => {
    if (objetivo && parse(c.fecha) !== objetivo) return false;
    const m = String(c.origen||'').match(/CUIT\s*(\d+)/i);
    if (m && cuit && normalizarCuit(m[1]) !== normalizarCuit(cuit)) return false;
    return true;
  });
}
// Dentro de un mismo archivo, la n-ésima transferencia idéntica es duplicada solo si ya había
// n pagos iguales cargados ANTES de procesar el archivo. Así dos transferencias iguales el mismo día
// (por ejemplo de dos CUIT distintos) entran las dos, y reimportar el archivo no duplica nada.
function crearControlDuplicados() {
  const base = {}, vistos = {};
  return async function(alumnoId, monto, fechaStr, cuit) {
    const key = [alumnoId, monto, fechaStr||'', cuit||''].join('|');
    if (!(key in base)) { base[key] = await contarPagosExistentes(alumnoId, monto, fechaStr, cuit); vistos[key] = 0; }
    const k = vistos[key]++;
    return k < base[key].length ? base[key][k] : null;
  };
}

// --- PREVIEW: analiza sin impactar ---
app.post('/api/banco/preview', async (req,res) => {
  const {filas,colCuit,colMonto}=req.body;
  const alumnos=await q('SELECT * FROM alumnos WHERE activo=TRUE');
  const cuitMap={};
  alumnos.forEach(a=>{
    if(a.cuits) a.cuits.split(',').forEach(c=>{
      const clean=c.trim().replace(/[^0-9]/g,'');
      if(clean.length>=7) cuitMap[clean]=a;
    });
  });
  if(!filas||!Array.isArray(filas)||filas.length===0) return res.json({ok:false,error:'No hay filas para procesar'});
  let nuevos=0, totalNuevo=0; 
  const duplicados=[],noEncontrados=[],sinCuit=[],nuevosDetalle=[];
  const controlDup=crearControlDuplicados();

  for(const fila of filas){
    let cuit=normalizarCuit(fila[colCuit]); 
    // Si no hay CUIT en la columna, intentar extraerlo de la descripción
    if(!cuit){
      const descripStr = String(fila['DESCRIPCION']||fila['DESCRIP']||fila['descrip']||'');
      const cuitMatch = descripStr.match(/\b(\d{11})\b/) || descripStr.match(/\b(\d{8})\b/) || descripStr.match(/\b(\d{7})\b/);
      if(cuitMatch) cuit = normalizarCuit(cuitMatch[1]);
    }
    const monto=parsearMonto(fila[colMonto]);
    const descrip=fila['DESCRIPCION']||fila['DESCRIP']||fila['descrip']||'';
    if(!cuit){sinCuit.push({detalle:String(fila[colCuit]||'').slice(0,80),monto});continue;}
    if(monto<=0)continue;
    const alumno=cuitMap[cuit];

    // Extraer fecha
    const fechaRawDup=fila['FECHA']||fila['fecha']||fila['Fecha']||'';
    let mesFechaDup=null, fechaStr='';
    if(fechaRawDup){
      if(typeof fechaRawDup==='number'){
        const d=new Date(Math.round((fechaRawDup-25569)*86400*1000));
        mesFechaDup=d.getMonth()+1;
        fechaStr=normalizarFechaAR(d.toLocaleDateString('es-AR'));
      } else if(fechaRawDup instanceof Date){
        mesFechaDup=fechaRawDup.getMonth()+1;
        fechaStr=normalizarFechaAR(fechaRawDup.toLocaleDateString('es-AR'));
      } else {
        const s=normalizarFechaAR(String(fechaRawDup));
        mesFechaDup=s.includes('/')?parseInt(s.split('/')[1]):parseInt(s.split('-')[1]);
        fechaStr=s;
      }
    }

    if(!alumno){
      noEncontrados.push({cuit,fecha:fechaStr,monto,descrip:String(descrip).trim().slice(0,60)});
      continue;
    }

    // Verificar si ya existe
    const yaExiste=await controlDup(alumno.id,monto,fechaStr,cuit);

    if(yaExiste){
      duplicados.push({alumno:alumno.nombre,curso:alumno.curso,cuit,monto,fecha:fechaStr,pagoExistente:{id:yaExiste.id,fecha:yaExiste.fecha,origen:yaExiste.origen}});
    } else {
      nuevos++;
      totalNuevo+=monto;
      nuevosDetalle.push({alumno:alumno.nombre,curso:alumno.curso,cuit,monto,fecha:fechaStr,descrip:String(descrip).trim().slice(0,40)});
    }
  }
  res.json({ok:true,nuevos,totalNuevo,nuevosDetalle,duplicados,noEncontrados,sinCuit,totalFilas:filas.length});
});

app.post('/api/banco', async (req,res) => {
  const {filas,colCuit,colMonto}=req.body;
  if(!filas||!Array.isArray(filas)||filas.length===0) return res.json({ok:false,error:'No hay filas para procesar'});
  const alumnos=await q('SELECT * FROM alumnos WHERE activo=TRUE');
  const cuitMap={};
  alumnos.forEach(a=>{
    if(a.cuits) a.cuits.split(',').forEach(c=>{
      const clean=c.trim().replace(/[^0-9]/g,'');
      if(clean.length>=7) cuitMap[clean]=a;
    });
  });
  const dia=new Date().getDate(), fecha=new Date().toLocaleDateString('es-AR');
  const vencimientosBanco = await getVencimientos();
  let aplicados=0; const duplicados=[],noEncontrados=[],sinCuit=[];
  const controlDup=crearControlDuplicados();
  for(const fila of filas) {
    let cuit=normalizarCuit(fila[colCuit]);
    const descrip=fila['DESCRIP']||fila['descrip']||fila['DESCRIPCION']||fila['DETALLE']||'';
    // Si no hay CUIT en la columna, intentar extraerlo de la descripción
    if(!cuit){
      const descripStr = String(descrip);
      const cuitMatch = descripStr.match(/\b(\d{11})\b/) || descripStr.match(/\b(\d{8})\b/) || descripStr.match(/\b(\d{7})\b/);
      if(cuitMatch) cuit = normalizarCuit(cuitMatch[1]);
    }
    const monto=parsearMonto(fila[colMonto]);
    if(!cuit){sinCuit.push({detalle:String(fila[colCuit]||'').slice(0,80),descrip:String(descrip).trim(),monto});continue;}
    if(monto<=0)continue;
    const alumno=cuitMap[cuit];
    if(!alumno){
      let fr=fila['FECHA']||fila['fecha']||fila['Fecha']||'',fs='';
      if(typeof fr==='number'){const d=new Date(Math.round((fr-25569)*86400*1000));fs=d.toLocaleDateString('es-AR');}
      else if(fr instanceof Date){fs=fr.toLocaleDateString('es-AR');}
      else{fs=String(fr).slice(0,10);}
      noEncontrados.push({cuit,monto,fecha:fs,detalle:String(fila[colCuit]||'').slice(0,80),descrip:String(descrip).trim()});
      continue;
    }
    // Extraer mes de la fecha del archivo para el anti-duplicado
    const fechaRawDup = fila['FECHA']||fila['fecha']||fila['Fecha']||'';
    let mesFechaDup = null;
    if (fechaRawDup) {
      if (typeof fechaRawDup === 'number') {
        const d = new Date(Math.round((fechaRawDup-25569)*86400*1000));
        mesFechaDup = d.getMonth()+1;
      } else if (fechaRawDup instanceof Date) {
        mesFechaDup = fechaRawDup.getMonth()+1;
      } else {
        const s = normalizarFechaAR(String(fechaRawDup));
        mesFechaDup = s.includes('/') ? parseInt(s.split('/')[1]) : parseInt(s.split('-')[1]);
      }
    }
    // Anti-duplicado: mismo alumno, mismo monto Y misma fecha exacta (día/mes/año)
    let fechaDupStr = null;
    if (fechaRawDup) {
      if (typeof fechaRawDup === 'number') {
        const d = new Date(Math.round((fechaRawDup-25569)*86400*1000));
        fechaDupStr = normalizarFechaAR(d.toLocaleDateString('es-AR'));
      } else if (fechaRawDup instanceof Date) {
        fechaDupStr = normalizarFechaAR(fechaRawDup.toLocaleDateString('es-AR'));
      } else {
        fechaDupStr = normalizarFechaAR(String(fechaRawDup).slice(0,10));
      }
    }
    const yaExiste = await controlDup(alumno.id, monto, fechaDupStr, cuit);
    if (yaExiste) {
      let fr=fila['FECHA']||fila['fecha']||fila['Fecha']||'',fs='';
      if(typeof fr==='number'){const d=new Date(Math.round((fr-25569)*86400*1000));fs=normalizarFechaAR(d.toLocaleDateString('es-AR'));}
      else if(fr instanceof Date){fs=normalizarFechaAR(fr.toLocaleDateString('es-AR'));}
      else{fs=normalizarFechaAR(String(fr).slice(0,10));}
      duplicados.push({alumno:alumno.nombre,curso:alumno.curso,cuit,monto,fecha:fs,pagoExistente:{id:yaExiste.id,fecha:yaExiste.fecha,origen:yaExiste.origen}});
      continue;
    }

    // Usar la fecha del archivo bancario, no la de importación
    let fechaPago = fecha;
    const fechaRaw = fila['FECHA'] || fila['fecha'] || fila['Fecha'] || '';
    if (fechaRaw) {
      if (typeof fechaRaw === 'number') {
        const d = new Date(Math.round((fechaRaw - 25569) * 86400 * 1000));
        fechaPago = normalizarFechaAR(d.toLocaleDateString('es-AR'));
      } else if (fechaRaw instanceof Date) {
        fechaPago = normalizarFechaAR(fechaRaw.toLocaleDateString('es-AR'));
      } else if (String(fechaRaw).length >= 8) {
        fechaPago = String(fechaRaw).slice(0, 10);
      }
    }

    const {conceptos} = await aplicarPagoYCrearCuotas(alumno.id, alumno, monto, fechaPago, vencimientosBanco);
    await q('INSERT INTO pagos (fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [fechaPago,alumno.id,alumno.nombre,alumno.curso,monto,conceptos.join(', ')||'Transferencia bancaria','Transferencia',`Banco (CUIT ${cuit})`]);
    aplicados++;
  }
  res.json({ok:true,aplicados,duplicados,noEncontrados,sinCuit,totalFilas:filas.length});
});

app.post('/api/backfill-pagos', async (req,res) => {
  const cuotas=await q('SELECT c.*,a.nombre,a.curso,a.precio_bonificado FROM cuotas c JOIN alumnos a ON c.alumno_id=a.id WHERE c.estado=$1 ORDER BY c.alumno_id,c.numero_cuota',['pagada']);
  let insertados=0;
  for(const c of cuotas) {
    const existe=await q1('SELECT id FROM pagos WHERE alumno_id=$1 AND concepto LIKE $2',[c.alumno_id,`%Cuota ${c.numero_cuota}%`]);
    if(!existe){
      const fecha=c.fecha_pago||`${ANIO()}-0${MESES_IDX[c.numero_cuota-1]+1}-01`;
      await q('INSERT INTO pagos (fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',[fecha,c.alumno_id,c.nombre,c.curso,parseFloat(c.monto_pagado)||parseFloat(c.precio_bonificado),`Cuota ${c.numero_cuota} (${MESES_NOMBRE_ALL[c.numero_cuota-1]} ${ANIO()})`,'Importado','Importado desde planilla']);
      insertados++;
    }
  }
  res.json({ok:true,insertados});
});

// Deuda impaga de un período: recibe mes (1-12) y anio, devuelve suma de cuotas pendientes de ese período
app.get('/api/deuda-periodo', async (req, res) => {
  try {
    const mes = parseInt(req.query.mes);
    const anio = parseInt(req.query.anio);
    if (!mes || !anio) return res.json({ ok: false, error: 'Faltan parámetros' });
    // MESES_IDX: [2,3,4,5,6,7,8,9,10,11] → C1=Marzo(2), C2=Abril(3), ..., C10=Dic(11)
    const MESES_IDX_SRV = [2,3,4,5,6,7,8,9,10,11];
    const numeroCuota = MESES_IDX_SRV.indexOf(mes - 1) + 1; // mes es 1-based, indexOf usa 0-based JS month
    if (numeroCuota < 1) return res.json({ ok: true, deuda: 0, alumnos_deudores: 0, descripcion: 'Mes fuera del período lectivo' });
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE');
    const venc = await getVencimientos();
    const mesActual = mesDelAnio();
    const mapPagos = await pagosPorAlumno(alumnos.map(a=>a.id));
    // Misma fuente que el Reporte de deuda: lo que falta de ESA cuota para cada alumno
    let deudaTotal = 0, deudores = 0;
    for (const a of alumnos) {
      const f = await calcularFilaReporte(a, mapPagos[a.id]||[], venc, mesActual);
      const d = f.detalleCuotas[numeroCuota];
      if (d && d.debe > 0) { deudaTotal += d.debe; deudores++; }
    }
    res.json({ ok: true, deuda: deudaTotal, alumnos_deudores: deudores, alumnos_al_dia: alumnos.length - deudores, numero_cuota: numeroCuota });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ============================================================================
// FUENTE ÚNICA DE VERDAD de la deuda de UN alumno. La usan /api/reporte, /api/admin/stats y la
// auditoría. Se calcula EN VIVO desde los pagos reales con el mismo motor de reparto que la
// ficha (cuenta corriente), sin depender de cómo hayan quedado guardadas las cuotas ni de
// ninguna "compensación" aparte:
//
//   saldo neto = Σ precio de las cuotas ya vencidas  −  plata realmente cobrada
//
//   · cuota cerrada ("pagada"): vale lo que se cerró (bonificado o normal, por la vigencia de
//     su vencimiento); una cuota bonificada vale solo la plata real que tenga.
//   · cuota pendiente: bonificado si su vencimiento todavía no pasó, normal si ya pasó, según
//     la vigencia de precios que regía en ese vencimiento (NO el precio actual).
//   · saldo > 0 → deuda real;  saldo < 0 → saldo a favor.  Nunca pueden coexistir.
//   · si hay plata de más (adelantos / sobrantes), se descuenta de las cuotas pendientes más
//     viejas, así la celda de cada cuota y el total siempre cierran.
// ============================================================================
async function calcularFilaReporte(a, pagosAlumno, vencimientos, mesActual) {
  const estadoCuotas={}, fechasPago={}, montosPago={}, detalleCuotas={};
  const porFecha = a.metodo_resolucion === 'fecha';
  const res = (pagosAlumno && pagosAlumno.length)
    ? await calcularResultadoPuro(pagosAlumno.map(p=>Object.assign({},p)), a, a.id, vencimientos, porFecha)
    : null;
  const ppf = await getPreciosPorFecha(a.id, a);
  const hoy = new Date();
  const vencDe = n => vencimientos && vencimientos[n-1];
  const precioPendiente = n => {
    const pr = ppf(vencDe(n));
    if (MESES_TODO_EL_MES.includes(n)) return pr.precio_bonificado;
    const v = vencDe(n);
    if (!v) return pr.precio_normal;
    const [dv,mv,yv] = v.split('/');
    return hoy <= new Date(parseInt(yv),parseInt(mv)-1,parseInt(dv),23,59,59) ? pr.precio_bonificado : pr.precio_normal;
  };
  const R = n => res ? res[n] : {monto:0, fecha:null, estado:'pendiente'};
  const totalReal = (pagosAlumno||[]).filter(p=>p.medio!=='Bonificación').reduce((s,p)=>s+(parseFloat(p.monto)||0),0);

  // Cuota 10 gratis: las 9 anteriores cerradas, y ninguna por encima del bonificado.
  let c10g = false;
  if (res && await cuota10Activa()) {
    c10g = true;
    for (let n=1;n<=9;n++) {
      const r = R(n);
      // Una cuota cerrada por bonificación total (perdón) no cuenta en contra: no fue un pago fuera de fecha.
      const cerradaPorBonif = (r.bonif||0) > 0 && (r.bonif||0) >= r.monto - 1;
      if (r.estado !== 'pagada' || !(cerradaPorBonif || MESES_TODO_EL_MES.includes(n) || r.monto <= ppf(vencDe(n)).precio_bonificado + 1)) { c10g = false; break; }
    }
  }

  const pendientes = [];
  for (let n=1;n<=10;n++) {
    const r = R(n);
    const vencida = MESES_IDX[n-1] <= mesActual;
    // Cuota 10 ganada: se muestra siempre como bonificada (aunque el motor la haya marcado cerrada sin plata)
    if (n===10 && c10g && !(r.monto>0)) { estadoCuotas[n]='gratis'; continue; }
    if (!vencida) {
      // Mes que todavía no llegó: solo se muestra si ya está cerrada (pagada por adelantado)
      if (r.estado === 'pagada') {
        estadoCuotas[n]='pagada';
        if (r.fecha) fechasPago[n]=String(r.fecha).slice(0,10);
        if (r.monto>0) montosPago[n]=r.monto;
      } else if (n===10 && c10g) estadoCuotas[n]='gratis'; // ya la ganó: se muestra desde que completa las 9 a término
      else estadoCuotas[n]='futura';
      continue;
    }
    if (r.estado === 'pagada') {
      estadoCuotas[n]='pagada';
      if (r.fecha) fechasPago[n]=String(r.fecha).slice(0,10);
      if (r.monto>0) montosPago[n]=r.monto;
    } else if (n===10 && c10g) {
      estadoCuotas[n]='gratis';
    } else {
      const precio = precioPendiente(n);
      const pagado = r.monto;
      estadoCuotas[n]='pendiente';
      if (r.fecha) fechasPago[n]=String(r.fecha).slice(0,10);
      if (pagado>0) montosPago[n]=pagado;
      const debe = Math.max(0, precio - pagado);
      detalleCuotas[n] = {precio, pagado, debe};
      pendientes.push(n);
    }
  }

  // Plata SIN APLICAR: lo cobrado que no quedó asignado a ninguna cuota (ni siquiera adelantada).
  // Una cuota futura ya cerrada ("pagada por adelantado") NO es saldo a favor: esa plata ya está usada.
  let asignado = 0;
  for (let n=1;n<=10;n++) asignado += R(n).monto - (R(n).bonif||0);
  let sinAplicar = Math.max(0, totalReal - asignado);
  if (sinAplicar < 1) sinAplicar = 0;

  // La plata sin aplicar se descuenta de las cuotas pendientes, de la más vieja a la más nueva:
  // si todavía queda deuda, no hay saldo a favor; si sobra, es saldo a favor. Nunca las dos cosas.
  const totalDebe = pendientes.reduce((s,n)=>s+detalleCuotas[n].debe,0);
  let aDescontar = sinAplicar;
  for (const n of pendientes) {
    const d = detalleCuotas[n];
    const toma = Math.min(aDescontar, d.debe);
    if (toma > 0) { d.debe -= toma; d.compensado = toma; aDescontar -= toma; }
    if (d.debe <= 0.5) { d.debe = 0; estadoCuotas[n] = 'compensada'; }
  }
  const deudaReal = Math.max(0, totalDebe - sinAplicar);
  const creditoNeto = Math.max(0, sinAplicar - totalDebe);

  // Mora: 3 o más cuotas pendientes sin ningún pago
  const cuotasImpagas = pendientes.filter(n => estadoCuotas[n]==='pendiente' && detalleCuotas[n].pagado===0).length;
  const tienesMoraFlag = cuotasImpagas >= 3;
  return {estadoCuotas,fechasPago,montosPago,deudaReal,creditoNeto,detalleCuotas,totalPagado:totalReal,c10g,tienesMoraFlag};
}

// Todos los pagos de un conjunto de alumnos, agrupados por alumno (una sola consulta)
async function pagosPorAlumno(ids) {
  const filas = await q('SELECT * FROM pagos WHERE alumno_id=ANY($1)', [ids]);
  const mapa = {};
  filas.forEach(p => { (mapa[p.alumno_id] = mapa[p.alumno_id] || []).push(p); });
  return mapa;
}

app.get('/api/reporte', async (req,res) => {
  const alumnos=await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
  const mesActual=mesDelAnio();
  const vencimientosReporte=await getVencimientos();
  const mapPagos=await pagosPorAlumno(alumnos.map(a=>a.id));
  const resultado=[];
  for(const a of alumnos) {
    const f=await calcularFilaReporte(a,mapPagos[a.id]||[],vencimientosReporte,mesActual);
    resultado.push({id:a.id,nombre:a.nombre,curso:a.curso,precio_normal:parseFloat(a.precio_normal),precio_bonificado:parseFloat(a.precio_bonificado),cuits:a.cuits,telefono:a.telefono||'',activo:a.activo,estadoCuotas:f.estadoCuotas,fechasPago:f.fechasPago,montosPago:f.montosPago,deudaReal:f.deudaReal,detalleCuotas:f.detalleCuotas,totalPagado:f.totalPagado,cuota10Gratis:f.c10g,tienesMora:f.tienesMoraFlag,saldo_favor:f.creditoNeto,metodoResolucion:a.metodo_resolucion||'concepto'});
  }
  res.json(resultado);
});

// Corregir fechas de pagos bancarios al valor real del archivo
app.get('/api/corregir-fechas-banco', async (req,res) => {
  const correcciones = [{"id":435,"fecha_real":"2/5/2026"},{"id":431,"fecha_real":"7/5/2026"},{"id":430,"fecha_real":"11/5/2026"},{"id":428,"fecha_real":"11/5/2026"},{"id":426,"fecha_real":"13/5/2026"},{"id":424,"fecha_real":"6/5/2026"},{"id":382,"fecha_real":"11/5/2026"}];
  let corregidos = 0;
  for (const c of correcciones) {
    await q('UPDATE pagos SET fecha=$1 WHERE id=$2', [c.fecha_real, c.id]);
    // También actualizar las cuotas asociadas
    await q('UPDATE cuotas SET fecha_pago=$1 WHERE alumno_id=(SELECT alumno_id FROM pagos WHERE id=$2) AND fecha_pago=(SELECT fecha FROM pagos WHERE id=$2)', [c.fecha_real, c.id]);
    corregidos++;
  }
  res.json({ ok: true, corregidos });
});

// Bonificar cuota
app.post('/api/bonificar', async (req, res) => {
  const { alumnoId, numCuota, monto, motivo } = req.body;
  const alumno = await q1('SELECT * FROM alumnos WHERE id=$1', [alumnoId]);
  if (!alumno) return res.json({ ok: false, error: 'Alumno no encontrado' });
  const fecha = new Date().toLocaleDateString('es-AR');
  // El "monto" que se perdona es informativo (queda documentado en el concepto del pago),
  // NO plata real: no se refleja en cuotas.monto_pagado. Se preserva la plata real que ya
  // hubiera en la cuota (ej. un pago parcial previo) y solo se fuerza el estado a 'pagada' —
  // exactamente el mismo criterio que usan los motores de reordenamiento (detectarBonificaciones),
  // para que un "Reordenar todos" posterior no cambie nada de lo que se bonificó a mano.
  const cuotaExistente = await q1('SELECT id, monto_pagado FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2', [alumnoId, numCuota]);
  if (cuotaExistente) {
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2 WHERE alumno_id=$3 AND numero_cuota=$4',
      ['pagada', fecha, alumnoId, numCuota]);
  } else {
    await q('INSERT INTO cuotas (alumno_id, numero_cuota, estado, fecha_pago, monto_pagado) VALUES ($1,$2,$3,$4,$5)',
      [alumnoId, numCuota, 'pagada', fecha, 0]);
  }
  const concepto = `Cuota ${numCuota} (${MESES_NOMBRE_ALL[numCuota-1]} ${ANIO()}) — Bonificada${motivo ? ': ' + motivo : ''}`;
  await q('INSERT INTO pagos (fecha,alumno_id,alumno_nombre,curso,monto,concepto,medio,origen) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [fecha, alumnoId, alumno.nombre, alumno.curso, monto, concepto, 'Bonificación', 'Bonificación manual']);
  await recalcularSaldoFavor(alumnoId);
  res.json({ ok: true });
});

// Alumnos con las cuotas 1 a 8 pagadas a término (con descuento) que todavía pueden ganar la cuota 10
// gratis pagando la 9 antes de su vencimiento. Incluye a los que ya la pagaron a término (ya ganada).
async function candidatosCuota10(alumnos, mapPagos, vencimientos) {
  const filas = [];
  if (!(await cuota10Activa())) return filas;
  const hoy = new Date();
  const [dv,mv,yv] = String(vencimientos[8]||'').split('/');
  const dVenc9 = new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23,59,59);
  for (const a of alumnos) {
    const pagos = mapPagos[a.id] || [];
    const porFecha = a.metodo_resolucion === 'fecha';
    const r = await calcularResultadoPuro(pagos.map(p=>Object.assign({},p)), a, a.id, vencimientos, porFecha);
    const ppf = await getPreciosPorFecha(a.id, a);
    let ok = true;
    for (let n=1;n<=8;n++) {
      const cerradaPorBonif = (r[n].bonif||0) > 0 && (r[n].bonif||0) >= r[n].monto - 1;
      if (r[n].estado !== 'pagada' || !(cerradaPorBonif || MESES_TODO_EL_MES.includes(n) || r[n].monto <= ppf(vencimientos[n-1]).precio_bonificado + 1)) { ok = false; break; }
    }
    if (!ok) continue;
    const precio9 = ppf(vencimientos[8]).precio_bonificado;
    const pagado9 = r[9].monto || 0;
    const cerrada9 = r[9].estado === 'pagada' && r[9].monto <= precio9 + 1;
    const yaGanada = cerrada9; // 9 cerrada con descuento => cuota 10 gratis
    filas.push({
      id:a.id, alumno:a.nombre, curso:a.curso, telefono:a.telefono||'',
      vencimiento9: vencimientos[8], precio9, pagado9,
      aPagar: yaGanada ? 0 : Math.max(0, precio9 - pagado9),
      estado: yaGanada ? 'Ya ganada (pagó la cuota 9 a término)' : (hoy > dVenc9 ? 'Venció el plazo' : 'Puede ganarla')
    });
  }
  return filas;
}

app.get('/api/reporte/bonificacion-ultima-cuota', async (req, res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const vencimientos = await getVencimientos();
    const mapPagos = await pagosPorAlumno(alumnos.map(a=>a.id));
    const filas = await candidatosCuota10(alumnos, mapPagos, vencimientos);
    if (req.query.formato === 'json') return res.json({ ok:true, cantidad:filas.length, filas });
    const esc = v => '"' + String(v==null?'':v).replace(/"/g,'""') + '"';
    const cab = ['Alumno','Curso','Teléfono','Vence cuota 9','Cuota 9 con descuento','Ya pagado de la cuota 9','A pagar para ganar la cuota 10 gratis','Estado'];
    const lineas = [cab.map(esc).join(';')].concat(filas.map(f => [f.alumno,f.curso,f.telefono,f.vencimiento9,f.precio9,f.pagado9,f.aPagar,f.estado].map(esc).join(';')));
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="bonificacion-cuota-10.csv"');
    res.send('﻿' + lineas.join('\r\n'));
  } catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

// Corrige a qué cuota apunta una bonificación mal cargada (solo pagos con medio 'Bonificación').
// Uso: /api/corregir-bonificacion/ID_PAGO/NUEVA_CUOTA   (ej. /api/corregir-bonificacion/722/4)
app.get('/api/corregir-bonificacion/:pagoId/:cuota', async (req, res) => {
  try {
    const cuota = parseInt(req.params.cuota);
    if (!(cuota >= 1 && cuota <= 10)) return res.json({ ok:false, error:'Cuota inválida' });
    const pago = await q1('SELECT * FROM pagos WHERE id=$1', [req.params.pagoId]);
    if (!pago) return res.json({ ok:false, error:'Pago no encontrado' });
    if (pago.medio !== 'Bonificación') return res.json({ ok:false, error:'Ese pago no es una bonificación' });
    const antes = pago.concepto;
    const nuevo = String(antes).replace(/cuota\s+\d+\s*\([^)]*\)/i, `Cuota ${cuota} (${MESES_NOMBRE_ALL[cuota-1]} ${ANIO()})`);
    if (nuevo === antes) return res.json({ ok:false, error:'No pude reescribir el concepto', concepto:antes });
    await q('UPDATE pagos SET concepto=$1 WHERE id=$2', [nuevo, pago.id]);
    await recalcularSaldoFavor(pago.alumno_id);
    res.json({ ok:true, alumno_id:pago.alumno_id, antes, despues:nuevo });
  } catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

// Auditoría SOLO LECTURA: bonificaciones que el cálculo ignora (o aplica solo en parte) porque
// la cuota a la que apuntan ya estaba cubierta. Suelen ser bonificaciones cargadas a la cuota equivocada.
app.get('/api/auditoria/bonificaciones', async (req, res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const vencimientos = await getVencimientos();
    const mapPagos = await pagosPorAlumno(alumnos.map(a=>a.id));
    const out = [];
    for (const a of alumnos) {
      const pagos = mapPagos[a.id] || [];
      const bon = detectarBonificaciones(pagos);
      if (!Object.keys(bon).length) continue;
      const r = await calcularResultadoPuro(pagos.map(p=>Object.assign({},p)), a, a.id, vencimientos, a.metodo_resolucion==='fecha');
      for (const n in bon) {
        const aplicado = (r[n] && r[n].bonif) || 0;
        if (aplicado < bon[n].monto - 0.5) out.push({ alumno_id:a.id, alumno:a.nombre, cuota:parseInt(n), bonificado:bon[n].monto, aplicado });
      }
    }
    res.json({ ok:true, cantidad:out.length, hallazgos:out });
  } catch (e) { res.status(500).json({ ok:false, error:e.message }); }
});

app.post('/api/reimputar', async (req,res) => {
  const {alumnoId,cuotaOrigen,cuotaDestino}=req.body;
  const origen=await q1('SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2',[alumnoId,cuotaOrigen]);
  if(!origen||origen.estado!=='pagada') return res.json({ok:false,error:'Cuota origen no está pagada'});
  const destino=await q1('SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2',[alumnoId,cuotaDestino]);

  if (destino && (destino.estado==='pagada' || parseFloat(destino.monto_pagado)>0)) {
    // La cuota destino ya tiene datos propios (pago real o una reimputación previa):
    // intercambiar en vez de pisar, para no perder esa información.
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3,compensada=$4 WHERE alumno_id=$5 AND numero_cuota=$6',
      [origen.estado,origen.fecha_pago,origen.monto_pagado,origen.compensada,alumnoId,cuotaDestino]);
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3,compensada=$4 WHERE alumno_id=$5 AND numero_cuota=$6',
      [destino.estado,destino.fecha_pago,destino.monto_pagado,destino.compensada,alumnoId,cuotaOrigen]);
  } else {
    // Cuota destino vacía: mover el pago tal cual, sin nada que perder
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3,compensada=$4 WHERE alumno_id=$5 AND numero_cuota=$6',['pagada',origen.fecha_pago,origen.monto_pagado,origen.compensada,alumnoId,cuotaDestino]);
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3,compensada=$4 WHERE alumno_id=$5 AND numero_cuota=$6',['pendiente','',0,false,alumnoId,cuotaOrigen]);
  }

  // Actualizar el texto del pago que menciona la cuota origen para reflejar el nuevo número
  const pago=await q1('SELECT * FROM pagos WHERE alumno_id=$1 AND concepto ~ $2 ORDER BY id DESC LIMIT 1',[alumnoId,`Cuota ${cuotaOrigen}( |,|\\()`]);
  if(pago){await q('UPDATE pagos SET concepto=$1 WHERE id=$2',[pago.concepto.replace(`Cuota ${cuotaOrigen} (${MESES_NOMBRE_ALL[cuotaOrigen-1]} ${ANIO()})`,`Cuota ${cuotaDestino} (${MESES_NOMBRE_ALL[cuotaDestino-1]} ${ANIO()})`),pago.id]);}
  await recalcularSaldoFavor(alumnoId);
  res.json({ok:true});
});

// Auditoría: alumnos cuyo precio plano no coincide con la fila de la vigencia que rige hoy.
// ?reparar=plano  -> deja la vigencia igual al precio del alumno
// ?reparar=vigencia -> deja el precio del alumno igual a la vigencia
app.get('/api/auditoria/precios', async (req,res) => {
  const v = await vigenciaActual();
  if (!v) return res.json({ok:false,error:'No hay vigencia vigente'});
  const filas = await q(`SELECT a.id,a.nombre,a.precio_especial,a.precio_normal AS an,a.precio_bonificado AS ab,ap.precio_normal AS vn,ap.precio_bonificado AS vb
    FROM alumnos a LEFT JOIN aranceles_precios ap ON ap.alumno_id=a.id AND ap.arancel_id=$1 WHERE a.activo=TRUE ORDER BY a.nombre`, [v.id]);
  const dif = filas.filter(f => f.vn === null || parseFloat(f.an)!==parseFloat(f.vn) || parseFloat(f.ab)!==parseFloat(f.vb));
  if (req.query.reparar) {
    for (const f of dif) {
      if (req.query.reparar==='vigencia' && f.vn!==null) await q('UPDATE alumnos SET precio_normal=$1,precio_bonificado=$2 WHERE id=$3',[f.vn,f.vb,f.id]);
      else await sincronizarVigenciaActual(f.id, parseFloat(f.an)||0, parseFloat(f.ab)||0);
    }
    _vigCache = null;
  }
  res.json({ok:true, vigencia:v, total_activos:filas.length, con_diferencia:dif.length,
    alumnos:dif.map(f=>({id:f.id,nombre:f.nombre,especial:f.precio_especial,alumno:[f.an,f.ab],vigencia:f.vn===null?null:[f.vn,f.vb]})),
    reparado:req.query.reparar||null});
});

app.get('/api/aranceles', async (req,res) => { res.json(await q('SELECT * FROM aranceles ORDER BY desde DESC')); });
app.post('/api/aranceles', async (req,res) => {
  const {desde,descripcion}=req.body;
  const r=await q('INSERT INTO aranceles (desde,descripcion,creado) VALUES ($1,$2,$3) RETURNING id',[desde,descripcion||'',new Date().toISOString()]);
  const id=r[0].id;
  const alumnos=await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
  for(const a of alumnos) await q('INSERT INTO aranceles_precios (arancel_id,alumno_id,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4)',[id,a.id,a.precio_normal,a.precio_bonificado]);
  // Clonar precios por curso del arancel anterior, o calcular del promedio
  const prevArancel=await q1('SELECT id FROM aranceles WHERE id!=$1 ORDER BY desde DESC LIMIT 1',[id]);
  if(prevArancel) {
    const prevCursos=await q('SELECT * FROM aranceles_cursos WHERE arancel_id=$1',[prevArancel.id]);
    for(const c of prevCursos) await q('INSERT INTO aranceles_cursos (arancel_id,curso,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',[id,c.curso,c.precio_normal,c.precio_bonificado]);
  } else {
    const cursos=await q("SELECT DISTINCT curso FROM alumnos WHERE activo=TRUE AND curso!='' ORDER BY curso");
    for(const c of cursos) {
      const precios=await q('SELECT precio_normal,precio_bonificado FROM alumnos WHERE curso=$1 AND activo=TRUE AND (precio_especial=FALSE OR precio_especial IS NULL)',[c.curso]);
      if(!precios.length) continue;
      const pn=Math.round(precios.reduce((s,p)=>s+Number(p.precio_normal),0)/precios.length);
      const pb=Math.round(precios.reduce((s,p)=>s+Number(p.precio_bonificado),0)/precios.length);
      await q('INSERT INTO aranceles_cursos (arancel_id,curso,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING',[id,c.curso,pn,pb]);
    }
  }
  res.json({ok:true,id});
});
app.get('/api/aranceles/:id/precios', async (req,res) => { res.json(await q('SELECT ap.*,a.nombre,a.curso,a.precio_especial FROM aranceles_precios ap JOIN alumnos a ON ap.alumno_id=a.id WHERE ap.arancel_id=$1 ORDER BY a.curso,a.nombre',[req.params.id])); });
// Agrega a la vigencia los alumnos activos que quedaron afuera (por ej. alumnos dados de
// alta después de haberse creado la vigencia) — usa el precio actual de cada uno.
app.post('/api/aranceles/:id/completar-faltantes', async (req,res) => {
  const arancelId = req.params.id;
  const faltantes = await q(
    `SELECT a.* FROM alumnos a WHERE a.activo=TRUE
     AND NOT EXISTS (SELECT 1 FROM aranceles_precios ap WHERE ap.arancel_id=$1 AND ap.alumno_id=a.id)`,
    [arancelId]
  );
  for (const a of faltantes) {
    await q('INSERT INTO aranceles_precios (arancel_id,alumno_id,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4)',
      [arancelId, a.id, a.precio_normal, a.precio_bonificado]);
  }
  res.json({ ok:true, agregados: faltantes.length, alumnos: faltantes.map(a=>a.nombre) });
});
app.put('/api/aranceles/:id/precios', async (req,res) => {
  const {precios}=req.body; const hoy=new Date().toISOString().slice(0,10);
  const arancel=await q1('SELECT * FROM aranceles WHERE id=$1',[req.params.id]);
  // Solo la vigencia que rige hoy actualiza el precio del alumno: editar una vigencia vieja no debe pisarlo.
  const vAct=await vigenciaActual(); const esActual=!!(arancel&&vAct&&vAct.id===arancel.id);
  _vigCache=null;
  for(const p of precios){
    await q('UPDATE aranceles_precios SET precio_normal=$1,precio_bonificado=$2 WHERE arancel_id=$3 AND alumno_id=$4',[p.precio_normal,p.precio_bonificado,req.params.id,p.alumno_id]);
    if(esActual) await q('UPDATE alumnos SET precio_normal=$1,precio_bonificado=$2 WHERE id=$3',[p.precio_normal,p.precio_bonificado,p.alumno_id]);
  }
  res.json({ok:true});
});
// Precios por curso
app.get('/api/aranceles/:id/cursos', async (req,res) => {
  res.json(await q('SELECT * FROM aranceles_cursos WHERE arancel_id=$1 ORDER BY curso',[req.params.id]));
});
app.put('/api/aranceles/:id/cursos', async (req,res) => {
  const {curso,precio_normal,precio_bonificado,desde_cuota}=req.body;
  const arancel=await q1('SELECT * FROM aranceles WHERE id=$1',[req.params.id]);
  if(!arancel) return res.json({ok:false, error:'Vigencia no encontrada', idRecibido:req.params.id});
  await q('INSERT INTO aranceles_cursos (arancel_id,curso,precio_normal,precio_bonificado) VALUES ($1,$2,$3,$4) ON CONFLICT (arancel_id,curso) DO UPDATE SET precio_normal=$3,precio_bonificado=$4',[req.params.id,curso,precio_normal,precio_bonificado]);
  const vActC=await vigenciaActual(); const esActualC=!!(vActC&&vActC.id===arancel.id);
  _vigCache=null;
  const alumnos=await q('SELECT id FROM alumnos WHERE curso=$1 AND activo=TRUE AND (precio_especial=FALSE OR precio_especial IS NULL)',[curso]);
  for(const a of alumnos) {
    if(esActualC) await q('UPDATE alumnos SET precio_normal=$1,precio_bonificado=$2 WHERE id=$3',[precio_normal,precio_bonificado,a.id]);
    await q('UPDATE aranceles_precios SET precio_normal=$1,precio_bonificado=$2 WHERE arancel_id=$3 AND alumno_id=$4',[precio_normal,precio_bonificado,req.params.id,a.id]);
    if(desde_cuota && desde_cuota!=='ninguna') {
      const desdeCuota=desde_cuota==='futuras'?(mesDelAnio()+1):parseInt(desde_cuota);
      await q('UPDATE cuotas SET monto_pagado=$1 WHERE alumno_id=$2 AND estado=$3 AND numero_cuota>=$4',[precio_normal,a.id,'pendiente',desdeCuota]);
    }
  }
  // Releer lo que realmente quedó grabado, para diagnosticar sin depender de logs
  const filaGuardada = await q1('SELECT * FROM aranceles_cursos WHERE arancel_id=$1 AND curso=$2',[req.params.id,curso]);
  res.json({ok:true, afectados:alumnos.length, recibido:{curso,precio_normal,precio_bonificado,desde_cuota,idVigencia:req.params.id}, filaGuardada});
});
// Precio especial por alumno
app.put('/api/alumnos/:id/precio-especial', async (req,res) => {
  const {precio_especial,precio_normal,precio_bonificado}=req.body;
  await q('UPDATE alumnos SET precio_especial=$1,precio_normal=$2,precio_bonificado=$3 WHERE id=$4',[precio_especial,precio_normal,precio_bonificado,req.params.id]);
  await sincronizarVigenciaActual(parseInt(req.params.id), parseFloat(precio_normal)||0, parseFloat(precio_bonificado)||0);
  res.json({ok:true});
});
app.delete('/api/aranceles/:id', async (req,res) => {
  await q('DELETE FROM aranceles_precios WHERE arancel_id=$1',[req.params.id]);
  await q('DELETE FROM aranceles_cursos WHERE arancel_id=$1',[req.params.id]);
  await q('DELETE FROM aranceles WHERE id=$1',[req.params.id]); res.json({ok:true});
});

// Restaura cuotas + saldo_favor + metodo_resolucion al snapshot tomado justo antes de
// correr "Reimputar todos" (backup_pre_reimputar.json, generado desde /api/exportar/todo).
// NO toca la tabla "pagos" — esa nunca se modifica con el reordenamiento, así que la plata
// real nunca está en riesgo. Es un disyuntor de emergencia de un solo click por si el bulk
// deja algo peor de lo que estaba.
app.post('/api/restaurar-snapshot-pre-reimputar', async (req, res) => {
  try {
    const fs = require('fs');
    const path = require('path');
    const snapshotPath = path.join(__dirname, 'backup_pre_reimputar.json');
    if (!fs.existsSync(snapshotPath)) {
      return res.json({ ok: false, error: 'No se encontró backup_pre_reimputar.json en el servidor' });
    }
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    const alumnoIds = snapshot.alumnos.map(a => a.id);

    // 1) Borrar las cuotas actuales de esos alumnos y recrearlas tal cual estaban en el snapshot.
    await q('DELETE FROM cuotas WHERE alumno_id = ANY($1)', [alumnoIds]);
    for (const c of snapshot.cuotas) {
      await q(
        'INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,$6)',
        [c.alumno_id, c.numero_cuota, c.estado, c.fecha_pago || '', c.monto_pagado, !!c.compensada]
      );
    }

    // 2) Restaurar saldo_favor y metodo_resolucion de cada alumno.
    for (const a of snapshot.alumnos) {
      await q('UPDATE alumnos SET saldo_favor=$1, metodo_resolucion=$2 WHERE id=$3',
        [a.saldo_favor || 0, a.metodo_resolucion || 'concepto', a.id]);
    }

    res.json({ ok: true, alumnosRestaurados: snapshot.alumnos.length, cuotasRestauradas: snapshot.cuotas.length, snapshotTomadoEl: snapshot.exportado });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.get('/api/diagnostico/cuotas/:nombre', async (req,res) => {
  const n=decodeURIComponent(req.params.nombre).toUpperCase();
  const alumno=await q1('SELECT * FROM alumnos WHERE nombre LIKE $1',[`%${n}%`]);
  if(!alumno) return res.json({error:'No encontrado'});
  res.json({alumno:alumno.nombre,id:alumno.id,cuotas:await q('SELECT * FROM cuotas WHERE alumno_id=$1 ORDER BY numero_cuota',[alumno.id])});
});

// RESTAURAR cuotas históricas al estado original del Excel
app.get('/api/restaurar-historicos', async (req,res) => {
  const pagosHist = [{id:1,c:[true,true,false]},{id:2,c:[true,true,false]},{id:3,c:[true,true,false]},{id:4,c:[true,false,false]},{id:5,c:[true,true,true]},{id:6,c:[false,false,true]},{id:7,c:[true,true,true]},{id:8,c:[true,true,true]},{id:9,c:[true,true,false]},{id:10,c:[false,false,false]},{id:11,c:[true,true,true]},{id:12,c:[true,true,true]},{id:13,c:[false,true,true]},{id:14,c:[true,true,false]},{id:15,c:[true,true,true]},{id:16,c:[true,true,true]},{id:17,c:[true,true,true]},{id:18,c:[true,true,true]},{id:19,c:[true,true,true]},{id:20,c:[false,true,false]},{id:21,c:[false,false,false]},{id:22,c:[true,true,true]},{id:23,c:[true,true,true]},{id:24,c:[true,true,false]},{id:25,c:[true,true,true]},{id:26,c:[true,false,false]},{id:27,c:[true,true,true]},{id:28,c:[true,true,true]},{id:29,c:[true,true,false]},{id:30,c:[true,true,false]},{id:31,c:[false,false,false]},{id:32,c:[true,true,true]},{id:33,c:[true,true,false]},{id:34,c:[true,true,true]},{id:35,c:[false,true,true]},{id:36,c:[true,true,false]},{id:37,c:[true,true,true]},{id:38,c:[true,true,true]},{id:39,c:[true,true,true]},{id:40,c:[true,true,true]},{id:41,c:[true,true,true]},{id:42,c:[true,true,true]},{id:43,c:[true,true,false]},{id:44,c:[true,true,false]},{id:45,c:[true,true,false]},{id:46,c:[true,true,false]},{id:47,c:[true,true,true]},{id:48,c:[true,true,false]},{id:49,c:[true,true,true]},{id:50,c:[true,true,false]},{id:51,c:[true,true,false]},{id:52,c:[true,true,false]},{id:53,c:[true,true,false]},{id:54,c:[true,true,false]},{id:55,c:[false,true,false]},{id:56,c:[false,false,false]},{id:57,c:[true,true,true]},{id:58,c:[true,true,false]},{id:59,c:[true,true,true]},{id:60,c:[true,true,true]},{id:61,c:[false,true,true]},{id:62,c:[true,true,true]},{id:63,c:[true,true,true]},{id:64,c:[true,true,true]},{id:65,c:[true,true,true]},{id:66,c:[true,true,true]},{id:67,c:[true,true,true]},{id:68,c:[false,true,true]},{id:69,c:[true,true,true]},{id:70,c:[true,true,true]},{id:71,c:[true,true,true]},{id:72,c:[true,true,true]},{id:73,c:[true,true,false]},{id:74,c:[true,true,false]},{id:75,c:[true,true,true]},{id:76,c:[false,false,false]},{id:77,c:[true,true,true]},{id:78,c:[true,true,false]},{id:79,c:[true,true,false]},{id:80,c:[true,true,true]},{id:81,c:[true,true,true]},{id:82,c:[false,false,false]},{id:83,c:[false,false,false]},{id:84,c:[true,true,false]},{id:85,c:[true,true,true]},{id:86,c:[true,true,false]},{id:87,c:[false,true,true]},{id:88,c:[true,true,false]},{id:89,c:[true,true,false]},{id:90,c:[true,true,false]},{id:91,c:[true,true,true]},{id:92,c:[true,true,true]},{id:93,c:[true,true,true]},{id:94,c:[true,true,true]},{id:95,c:[true,true,true]},{id:96,c:[true,true,true]},{id:97,c:[true,true,true]},{id:98,c:[true,true,true]},{id:99,c:[false,false,false]},{id:100,c:[true,true,true]},{id:101,c:[true,true,true]},{id:102,c:[true,true,false]},{id:103,c:[true,false,false]},{id:104,c:[true,true,true]},{id:105,c:[false,true,false]},{id:106,c:[true,true,true]},{id:107,c:[true,true,true]},{id:108,c:[true,true,true]},{id:109,c:[true,true,true]},{id:110,c:[true,true,false]},{id:111,c:[true,true,true]},{id:112,c:[true,false,false]},{id:113,c:[true,true,true]},{id:114,c:[true,true,false]},{id:115,c:[true,true,false]},{id:116,c:[true,true,false]},{id:117,c:[true,true,false]},{id:118,c:[true,false,true]},{id:119,c:[true,true,true]},{id:120,c:[true,true,false]},{id:121,c:[true,true,false]},{id:122,c:[false,false,false]},{id:123,c:[true,true,false]},{id:124,c:[true,true,true]},{id:125,c:[true,true,true]},{id:126,c:[true,true,false]},{id:127,c:[true,true,true]},{id:128,c:[false,true,false]},{id:129,c:[true,true,true]},{id:130,c:[true,true,true]},{id:131,c:[false,true,false]},{id:132,c:[true,true,true]},{id:133,c:[true,true,true]},{id:134,c:[true,true,true]},{id:135,c:[true,true,false]},{id:136,c:[true,true,false]},{id:137,c:[true,true,true]},{id:138,c:[true,true,true]},{id:139,c:[true,true,true]},{id:140,c:[true,true,true]},{id:141,c:[true,false,false]},{id:142,c:[true,true,true]},{id:143,c:[true,true,true]},{id:144,c:[false,true,true]},{id:145,c:[true,true,true]},{id:146,c:[true,true,true]},{id:147,c:[true,true,false]},{id:148,c:[false,true,false]},{id:149,c:[true,true,true]},{id:150,c:[true,true,true]},{id:151,c:[true,true,true]},{id:152,c:[true,true,true]},{id:153,c:[true,true,true]},{id:154,c:[true,true,true]}];

  const FECHAS={"CARABAJAL ANA PAULA":{"1":"2026-03-31","2":"","3":""},"MAURIN GIANA":{"1":"2026-03-10","2":"2026-04-09","3":""},"MARTINEZ CARBAJO IVAN":{"1":"2026-03-12","2":"2026-04-09","3":""},"NIEVA GUEMES MIA ISABELLA":{"1":"2026-03-31","2":"","3":""},"BENICIO BELEN":{"1":"2026-03-21","2":"2026-04-09","3":"2026-05-08"},"CARI, NIRVANA":{"1":"","2":"","3":"2026-05-11"},"DIAZ LOLA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-09"},"NUGHES, LEON":{"1":"2026-03-02","2":"","3":"2026-05-12"},"TRONCOSO ALMA":{"1":"2026-03-26","2":"2026-04-23","3":""},"ALCALA, MATEO":{"1":"","2":"","3":""},"APAZA BORELLI, VERONICA":{"1":"2026-03-04","2":"2026-04-09","3":"2026-05-07"},"GARCIA, NICOLE":{"1":"2026-03-10","2":"2026-04-07","3":"2026-05-05"},"GUZMAN, INAKI":{"1":"","2":"2026-04-09","3":"2026-05-10"},"LARA LUCIO":{"1":"2026-04-07","2":"2026-04-07","3":""},"LOPEZ BERRUEZO, PILAR":{"1":"2026-03-12","2":"2026-04-09","3":"2026-05-11"},"RUSSO RADA, FRANCESCA":{"1":"2026-03-03","2":"2026-04-07","3":"2026-05-08"},"MORALES BELLIDO ALVARO":{"1":"2026-03-26","2":"2026-05-04","3":"2026-05-04"},"MARTINEZ RUIZ BAUTISTA":{"1":"2026-03-10","2":"2026-05-14","3":"2026-05-14"},"ALTOBELLI, ANA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-06"},"MARTINEZ ARGANARAZ ARIEL":{"1":"","2":"2026-04-13","3":""},"LOPEZ GARCIA VALENTINA":{"1":"","2":"","3":""},"CARDENAS, ARACELI":{"1":"2026-03-10","2":"2026-04-10","3":"2026-05-11"},"MORALES, JUANA":{"1":"2026-03-12","2":"2026-04-07","3":"2026-05-05"},"MORALES, LAUTARO":{"1":"2026-03-09","2":"2026-04-06","3":""},"VILLARREAL, MELANIE":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-06"},"VERCELLINO IGNACIO":{"1":"2026-04-06","2":"","3":""},"PALACIOS ERNESTINA":{"1":"2026-03-09","2":"2026-03-31","3":"2026-05-05"},"CASAS, GUILLERMINA":{"1":"2026-03-02","2":"2026-04-01","3":"2026-05-01"},"DIAZ TORRES, JOSEFINA":{"1":"2026-03-03","2":"","3":""},"LOPEZ, AGNES":{"1":"2026-03-09","2":"2026-04-30","3":""},"MICOL, FRANCISCO":{"1":"","2":"","3":""},"VITALE GUADALUPE":{"1":"2026-03-09","2":"2026-04-07","3":"2026-05-08"},"CAMACHO AMPARO":{"1":"2026-03-17","2":"2026-04-09","3":""},"CANABIDES, ALLEGRA":{"1":"2026-03-19","2":"2026-04-09","3":"2026-05-11"},"FERNANDEZ AMARELIS":{"1":"","2":"2026-04-15","3":"2026-05-14"},"LUNA, SANTINO":{"1":"2026-03-17","2":"2026-04-09","3":""},"NUNEZ, ALEXANDER":{"1":"2026-03-10","2":"2026-04-07","3":"2026-05-05"},"QUIROGA AMPARO":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-11"},"SOSA, SANTIAGO":{"1":"2026-03-03","2":"2026-04-01","3":"2026-05-05"},"TOLABA CARABAJAL KARLA ARIANA":{"1":"2026-03-03","2":"2026-04-07","3":"2026-05-07"},"ZARATE LUCIA":{"1":"2026-03-05","2":"2026-04-09","3":"2026-05-11"},"ALVAREZ LOURDES":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-07"},"CABRERA AMADEO BENICIO":{"1":"2026-04-14","2":"2026-04-16","3":""},"GUANCA PATRICIO MATIAS FEDERICO":{"1":"2026-03-19","2":"2026-04-09","3":""},"CARRASCO, GAEL TIZIANO":{"1":"2026-03-02","2":"2026-04-15","3":""},"FLIA AMADO RUSSO":{"1":"2026-03-02","2":"2026-04-06","3":""},"FLIA BRITO":{"1":"","2":"2026-04-23","3":"2026-05-12"},"FLIA COTINI":{"1":"2026-03-26","2":"2026-04-30","3":""},"FLIA CAYO E Y RAFAELA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-09"},"FLIA CAYO A Y TAIEL":{"1":"2026-03-04","2":"2026-04-01","3":""},"FLIA DIAZ MORALES":{"1":"2026-03-10","2":"2026-04-09","3":""},"FLIA LACURI":{"1":"2026-03-03","2":"2026-04-09","3":""},"FLIA MAMANI RUIZ":{"1":"2026-03-04","2":"2026-03-30","3":""},"FLIA MARTINEZ":{"1":"2026-04-06","2":"2026-04-06","3":""},"FLIA MOYA":{"1":"","2":"2026-04-19","3":""},"FLIA ORTEGA":{"1":"","2":"","3":""},"FLIA RAMIREZ ORTUNO":{"1":"2026-03-12","2":"2026-04-09","3":"2026-05-11"},"FLIA RIVERO":{"1":"2026-03-05","2":"2026-04-08","3":""},"FLIA ROSAS":{"1":"2026-03-05","2":"2026-04-07","3":"2026-05-03"},"FLIA RUANO":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-06"},"FLIA OLIVEIRA BEJARANO":{"1":"","2":"2026-04-07","3":"2026-05-11"},"FLIA SANTAFE":{"1":"2026-03-03","2":"2026-04-09","3":"2026-05-06"},"FLIA GITIAN":{"1":"2026-04-07","2":"2026-04-07","3":"2026-05-11"},"FLIA SARAVIA":{"1":"2026-03-31","2":"2026-04-10","3":"2026-05-04"},"FLIA SUAREZ":{"1":"2026-03-11","2":"2026-04-09","3":"2026-05-11"},"FLIA TACTAGI":{"1":"2026-03-05","2":"2026-04-06","3":"2026-05-06"},"FLIA TEJERINA":{"1":"2026-03-10","2":"2026-04-10","3":"2026-05-10"},"FLIA TOLABA":{"1":"","2":"2026-04-09","3":"2026-05-11"},"FLIA VACA MONASTEROLO":{"1":"2026-03-05","2":"2026-04-08","3":"2026-05-05"},"FLIA VERCELLINO R":{"1":"2026-03-04","2":"2026-04-04","3":"2026-05-02"},"FLIA VILLAFANE GUITIAN":{"1":"2026-03-08","2":"2026-04-07","3":"2026-05-08"},"FLIA LIENDRO":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-11"},"FLIA CARI":{"1":"2026-03-09","2":"2026-04-01","3":""},"FLIA RIOS":{"1":"2026-03-09","2":"2026-04-07","3":""},"FLIA MARTINEZ ISAIAS TOBIAS":{"1":"2026-03-10","2":"2026-04-08","3":"2026-05-11"},"FLIA GASPAR GUITIAN":{"1":"","2":"","3":""},"FLIA FECCIA":{"1":"2026-03-31","2":"2026-04-08","3":"2026-05-11"},"FLIA RIOS THIAGO RUTH":{"1":"2026-03-31","2":"2026-04-13","3":""},"FLIA CASIMIRO":{"1":"2026-03-13","2":"2026-04-20","3":""},"ANTUNA MAITENA":{"1":"2026-03-05","2":"2026-04-05","3":"2026-05-04"},"CABRAL SIMON":{"1":"2026-03-03","2":"2026-04-09","3":"2026-05-06"},"CARDENAS, MAILEN":{"1":"","2":"","3":""},"CRUZ, LUDMILA":{"1":"","2":"","3":""},"GUANCA, YAHIR":{"1":"2026-03-09","2":"2026-04-09","3":""},"SORIA LIENDRO, LIA":{"1":"2026-03-10","2":"2026-05-13","3":"2026-05-13"},"CRUZ, EMA ISABELLA":{"1":"2026-05-11","2":"2026-05-11","3":""},"ROJAS, JAZMIN":{"1":"","2":"2026-04-09","3":"2026-05-08"},"REALES, LAUTARO":{"1":"","2":"2026-04-27","3":""},"SEGURA, VICTORIA":{"1":"2026-03-09","2":"2026-04-08","3":""},"SOTILLO CATALINA":{"1":"2026-03-15","2":"2026-04-09","3":""},"YAPURA, BAUTISTA":{"1":"2026-03-06","2":"2026-04-09","3":"2026-05-04"},"ROBLEDO MAXIMO":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-10"},"LAIME, DAIANA":{"1":"2026-03-04","2":"2026-04-08","3":"2026-05-04"},"ORELLANA, ORIANA":{"1":"2026-03-20","2":"2026-04-07","3":"2026-05-08"},"RICCO, TIZIANO":{"1":"2026-03-04","2":"2026-04-07","3":"2026-05-06"},"RODRIGUEZ, GENESIS":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-04"},"TOLABA, JEREMIAS":{"1":"2026-03-09","2":"2026-04-09","3":"2026-05-11"},"ALCALA BAUTISTA":{"1":"2026-03-06","2":"2026-04-07","3":"2026-05-07"},"MOLINA GUADALUPE":{"1":"","2":"","3":""},"CARRASCO, MATEO":{"1":"2026-03-04","2":"2026-04-01","3":"2026-05-05"},"CESPEDES PUPPI, JUAN EMILIO":{"1":"2026-03-03","2":"2026-04-08","3":"2026-05-05"},"CHOQUE JESUS GABRIEL":{"1":"2026-03-10","2":"2026-04-16","3":""},"GARCIA CARBAJAL, VALENTINO GABRIEL":{"1":"2026-03-31","2":"","3":""},"FLORES LUCAS":{"1":"2026-03-09","2":"2026-04-13","3":"2026-04-13"},"GERON CARMEN":{"1":"","2":"2026-04-14","3":""},"GUTIERREZ, EMMA":{"1":"2026-03-09","2":"2026-04-06","3":"2026-05-07"},"MONTES, LOLA":{"1":"2026-03-10","2":"2026-04-08","3":"2026-05-06"},"PARRILLA, VALENTINA":{"1":"2026-03-05","2":"2026-04-09","3":"2026-05-14"},"POSADAS, JEREMIAS":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-06"},"RIVERO, AGUSTIN":{"1":"2026-03-05","2":"2026-04-07","3":""},"SANGUEZO MIRANDA, LUZ":{"1":"2026-03-31","2":"2026-04-08","3":"2026-05-12"},"TERCERO, MATEO":{"1":"2026-04-06","2":"","3":""},"VEDIA, FELIPE":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-04"},"VELA, NAHIARA":{"1":"2026-03-09","2":"2026-04-09","3":""},"ZARATE FRANCESCA":{"1":"2026-04-09","2":"2026-04-09","3":""},"NERI SALVADOR":{"1":"2026-04-09","2":"2026-04-09","3":""},"CARMEN GUILLERMINA":{"1":"2026-04-09","2":"2026-04-09","3":""},"ABALOS, AYLEN":{"1":"2026-03-09","2":"","3":"2026-05-11"},"ACOSTA MIA":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-07"},"AGUILERA, MIA":{"1":"2026-03-02","2":"2026-04-01","3":""},"ANTONELLI, DONATO":{"1":"2026-03-10","2":"2026-04-09","3":""},"CAMPOS GIOVANI":{"1":"","2":"","3":""},"CASTRO, AGUSTIN":{"1":"2026-03-05","2":"2026-04-28","3":""},"GOMEZ, NAZARENO":{"1":"2026-03-09","2":"2026-04-06","3":"2026-05-04"},"GUTIERREZ, ZOEMI":{"1":"2026-03-10","2":"2026-04-10","3":"2026-05-10"},"PERALES, MARIA CECILIA":{"1":"2026-03-02","2":"2026-04-09","3":""},"PERCINO, NAHIARA":{"1":"2026-03-17","2":"2026-04-16","3":"2026-05-14"},"TOLABA, ESTEFANIA":{"1":"","2":"2026-04-27","3":""},"TOMASINI AGUSTIN":{"1":"2026-03-03","2":"2026-04-07","3":"2026-05-05"},"YURKINA, MISAEL":{"1":"2026-03-09","2":"2026-04-09","3":"2026-05-11"},"VARGAS THIAGO":{"1":"","2":"2026-04-09","3":""},"TAGLIOLI ANA":{"1":"2026-03-30","2":"2026-04-08","3":"2026-05-06"},"VILCA ESPERANZA":{"1":"2026-03-17","2":"2026-04-08","3":"2026-05-06"},"FACCHIN, OLIVIA":{"1":"2026-03-09","2":"2026-04-09","3":"2026-05-11"},"LOPEZ ESTEFANIA":{"1":"2026-04-09","2":"2026-04-09","3":""},"MANSILLA, ABRIL":{"1":"2026-03-10","2":"2026-03-31","3":""},"MONDAQUE SABRINA":{"1":"2026-03-09","2":"2026-04-08","3":"2026-05-06"},"REMENTERIA ISABEL":{"1":"2026-03-31","2":"2026-04-09","3":"2026-05-07"},"MOSA, TADEO":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-05"},"OROZCO, LAUTARO":{"1":"2026-03-06","2":"2026-04-07","3":"2026-05-07"},"ORTEGA MARCOS":{"1":"2026-04-20","2":"","3":""},"VILLANUEVA CARLOS":{"1":"2026-03-04","2":"2026-04-07","3":"2026-05-05"},"GUAYMAS ZERPA, CIRO":{"1":"2026-03-06","2":"2026-04-09","3":"2026-05-11"},"CABELLO ALMA":{"1":"","2":"2026-04-09","3":"2026-05-09"},"FIRME TIZIANO":{"1":"2026-03-30","2":"2026-04-09","3":"2026-05-04"},"CHAVEZ DI PAULI CATALINA":{"1":"2026-03-03","2":"2026-04-06","3":"2026-05-08"},"MAMANI, FELICITAS":{"1":"2026-03-19","2":"2026-04-20","3":""},"ALANCAY DEMIR":{"1":"","2":"2026-04-09","3":""},"RAMPULLA, GINO":{"1":"2026-03-09","2":"2026-04-06","3":"2026-05-08"},"ZERPA, MATHEO":{"1":"2026-03-10","2":"2026-04-07","3":"2026-05-07"},"APARICIO ROYANO NAHYARA":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-11"},"VILTE PAZ LORENA SOL":{"1":"2026-03-10","2":"2026-04-09","3":"2026-05-05"},"CORONEL LAUTARO":{"1":"2026-03-26","2":"2026-04-09","3":"2026-05-06"},"VILLANUEVA FRANCISCO":{"1":"2026-04-13","2":"2026-04-09","3":"2026-05-11"}};
  const MONTOS={"CARABAJAL ANA PAULA":{"1":73000,"2":0,"3":0},"MAURIN GIANA":{"1":73000,"2":73000,"3":0},"MARTINEZ CARBAJO IVAN":{"1":73000,"2":73000,"3":0},"NIEVA GUEMES MIA ISABELLA":{"1":73000,"2":0,"3":0},"BENICIO BELEN":{"1":73000,"2":73000,"3":73000},"CARI, NIRVANA":{"1":0,"2":0,"3":52500},"DIAZ LOLA":{"1":52500,"2":52500,"3":52500},"NUGHES, LEON":{"1":52500,"2":52500,"3":52500},"TRONCOSO ALMA":{"1":52500,"2":55000,"3":0},"ALCALA, MATEO":{"1":0,"2":0,"3":0},"APAZA BORELLI, VERONICA":{"1":81500,"2":81500,"3":81500},"GARCIA, NICOLE":{"1":81500,"2":81500,"3":81500},"GUZMAN, INAKI":{"1":0,"2":81500,"3":81500},"LARA LUCIO":{"1":85500,"2":81500,"3":0},"LOPEZ BERRUEZO, PILAR":{"1":81500,"2":81500,"3":81500},"RUSSO RADA, FRANCESCA":{"1":81500,"2":81500,"3":81500},"MORALES BELLIDO ALVARO":{"1":81500,"2":81500,"3":4000},"MARTINEZ RUIZ BAUTISTA":{"1":81500,"2":81500,"3":81500},"ALTOBELLI, ANA":{"1":81500,"2":81500,"3":81500},"MARTINEZ ARGANARAZ ARIEL":{"1":0,"2":171000,"3":0},"LOPEZ GARCIA VALENTINA":{"1":0,"2":0,"3":0},"CARDENAS, ARACELI":{"1":81500,"2":81500,"3":81500},"MORALES, JUANA":{"1":85500,"2":81500,"3":81500},"MORALES, LAUTARO":{"1":73000,"2":73000,"3":0},"VILLARREAL, MELANIE":{"1":81500,"2":81500,"3":81500},"VERCELLINO IGNACIO":{"1":85500,"2":0,"3":0},"PALACIOS ERNESTINA":{"1":81500,"2":81500,"3":81500},"CASAS, GUILLERMINA":{"1":82500,"2":82500,"3":82500},"DIAZ TORRES, JOSEFINA":{"1":82500,"2":82500,"3":0},"LOPEZ, AGNES":{"1":82500,"2":82500,"3":0},"MICOL, FRANCISCO":{"1":0,"2":0,"3":0},"VITALE GUADALUPE":{"1":133000,"2":82500,"3":82500},"CAMACHO AMPARO":{"1":40500,"2":40500,"3":0},"CANABIDES, ALLEGRA":{"1":40500,"2":40500,"3":40500},"FERNANDEZ AMARELIS":{"1":0,"2":42500,"3":42500},"LUNA, SANTINO":{"1":40500,"2":40500,"3":0},"NUNEZ, ALEXANDER":{"1":40500,"2":40500,"3":40500},"QUIROGA AMPARO":{"1":40500,"2":40500,"3":40500},"SOSA, SANTIAGO":{"1":40500,"2":40500,"3":40500},"TOLABA CARABAJAL KARLA ARIANA":{"1":40500,"2":40500,"3":40500},"ZARATE LUCIA":{"1":40500,"2":40500,"3":40000},"ALVAREZ LOURDES":{"1":40500,"2":40500,"3":40500},"CABRERA AMADEO BENICIO":{"1":42500,"2":42500,"3":0},"GUANCA PATRICIO MATIAS FEDERICO":{"1":40500,"2":40500,"3":0},"CARRASCO, GAEL TIZIANO":{"1":40500,"2":42500,"3":0},"FLIA AMADO RUSSO":{"1":155500,"2":155500,"3":0},"FLIA BRITO":{"1":132500,"2":144500,"3":132500},"FLIA COTINI":{"1":100000,"2":100000,"3":0},"FLIA CAYO E Y RAFAELA":{"1":101500,"2":101500,"3":101500},"FLIA CAYO A Y TAIEL":{"1":133000,"2":267000,"3":0},"FLIA DIAZ MORALES":{"1":95000,"2":95000,"3":0},"FLIA LACURI":{"1":87000,"2":87000,"3":0},"FLIA MAMANI RUIZ":{"1":156500,"2":156500,"3":0},"FLIA MARTINEZ":{"1":82000,"2":75500,"3":0},"FLIA MOYA":{"1":0,"2":144500,"3":0},"FLIA ORTEGA":{"1":0,"2":0,"3":0},"FLIA RAMIREZ ORTUNO":{"1":92500,"2":92500,"3":92500},"FLIA RIVERO":{"1":132500,"2":132500,"3":0},"FLIA ROSAS":{"1":170500,"2":170500,"3":170500},"FLIA RUANO":{"1":89000,"2":89000,"3":89000},"FLIA OLIVEIRA BEJARANO":{"1":0,"2":118500,"3":119000},"FLIA SANTAFE":{"1":101500,"2":101500,"3":101500},"FLIA GITIAN":{"1":87000,"2":261000,"3":128000},"FLIA SARAVIA":{"1":127000,"2":127000,"3":127000},"FLIA SUAREZ":{"1":87000,"2":87000,"3":87000},"FLIA TACTAGI":{"1":132500,"2":132500,"3":132500},"FLIA TEJERINA":{"1":133000,"2":133000,"3":133000},"FLIA TOLABA":{"1":0,"2":202000,"3":106000},"FLIA VACA MONASTEROLO":{"1":156000,"2":156000,"3":156000},"FLIA VERCELLINO R":{"1":87000,"2":87000,"3":89000},"FLIA VILLAFANE GUITIAN":{"1":101500,"2":101500,"3":101500},"FLIA LIENDRO":{"1":167500,"2":167500,"3":167500},"FLIA CARI":{"1":101200,"2":97000,"3":0},"FLIA RIOS":{"1":132500,"2":132500,"3":0},"FLIA MARTINEZ ISAIAS TOBIAS":{"1":52500,"2":52500,"3":52500},"FLIA GASPAR GUITIAN":{"1":0,"2":0,"3":0},"FLIA FECCIA":{"1":91500,"2":91500,"3":91500},"FLIA RIOS THIAGO RUTH":{"1":154000,"2":138500,"3":0},"FLIA CASIMIRO":{"1":118000,"2":129000,"3":0},"ANTUNA MAITENA":{"1":56000,"2":50000,"3":50000},"CABRAL SIMON":{"1":56000,"2":56000,"3":56000},"CARDENAS, MAILEN":{"1":0,"2":0,"3":0},"CRUZ, LUDMILA":{"1":0,"2":0,"3":0},"GUANCA, YAHIR":{"1":56000,"2":56000,"3":0},"SORIA LIENDRO, LIA":{"1":56000,"2":56000,"3":56000},"CRUZ, EMA ISABELLA":{"1":56000,"2":5950,"3":0},"ROJAS, JAZMIN":{"1":0,"2":56000,"3":56000},"REALES, LAUTARO":{"1":59000,"2":59000,"3":0},"SEGURA, VICTORIA":{"1":56000,"2":56000,"3":0},"SOTILLO CATALINA":{"1":59000,"2":56000,"3":0},"YAPURA, BAUTISTA":{"1":56000,"2":50000,"3":50000},"ROBLEDO MAXIMO":{"1":56000,"2":56000,"3":56000},"LAIME, DAIANA":{"1":56000,"2":56000,"3":112000},"ORELLANA, ORIANA":{"1":56000,"2":56000,"3":56000},"RICCO, TIZIANO":{"1":56000,"2":56000,"3":112000},"RODRIGUEZ, GENESIS":{"1":56000,"2":56000,"3":56000},"TOLABA, JEREMIAS":{"1":56000,"2":56000,"3":56000},"ALCALA BAUTISTA":{"1":56000,"2":56000,"3":56000},"MOLINA GUADALUPE":{"1":0,"2":0,"3":0},"CARRASCO, MATEO":{"1":45500,"2":45500,"3":45500},"CESPEDES PUPPI, JUAN EMILIO":{"1":45500,"2":45500,"3":45500},"CHOQUE JESUS GABRIEL":{"1":45500,"2":48000,"3":0},"GARCIA CARBAJAL, VALENTINO GABRIEL":{"1":45500,"2":0,"3":0},"FLORES LUCAS":{"1":45500,"2":48000,"3":45500},"GERON CARMEN":{"1":0,"2":96000,"3":0},"GUTIERREZ, EMMA":{"1":45500,"2":45500,"3":45500},"MONTES, LOLA":{"1":45500,"2":45500,"3":45000},"PARRILLA, VALENTINA":{"1":45500,"2":45500,"3":45500},"POSADAS, JEREMIAS":{"1":45500,"2":45500,"3":45500},"RIVERO, AGUSTIN":{"1":45500,"2":45500,"3":0},"SANGUEZO MIRANDA, LUZ":{"1":45500,"2":91000,"3":45500},"TERCERO, MATEO":{"1":48000,"2":0,"3":0},"VEDIA, FELIPE":{"1":45500,"2":45500,"3":45500},"VELA, NAHIARA":{"1":45500,"2":45500,"3":0},"ZARATE FRANCESCA":{"1":45500,"2":45500,"3":0},"NERI SALVADOR":{"1":45500,"2":45500,"3":0},"CARMEN GUILLERMINA":{"1":48000,"2":45500,"3":0},"ABALOS, AYLEN":{"1":50500,"2":0,"3":50500},"ACOSTA MIA":{"1":50500,"2":50500,"3":50500},"AGUILERA, MIA":{"1":50500,"2":50500,"3":0},"ANTONELLI, DONATO":{"1":50500,"2":50500,"3":0},"CAMPOS GIOVANI":{"1":0,"2":0,"3":0},"CASTRO, AGUSTIN":{"1":50500,"2":50500,"3":0},"GOMEZ, NAZARENO":{"1":50500,"2":50500,"3":50500},"GUTIERREZ, ZOEMI":{"1":45500,"2":45000,"3":45000},"PERALES, MARIA CECILIA":{"1":50500,"2":50500,"3":0},"PERCINO, NAHIARA":{"1":50500,"2":53000,"3":50500},"TOLABA, ESTEFANIA":{"1":0,"2":53000,"3":0},"TOMASINI AGUSTIN":{"1":50500,"2":50500,"3":50500},"YURKINA, MISAEL":{"1":45000,"2":45500,"3":45500},"VARGAS THIAGO":{"1":0,"2":50500,"3":0},"TAGLIOLI ANA":{"1":53000,"2":50500,"3":50500},"VILCA ESPERANZA":{"1":50500,"2":50500,"3":50500},"FACCHIN, OLIVIA":{"1":50500,"2":50500,"3":50500},"LOPEZ ESTEFANIA":{"1":111000,"2":90000,"3":0},"MANSILLA, ABRIL":{"1":50500,"2":50500,"3":0},"MONDAQUE SABRINA":{"1":50500,"2":50500,"3":50500},"REMENTERIA ISABEL":{"1":93000,"2":50500,"3":50500},"MOSA, TADEO":{"1":50500,"2":50500,"3":50500},"OROZCO, LAUTARO":{"1":50500,"2":50500,"3":50500},"ORTEGA MARCOS":{"1":53000,"2":0,"3":0},"VILLANUEVA CARLOS":{"1":50500,"2":50500,"3":50500},"GUAYMAS ZERPA, CIRO":{"1":45000,"2":45000,"3":45000},"CABELLO ALMA":{"1":0,"2":50500,"3":53000},"FIRME TIZIANO":{"1":53000,"2":50500,"3":50500},"CHAVEZ DI PAULI CATALINA":{"1":29000,"2":27500,"3":27500},"MAMANI, FELICITAS":{"1":27500,"2":29000,"3":0},"ALANCAY DEMIR":{"1":0,"2":27500,"3":0},"RAMPULLA, GINO":{"1":27500,"2":27500,"3":27500},"ZERPA, MATHEO":{"1":24700,"2":24700,"3":24700},"APARICIO ROYANO NAHYARA":{"1":27500,"2":27500,"3":27500},"VILTE PAZ LORENA SOL":{"1":27500,"2":27500,"3":27500},"CORONEL LAUTARO":{"1":29000,"2":27500,"3":27500},"VILLANUEVA FRANCISCO":{"1":29000,"2":25000,"3":27500}};

  const alumnos = await q('SELECT id,nombre FROM alumnos ORDER BY id');
  let restaurados = 0;
  for (let i = 0; i < pagosHist.length; i++) {
    const p = pagosHist[i];
    const alumno = alumnos[i];
    if (!alumno) continue;
    const nombre = alumno.nombre;
    const fa = FECHAS[nombre]||{};
    const ma = MONTOS[nombre]||{};
    for (let n = 1; n <= 3; n++) {
      const pagado = p.c[n-1];
      const fp = fa[String(n)]||'';
      const mp = ma[String(n)]||0;
      const estado = pagado ? 'pagada' : 'pendiente';
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',
        [estado, pagado ? fp : '', pagado ? mp : 0, alumno.id, n]);
    }
    restaurados++;
  }
  res.json({ ok: true, restaurados, mensaje: `${restaurados} alumnos restaurados al estado original del Excel` });
});

// Eliminar pagos duplicados (mismo alumno_id + monto + fecha + origen)
app.get('/api/limpiar-duplicados', async (req,res) => {
  // Encontrar duplicados
  const duplicados = await q(`
    SELECT MIN(id) as id_keep, alumno_id, monto, fecha, origen, COUNT(*) as cnt
    FROM pagos
    GROUP BY alumno_id, monto, fecha, origen
    HAVING COUNT(*) > 1
  `);

  let eliminados = 0;
  for (const d of duplicados) {
    // Eliminar todos menos el primero
    const resultado = await q(
      'DELETE FROM pagos WHERE alumno_id=$1 AND monto=$2 AND fecha=$3 AND origen=$4 AND id != $5',
      [d.alumno_id, d.monto, d.fecha, d.origen, d.id_keep]
    );
    eliminados += (parseInt(d.cnt) - 1);
  }

  res.json({ ok: true, duplicadosEncontrados: duplicados.length, eliminados });
});

// Ver pagos por fecha para diagnóstico
app.get('/api/diagnostico/pagos-fecha/:fecha', async (req,res) => {
  const pagos = await q(
    'SELECT p.*,a.nombre FROM pagos p JOIN alumnos a ON p.alumno_id=a.id WHERE p.fecha LIKE $1 ORDER BY a.nombre',
    [`%${req.params.fecha}%`]
  );
  res.json({ total: pagos.length, pagos });
});

// Ver todos los pagos bancarios recientes
app.get('/api/diagnostico/pagos-banco-recientes', async (req,res) => {
  const pagos = await q(`
    SELECT p.id, p.fecha, p.monto, p.concepto, p.origen, a.nombre, a.curso
    FROM pagos p JOIN alumnos a ON p.alumno_id = a.id
    WHERE p.origen LIKE '%Banco%'
    ORDER BY p.fecha DESC, p.id DESC
    LIMIT 100
  `);
  res.json({ total: pagos.length, pagos });
});

// Eliminar TODOS los pagos bancarios de una fecha específica
app.delete('/api/pagos-banco-fecha/:fecha', async (req,res) => {
  const fecha = decodeURIComponent(req.params.fecha);
  // Primero revertir cuotas asociadas
  const pagos = await q("SELECT * FROM pagos WHERE origen LIKE '%Banco%' AND fecha=$1", [fecha]);
  for (const pago of pagos) {
    const matches = (pago.concepto||'').match(/Cuota (\d+)/g)||[];
    for (const m of matches) {
      const n = parseInt(m.replace('Cuota ',''));
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5 AND fecha_pago=$6',
        ['pendiente','',0,pago.alumno_id,n,fecha]);
    }
  }
  const r = await q("DELETE FROM pagos WHERE origen LIKE '%Banco%' AND fecha=$1", [fecha]);
  res.json({ ok: true, eliminados: pagos.length, fecha });
});

// Eliminar pagos bancarios del 20/5/2026 (duplicados) y revertir cuotas
app.get('/api/limpiar-banco-20mayo', async (req,res) => {
  const fecha = '20/5/2026';
  const pagos = await q("SELECT * FROM pagos WHERE origen LIKE '%Banco%' AND fecha=$1", [fecha]);

  let cuotasRevertidas = 0;
  for (const pago of pagos) {
    // Revertir cuotas que fueron marcadas por este pago específico
    // Solo revertir si la fecha_pago coincide con 20/5/2026
    const matches = (pago.concepto||'').match(/Cuota (\d+)/g)||[];
    for (const m of matches) {
      const n = parseInt(m.replace('Cuota ',''));
      const cuota = await q1('SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2', [pago.alumno_id, n]);
      if (cuota && cuota.fecha_pago === fecha) {
        await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',
          ['pendiente','',0,pago.alumno_id,n]);
        cuotasRevertidas++;
      }
    }
  }

  await q("DELETE FROM pagos WHERE origen LIKE '%Banco%' AND fecha=$1", [fecha]);

  res.json({ ok: true, pagosEliminados: pagos.length, cuotasRevertidas });
});

// Limpiar pagos bancarios que duplican pagos ya existentes (del Excel u otro origen)
app.get('/api/limpiar-duplicados-banco', async (req,res) => {
  // Buscar pagos bancarios que tengan el mismo alumno_id y monto que otro pago previo
  const bancarios = await q(
    "SELECT * FROM pagos WHERE origen LIKE '%Banco%' ORDER BY id ASC"
  );

  let eliminados = 0;
  let cuotasRevertidas = 0;

  for (const pago of bancarios) {
    // Buscar si existe otro pago del mismo alumno con el mismo monto pero diferente id
    const previo = await q1(
      "SELECT id FROM pagos WHERE alumno_id=$1 AND monto=$2 AND id != $3",
      [pago.alumno_id, pago.monto, pago.id]
    );

    if (previo) {
      // Es un duplicado — revertir cuotas si las marcó
      const matches = (pago.concepto||'').match(/Cuota (\d+)/g)||[];
      for (const m of matches) {
        const n = parseInt(m.replace('Cuota ',''));
        const cuota = await q1(
          'SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2',
          [pago.alumno_id, n]
        );
        // Solo revertir si la fecha_pago de la cuota coincide con la fecha del pago bancario duplicado
        if (cuota && cuota.fecha_pago === pago.fecha) {
          // Restaurar con datos del pago previo si corresponde
          await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',
            ['pendiente','',0,pago.alumno_id,n]);
          cuotasRevertidas++;
        }
      }
      await q('DELETE FROM pagos WHERE id=$1', [pago.id]);
      eliminados++;
    }
  }

  res.json({ ok: true, bancariosProcesados: bancarios.length, eliminados, cuotasRevertidas });
});

// Corregir cuotas marcadas como pagadas con monto 0 → pendiente
app.get('/api/corregir-cuotas-cero', async (req,res) => {
  const cuotasCero = await q(
    "SELECT c.*, a.nombre FROM cuotas c JOIN alumnos a ON c.alumno_id=a.id WHERE c.estado='pagada' AND (c.monto_pagado=0 OR c.monto_pagado IS NULL)"
  );

  let corregidas = 0;
  for (const c of cuotasCero) {
    // Marcar como pendiente
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4',
      ['pendiente','',0,c.id]);
    // Eliminar el pago asociado si existe con monto 0
    await q("DELETE FROM pagos WHERE alumno_id=$1 AND monto=0 AND concepto LIKE $2",
      [c.alumno_id, `%Cuota ${c.numero_cuota}%`]);
    corregidas++;
  }

  res.json({ ok: true, corregidas, detalle: cuotasCero.map(c=>({nombre:c.nombre, cuota:c.numero_cuota})) });
});

// Restaurar estado correcto de cuotas 1-3 según el Excel original
// Solo pone como pendiente las que tienen monto=0, sin tocar las que están bien
app.get('/api/corregir-estados-excel', async (req,res) => {
  const ESTADOS_EXCEL = [{"nombre":"CARABAJAL ANA PAULA","cuota":1,"estado_correcto":"pagada","monto":73000.0},{"nombre":"CARABAJAL ANA PAULA","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARABAJAL ANA PAULA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MAURIN GIANA","cuota":1,"estado_correcto":"pagada","monto":73000.0},{"nombre":"MAURIN GIANA","cuota":2,"estado_correcto":"pagada","monto":73000.0},{"nombre":"MAURIN GIANA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MARTINEZ CARBAJO IVAN","cuota":1,"estado_correcto":"pagada","monto":73000.0},{"nombre":"MARTINEZ CARBAJO IVAN","cuota":2,"estado_correcto":"pagada","monto":73000.0},{"nombre":"MARTINEZ CARBAJO IVAN","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"NIEVA GUEMES MIA ISABELLA","cuota":1,"estado_correcto":"pagada","monto":73000.0},{"nombre":"NIEVA GUEMES MIA ISABELLA","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"NIEVA GUEMES MIA ISABELLA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"BENICIO BELEN","cuota":1,"estado_correcto":"pagada","monto":73000.0},{"nombre":"BENICIO BELEN","cuota":2,"estado_correcto":"pagada","monto":73000.0},{"nombre":"BENICIO BELEN","cuota":3,"estado_correcto":"pagada","monto":73000.0},{"nombre":"CARI, NIRVANA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARI, NIRVANA","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARI, NIRVANA","cuota":3,"estado_correcto":"pagada","monto":52500.0},{"nombre":"DIAZ LOLA","cuota":1,"estado_correcto":"pagada","monto":52500.0},{"nombre":"DIAZ LOLA","cuota":2,"estado_correcto":"pagada","monto":52500.0},{"nombre":"DIAZ LOLA","cuota":3,"estado_correcto":"pagada","monto":52500.0},{"nombre":"NUGHES, LEON","cuota":1,"estado_correcto":"pagada","monto":52500.0},{"nombre":"NUGHES, LEON","cuota":2,"estado_correcto":"pagada","monto":52500.0},{"nombre":"NUGHES, LEON","cuota":3,"estado_correcto":"pagada","monto":52500.0},{"nombre":"TRONCOSO ALMA","cuota":1,"estado_correcto":"pagada","monto":52500.0},{"nombre":"TRONCOSO ALMA","cuota":2,"estado_correcto":"pagada","monto":55000.0},{"nombre":"TRONCOSO ALMA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ALCALA, MATEO","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ALCALA, MATEO","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ALCALA, MATEO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"APAZA BORELLI, VERONICA","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"APAZA BORELLI, VERONICA","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"APAZA BORELLI, VERONICA","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"GARCIA, NICOLE","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"GARCIA, NICOLE","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"GARCIA, NICOLE","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"GUZMAN, INAKI","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GUZMAN, INAKI","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"GUZMAN, INAKI","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"LARA LUCIO","cuota":1,"estado_correcto":"pagada","monto":85500.0},{"nombre":"LARA LUCIO","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"LARA LUCIO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"LOPEZ BERRUEZO, PILAR","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"LOPEZ BERRUEZO, PILAR","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"LOPEZ BERRUEZO, PILAR","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"RUSSO RADA, FRANCESCA","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"RUSSO RADA, FRANCESCA","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"RUSSO RADA, FRANCESCA","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MORALES BELLIDO ALVARO","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MORALES BELLIDO ALVARO","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MORALES BELLIDO ALVARO","cuota":3,"estado_correcto":"pagada","monto":4000.0},{"nombre":"MARTINEZ RUIZ BAUTISTA","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MARTINEZ RUIZ BAUTISTA","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MARTINEZ RUIZ BAUTISTA","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"ALTOBELLI, ANA","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"ALTOBELLI, ANA","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"ALTOBELLI, ANA","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MARTINEZ ARGANARAZ ARIEL","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MARTINEZ ARGANARAZ ARIEL","cuota":2,"estado_correcto":"pagada","monto":171000.0},{"nombre":"MARTINEZ ARGANARAZ ARIEL","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"LOPEZ GARCIA VALENTINA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"LOPEZ GARCIA VALENTINA","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"LOPEZ GARCIA VALENTINA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARDENAS, ARACELI","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"CARDENAS, ARACELI","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"CARDENAS, ARACELI","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MORALES, JUANA","cuota":1,"estado_correcto":"pagada","monto":85500.0},{"nombre":"MORALES, JUANA","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MORALES, JUANA","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"MORALES, LAUTARO","cuota":1,"estado_correcto":"pagada","monto":73000.0},{"nombre":"MORALES, LAUTARO","cuota":2,"estado_correcto":"pagada","monto":73000.0},{"nombre":"MORALES, LAUTARO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"VILLARREAL, MELANIE","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"VILLARREAL, MELANIE","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"VILLARREAL, MELANIE","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"VERCELLINO IGNACIO","cuota":1,"estado_correcto":"pagada","monto":85500.0},{"nombre":"VERCELLINO IGNACIO","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"VERCELLINO IGNACIO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"PALACIOS ERNESTINA","cuota":1,"estado_correcto":"pagada","monto":81500.0},{"nombre":"PALACIOS ERNESTINA","cuota":2,"estado_correcto":"pagada","monto":81500.0},{"nombre":"PALACIOS ERNESTINA","cuota":3,"estado_correcto":"pagada","monto":81500.0},{"nombre":"CASAS, GUILLERMINA","cuota":1,"estado_correcto":"pagada","monto":82500.0},{"nombre":"CASAS, GUILLERMINA","cuota":2,"estado_correcto":"pagada","monto":82500.0},{"nombre":"CASAS, GUILLERMINA","cuota":3,"estado_correcto":"pagada","monto":82500.0},{"nombre":"DIAZ TORRES, JOSEFINA","cuota":1,"estado_correcto":"pagada","monto":82500.0},{"nombre":"DIAZ TORRES, JOSEFINA","cuota":2,"estado_correcto":"pagada","monto":82500.0},{"nombre":"DIAZ TORRES, JOSEFINA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"LOPEZ, AGNES","cuota":1,"estado_correcto":"pagada","monto":82500.0},{"nombre":"LOPEZ, AGNES","cuota":2,"estado_correcto":"pagada","monto":82500.0},{"nombre":"LOPEZ, AGNES","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MICOL, FRANCISCO","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MICOL, FRANCISCO","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MICOL, FRANCISCO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"VITALE GUADALUPE","cuota":1,"estado_correcto":"pagada","monto":133000.0},{"nombre":"VITALE GUADALUPE","cuota":2,"estado_correcto":"pagada","monto":82500.0},{"nombre":"VITALE GUADALUPE","cuota":3,"estado_correcto":"pagada","monto":82500.0},{"nombre":"CAMACHO AMPARO","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"CAMACHO AMPARO","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"CAMACHO AMPARO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CANABIDES, ALLEGRA","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"CANABIDES, ALLEGRA","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"CANABIDES, ALLEGRA","cuota":3,"estado_correcto":"pagada","monto":40500.0},{"nombre":"FERNANDEZ AMARELIS","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FERNANDEZ AMARELIS","cuota":2,"estado_correcto":"pagada","monto":42500.0},{"nombre":"FERNANDEZ AMARELIS","cuota":3,"estado_correcto":"pagada","monto":42500.0},{"nombre":"LUNA, SANTINO","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"LUNA, SANTINO","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"LUNA, SANTINO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"NUNEZ, ALEXANDER","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"NUNEZ, ALEXANDER","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"NUNEZ, ALEXANDER","cuota":3,"estado_correcto":"pagada","monto":40500.0},{"nombre":"QUIROGA AMPARO","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"QUIROGA AMPARO","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"QUIROGA AMPARO","cuota":3,"estado_correcto":"pagada","monto":40500.0},{"nombre":"SOSA, SANTIAGO","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"SOSA, SANTIAGO","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"SOSA, SANTIAGO","cuota":3,"estado_correcto":"pagada","monto":40500.0},{"nombre":"TOLABA CARABAJAL KARLA ARIANA","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"TOLABA CARABAJAL KARLA ARIANA","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"TOLABA CARABAJAL KARLA ARIANA","cuota":3,"estado_correcto":"pagada","monto":40500.0},{"nombre":"ZARATE LUCIA","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"ZARATE LUCIA","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"ZARATE LUCIA","cuota":3,"estado_correcto":"pagada","monto":40000.0},{"nombre":"ALVAREZ LOURDES","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"ALVAREZ LOURDES","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"ALVAREZ LOURDES","cuota":3,"estado_correcto":"pagada","monto":40500.0},{"nombre":"CABRERA AMADEO BENICIO","cuota":1,"estado_correcto":"pagada","monto":42500.0},{"nombre":"CABRERA AMADEO BENICIO","cuota":2,"estado_correcto":"pagada","monto":42500.0},{"nombre":"CABRERA AMADEO BENICIO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GUANCA PATRICIO MATIAS FEDERICO","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"GUANCA PATRICIO MATIAS FEDERICO","cuota":2,"estado_correcto":"pagada","monto":40500.0},{"nombre":"GUANCA PATRICIO MATIAS FEDERICO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARRASCO, GAEL TIZIANO","cuota":1,"estado_correcto":"pagada","monto":40500.0},{"nombre":"CARRASCO, GAEL TIZIANO","cuota":2,"estado_correcto":"pagada","monto":42500.0},{"nombre":"CARRASCO, GAEL TIZIANO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA AMADO RUSSO","cuota":1,"estado_correcto":"pagada","monto":155500.0},{"nombre":"FLIA AMADO RUSSO","cuota":2,"estado_correcto":"pagada","monto":155500.0},{"nombre":"FLIA AMADO RUSSO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA BRITO","cuota":1,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA BRITO","cuota":2,"estado_correcto":"pagada","monto":144500.0},{"nombre":"FLIA BRITO","cuota":3,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA COTINI","cuota":1,"estado_correcto":"pagada","monto":100000.0},{"nombre":"FLIA COTINI","cuota":2,"estado_correcto":"pagada","monto":100000.0},{"nombre":"FLIA COTINI","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA CAYO E Y RAFAELA","cuota":1,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA CAYO E Y RAFAELA","cuota":2,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA CAYO E Y RAFAELA","cuota":3,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA CAYO A Y TAIEL","cuota":1,"estado_correcto":"pagada","monto":133000.0},{"nombre":"FLIA CAYO A Y TAIEL","cuota":2,"estado_correcto":"pagada","monto":267000.0},{"nombre":"FLIA CAYO A Y TAIEL","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA DIAZ MORALES","cuota":1,"estado_correcto":"pagada","monto":95000.0},{"nombre":"FLIA DIAZ MORALES","cuota":2,"estado_correcto":"pagada","monto":95000.0},{"nombre":"FLIA DIAZ MORALES","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA LACURI","cuota":1,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA LACURI","cuota":2,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA LACURI","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA MAMANI RUIZ","cuota":1,"estado_correcto":"pagada","monto":156500.0},{"nombre":"FLIA MAMANI RUIZ","cuota":2,"estado_correcto":"pagada","monto":156500.0},{"nombre":"FLIA MAMANI RUIZ","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA MARTINEZ","cuota":1,"estado_correcto":"pagada","monto":82000.0},{"nombre":"FLIA MARTINEZ","cuota":2,"estado_correcto":"pagada","monto":75500.0},{"nombre":"FLIA MARTINEZ","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA MOYA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA MOYA","cuota":2,"estado_correcto":"pagada","monto":144500.0},{"nombre":"FLIA MOYA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA ORTEGA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA ORTEGA","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA ORTEGA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA RAMIREZ ORTUNO","cuota":1,"estado_correcto":"pagada","monto":92500.0},{"nombre":"FLIA RAMIREZ ORTUNO","cuota":2,"estado_correcto":"pagada","monto":92500.0},{"nombre":"FLIA RAMIREZ ORTUNO","cuota":3,"estado_correcto":"pagada","monto":92500.0},{"nombre":"FLIA RIVERO","cuota":1,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA RIVERO","cuota":2,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA RIVERO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA ROSAS","cuota":1,"estado_correcto":"pagada","monto":170500.0},{"nombre":"FLIA ROSAS","cuota":2,"estado_correcto":"pagada","monto":170500.0},{"nombre":"FLIA ROSAS","cuota":3,"estado_correcto":"pagada","monto":170500.0},{"nombre":"FLIA RUANO","cuota":1,"estado_correcto":"pagada","monto":89000.0},{"nombre":"FLIA RUANO","cuota":2,"estado_correcto":"pagada","monto":89000.0},{"nombre":"FLIA RUANO","cuota":3,"estado_correcto":"pagada","monto":89000.0},{"nombre":"FLIA OLIVEIRA BEJARANO","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA OLIVEIRA BEJARANO","cuota":2,"estado_correcto":"pagada","monto":118500.0},{"nombre":"FLIA OLIVEIRA BEJARANO","cuota":3,"estado_correcto":"pagada","monto":119000.0},{"nombre":"FLIA SANTAFE","cuota":1,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA SANTAFE","cuota":2,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA SANTAFE","cuota":3,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA GITIAN","cuota":1,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA GITIAN","cuota":2,"estado_correcto":"pagada","monto":261000.0},{"nombre":"FLIA GITIAN","cuota":3,"estado_correcto":"pagada","monto":128000.0},{"nombre":"FLIA SARAVIA","cuota":1,"estado_correcto":"pagada","monto":127000.0},{"nombre":"FLIA SARAVIA","cuota":2,"estado_correcto":"pagada","monto":127000.0},{"nombre":"FLIA SARAVIA","cuota":3,"estado_correcto":"pagada","monto":127000.0},{"nombre":"FLIA SUAREZ","cuota":1,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA SUAREZ","cuota":2,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA SUAREZ","cuota":3,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA TACTAGI","cuota":1,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA TACTAGI","cuota":2,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA TACTAGI","cuota":3,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA TEJERINA","cuota":1,"estado_correcto":"pagada","monto":133000.0},{"nombre":"FLIA TEJERINA","cuota":2,"estado_correcto":"pagada","monto":133000.0},{"nombre":"FLIA TEJERINA","cuota":3,"estado_correcto":"pagada","monto":133000.0},{"nombre":"FLIA TOLABA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA TOLABA","cuota":2,"estado_correcto":"pagada","monto":202000.0},{"nombre":"FLIA TOLABA","cuota":3,"estado_correcto":"pagada","monto":106000.0},{"nombre":"FLIA VACA MONASTEROLO","cuota":1,"estado_correcto":"pagada","monto":156000.0},{"nombre":"FLIA VACA MONASTEROLO","cuota":2,"estado_correcto":"pagada","monto":156000.0},{"nombre":"FLIA VACA MONASTEROLO","cuota":3,"estado_correcto":"pagada","monto":156000.0},{"nombre":"FLIA VERCELLINO R","cuota":1,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA VERCELLINO R","cuota":2,"estado_correcto":"pagada","monto":87000.0},{"nombre":"FLIA VERCELLINO R","cuota":3,"estado_correcto":"pagada","monto":89000.0},{"nombre":"FLIA VILLAFANE GUITIAN","cuota":1,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA VILLAFANE GUITIAN","cuota":2,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA VILLAFANE GUITIAN","cuota":3,"estado_correcto":"pagada","monto":101500.0},{"nombre":"FLIA LIENDRO","cuota":1,"estado_correcto":"pagada","monto":167500.0},{"nombre":"FLIA LIENDRO","cuota":2,"estado_correcto":"pagada","monto":167500.0},{"nombre":"FLIA LIENDRO","cuota":3,"estado_correcto":"pagada","monto":167500.0},{"nombre":"FLIA CARI","cuota":1,"estado_correcto":"pagada","monto":101200.0},{"nombre":"FLIA CARI","cuota":2,"estado_correcto":"pagada","monto":97000.0},{"nombre":"FLIA CARI","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA RIOS","cuota":1,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA RIOS","cuota":2,"estado_correcto":"pagada","monto":132500.0},{"nombre":"FLIA RIOS","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA MARTINEZ ISAIAS TOBIAS","cuota":1,"estado_correcto":"pagada","monto":52500.0},{"nombre":"FLIA MARTINEZ ISAIAS TOBIAS","cuota":2,"estado_correcto":"pagada","monto":52500.0},{"nombre":"FLIA MARTINEZ ISAIAS TOBIAS","cuota":3,"estado_correcto":"pagada","monto":52500.0},{"nombre":"FLIA GASPAR GUITIAN","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA GASPAR GUITIAN","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA GASPAR GUITIAN","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA FECCIA","cuota":1,"estado_correcto":"pagada","monto":91500.0},{"nombre":"FLIA FECCIA","cuota":2,"estado_correcto":"pagada","monto":91500.0},{"nombre":"FLIA FECCIA","cuota":3,"estado_correcto":"pagada","monto":91500.0},{"nombre":"FLIA RIOS THIAGO RUTH","cuota":1,"estado_correcto":"pagada","monto":154000.0},{"nombre":"FLIA RIOS THIAGO RUTH","cuota":2,"estado_correcto":"pagada","monto":138500.0},{"nombre":"FLIA RIOS THIAGO RUTH","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLIA CASIMIRO","cuota":1,"estado_correcto":"pagada","monto":118000.0},{"nombre":"FLIA CASIMIRO","cuota":2,"estado_correcto":"pagada","monto":129000.0},{"nombre":"FLIA CASIMIRO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ANTUNA MAITENA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ANTUNA MAITENA","cuota":2,"estado_correcto":"pagada","monto":50000.0},{"nombre":"ANTUNA MAITENA","cuota":3,"estado_correcto":"pagada","monto":50000.0},{"nombre":"CABRAL SIMON","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"CABRAL SIMON","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"CABRAL SIMON","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"CARDENAS, MAILEN","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARDENAS, MAILEN","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARDENAS, MAILEN","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CRUZ, LUDMILA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CRUZ, LUDMILA","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CRUZ, LUDMILA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GUANCA, YAHIR","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"GUANCA, YAHIR","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"GUANCA, YAHIR","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"SORIA LIENDRO, LIA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"SORIA LIENDRO, LIA","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"SORIA LIENDRO, LIA","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"CRUZ, EMA ISABELLA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"CRUZ, EMA ISABELLA","cuota":2,"estado_correcto":"pagada","monto":5950.0},{"nombre":"CRUZ, EMA ISABELLA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ROJAS, JAZMIN","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ROJAS, JAZMIN","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ROJAS, JAZMIN","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"REALES, LAUTARO","cuota":1,"estado_correcto":"pagada","monto":59000.0},{"nombre":"REALES, LAUTARO","cuota":2,"estado_correcto":"pagada","monto":59000.0},{"nombre":"REALES, LAUTARO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"SEGURA, VICTORIA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"SEGURA, VICTORIA","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"SEGURA, VICTORIA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"SOTILLO CATALINA","cuota":1,"estado_correcto":"pagada","monto":59000.0},{"nombre":"SOTILLO CATALINA","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"SOTILLO CATALINA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"YAPURA, BAUTISTA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"YAPURA, BAUTISTA","cuota":2,"estado_correcto":"pagada","monto":50000.0},{"nombre":"YAPURA, BAUTISTA","cuota":3,"estado_correcto":"pagada","monto":50000.0},{"nombre":"ROBLEDO MAXIMO","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ROBLEDO MAXIMO","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ROBLEDO MAXIMO","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"LAIME, DAIANA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"LAIME, DAIANA","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"LAIME, DAIANA","cuota":3,"estado_correcto":"pagada","monto":112000.0},{"nombre":"ORELLANA, ORIANA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ORELLANA, ORIANA","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ORELLANA, ORIANA","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"RICCO, TIZIANO","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"RICCO, TIZIANO","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"RICCO, TIZIANO","cuota":3,"estado_correcto":"pagada","monto":112000.0},{"nombre":"RODRIGUEZ, GENESIS","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"RODRIGUEZ, GENESIS","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"RODRIGUEZ, GENESIS","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"TOLABA, JEREMIAS","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"TOLABA, JEREMIAS","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"TOLABA, JEREMIAS","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ALCALA BAUTISTA","cuota":1,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ALCALA BAUTISTA","cuota":2,"estado_correcto":"pagada","monto":56000.0},{"nombre":"ALCALA BAUTISTA","cuota":3,"estado_correcto":"pagada","monto":56000.0},{"nombre":"MOLINA GUADALUPE","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MOLINA GUADALUPE","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MOLINA GUADALUPE","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARRASCO, MATEO","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CARRASCO, MATEO","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CARRASCO, MATEO","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CESPEDES PUPPI, JUAN EMILIO","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CESPEDES PUPPI, JUAN EMILIO","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CESPEDES PUPPI, JUAN EMILIO","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CHOQUE JESUS GABRIEL","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CHOQUE JESUS GABRIEL","cuota":2,"estado_correcto":"pagada","monto":48000.0},{"nombre":"CHOQUE JESUS GABRIEL","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GARCIA CARBAJAL, VALENTINO GABRIEL","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"GARCIA CARBAJAL, VALENTINO GABRIEL","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GARCIA CARBAJAL, VALENTINO GABRIEL","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"FLORES LUCAS","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"FLORES LUCAS","cuota":2,"estado_correcto":"pagada","monto":48000.0},{"nombre":"FLORES LUCAS","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"GERON CARMEN","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GERON CARMEN","cuota":2,"estado_correcto":"pagada","monto":96000.0},{"nombre":"GERON CARMEN","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GUTIERREZ, EMMA","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"GUTIERREZ, EMMA","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"GUTIERREZ, EMMA","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"MONTES, LOLA","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"MONTES, LOLA","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"MONTES, LOLA","cuota":3,"estado_correcto":"pagada","monto":45000.0},{"nombre":"PARRILLA, VALENTINA","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"PARRILLA, VALENTINA","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"PARRILLA, VALENTINA","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"POSADAS, JEREMIAS","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"POSADAS, JEREMIAS","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"POSADAS, JEREMIAS","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"RIVERO, AGUSTIN","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"RIVERO, AGUSTIN","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"RIVERO, AGUSTIN","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"SANGUEZO MIRANDA, LUZ","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"SANGUEZO MIRANDA, LUZ","cuota":2,"estado_correcto":"pagada","monto":91000.0},{"nombre":"SANGUEZO MIRANDA, LUZ","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"TERCERO, MATEO","cuota":1,"estado_correcto":"pagada","monto":48000.0},{"nombre":"TERCERO, MATEO","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"TERCERO, MATEO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"VEDIA, FELIPE","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"VEDIA, FELIPE","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"VEDIA, FELIPE","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"VELA, NAHIARA","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"VELA, NAHIARA","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"VELA, NAHIARA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ZARATE FRANCESCA","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"ZARATE FRANCESCA","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"ZARATE FRANCESCA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"NERI SALVADOR","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"NERI SALVADOR","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"NERI SALVADOR","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CARMEN GUILLERMINA","cuota":1,"estado_correcto":"pagada","monto":48000.0},{"nombre":"CARMEN GUILLERMINA","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"CARMEN GUILLERMINA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ABALOS, AYLEN","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ABALOS, AYLEN","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ABALOS, AYLEN","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ACOSTA MIA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ACOSTA MIA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ACOSTA MIA","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"AGUILERA, MIA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"AGUILERA, MIA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"AGUILERA, MIA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ANTONELLI, DONATO","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ANTONELLI, DONATO","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ANTONELLI, DONATO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CAMPOS GIOVANI","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CAMPOS GIOVANI","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CAMPOS GIOVANI","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CASTRO, AGUSTIN","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"CASTRO, AGUSTIN","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"CASTRO, AGUSTIN","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"GOMEZ, NAZARENO","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"GOMEZ, NAZARENO","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"GOMEZ, NAZARENO","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"GUTIERREZ, ZOEMI","cuota":1,"estado_correcto":"pagada","monto":45500.0},{"nombre":"GUTIERREZ, ZOEMI","cuota":2,"estado_correcto":"pagada","monto":45000.0},{"nombre":"GUTIERREZ, ZOEMI","cuota":3,"estado_correcto":"pagada","monto":45000.0},{"nombre":"PERALES, MARIA CECILIA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"PERALES, MARIA CECILIA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"PERALES, MARIA CECILIA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"PERCINO, NAHIARA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"PERCINO, NAHIARA","cuota":2,"estado_correcto":"pagada","monto":53000.0},{"nombre":"PERCINO, NAHIARA","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"TOLABA, ESTEFANIA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"TOLABA, ESTEFANIA","cuota":2,"estado_correcto":"pagada","monto":53000.0},{"nombre":"TOLABA, ESTEFANIA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"TOMASINI AGUSTIN","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"TOMASINI AGUSTIN","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"TOMASINI AGUSTIN","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"YURKINA, MISAEL","cuota":1,"estado_correcto":"pagada","monto":45000.0},{"nombre":"YURKINA, MISAEL","cuota":2,"estado_correcto":"pagada","monto":45500.0},{"nombre":"YURKINA, MISAEL","cuota":3,"estado_correcto":"pagada","monto":45500.0},{"nombre":"VARGAS THIAGO","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"VARGAS THIAGO","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"VARGAS THIAGO","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"TAGLIOLI ANA","cuota":1,"estado_correcto":"pagada","monto":53000.0},{"nombre":"TAGLIOLI ANA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"TAGLIOLI ANA","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"VILCA ESPERANZA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"VILCA ESPERANZA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"VILCA ESPERANZA","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"FACCHIN, OLIVIA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"FACCHIN, OLIVIA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"FACCHIN, OLIVIA","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"LOPEZ ESTEFANIA","cuota":1,"estado_correcto":"pagada","monto":111000.0},{"nombre":"LOPEZ ESTEFANIA","cuota":2,"estado_correcto":"pagada","monto":90000.0},{"nombre":"LOPEZ ESTEFANIA","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MANSILLA, ABRIL","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MANSILLA, ABRIL","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MANSILLA, ABRIL","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"MONDAQUE SABRINA","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MONDAQUE SABRINA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MONDAQUE SABRINA","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"REMENTERIA ISABEL","cuota":1,"estado_correcto":"pagada","monto":93000.0},{"nombre":"REMENTERIA ISABEL","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"REMENTERIA ISABEL","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MOSA, TADEO","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MOSA, TADEO","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"MOSA, TADEO","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"OROZCO, LAUTARO","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"OROZCO, LAUTARO","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"OROZCO, LAUTARO","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"ORTEGA MARCOS","cuota":1,"estado_correcto":"pagada","monto":53000.0},{"nombre":"ORTEGA MARCOS","cuota":2,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ORTEGA MARCOS","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"VILLANUEVA CARLOS","cuota":1,"estado_correcto":"pagada","monto":50500.0},{"nombre":"VILLANUEVA CARLOS","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"VILLANUEVA CARLOS","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"GUAYMAS ZERPA, CIRO","cuota":1,"estado_correcto":"pagada","monto":45000.0},{"nombre":"GUAYMAS ZERPA, CIRO","cuota":2,"estado_correcto":"pagada","monto":45000.0},{"nombre":"GUAYMAS ZERPA, CIRO","cuota":3,"estado_correcto":"pagada","monto":45000.0},{"nombre":"CABELLO ALMA","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"CABELLO ALMA","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"CABELLO ALMA","cuota":3,"estado_correcto":"pagada","monto":53000.0},{"nombre":"FIRME TIZIANO","cuota":1,"estado_correcto":"pagada","monto":53000.0},{"nombre":"FIRME TIZIANO","cuota":2,"estado_correcto":"pagada","monto":50500.0},{"nombre":"FIRME TIZIANO","cuota":3,"estado_correcto":"pagada","monto":50500.0},{"nombre":"CHAVEZ DI PAULI CATALINA","cuota":1,"estado_correcto":"pagada","monto":29000.0},{"nombre":"CHAVEZ DI PAULI CATALINA","cuota":2,"estado_correcto":"pagada","monto":27500.0},{"nombre":"CHAVEZ DI PAULI CATALINA","cuota":3,"estado_correcto":"pagada","monto":27500.0},{"nombre":"MAMANI, FELICITAS","cuota":1,"estado_correcto":"pagada","monto":27500.0},{"nombre":"MAMANI, FELICITAS","cuota":2,"estado_correcto":"pagada","monto":29000.0},{"nombre":"MAMANI, FELICITAS","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ALANCAY DEMIR","cuota":1,"estado_correcto":"pendiente","monto":0.0},{"nombre":"ALANCAY DEMIR","cuota":2,"estado_correcto":"pagada","monto":27500.0},{"nombre":"ALANCAY DEMIR","cuota":3,"estado_correcto":"pendiente","monto":0.0},{"nombre":"RAMPULLA, GINO","cuota":1,"estado_correcto":"pagada","monto":27500.0},{"nombre":"RAMPULLA, GINO","cuota":2,"estado_correcto":"pagada","monto":27500.0},{"nombre":"RAMPULLA, GINO","cuota":3,"estado_correcto":"pagada","monto":27500.0},{"nombre":"ZERPA, MATHEO","cuota":1,"estado_correcto":"pagada","monto":24700.0},{"nombre":"ZERPA, MATHEO","cuota":2,"estado_correcto":"pagada","monto":24700.0},{"nombre":"ZERPA, MATHEO","cuota":3,"estado_correcto":"pagada","monto":24700.0},{"nombre":"APARICIO ROYANO NAHYARA","cuota":1,"estado_correcto":"pagada","monto":27500.0},{"nombre":"APARICIO ROYANO NAHYARA","cuota":2,"estado_correcto":"pagada","monto":27500.0},{"nombre":"APARICIO ROYANO NAHYARA","cuota":3,"estado_correcto":"pagada","monto":27500.0},{"nombre":"VILTE PAZ LORENA SOL","cuota":1,"estado_correcto":"pagada","monto":27500.0},{"nombre":"VILTE PAZ LORENA SOL","cuota":2,"estado_correcto":"pagada","monto":27500.0},{"nombre":"VILTE PAZ LORENA SOL","cuota":3,"estado_correcto":"pagada","monto":27500.0},{"nombre":"CORONEL LAUTARO","cuota":1,"estado_correcto":"pagada","monto":29000.0},{"nombre":"CORONEL LAUTARO","cuota":2,"estado_correcto":"pagada","monto":27500.0},{"nombre":"CORONEL LAUTARO","cuota":3,"estado_correcto":"pagada","monto":27500.0},{"nombre":"VILLANUEVA FRANCISCO","cuota":1,"estado_correcto":"pagada","monto":29000.0},{"nombre":"VILLANUEVA FRANCISCO","cuota":2,"estado_correcto":"pagada","monto":25000.0},{"nombre":"VILLANUEVA FRANCISCO","cuota":3,"estado_correcto":"pagada","monto":27500.0}];

  let corregidas = 0;
  const errores = [];

  for (const item of ESTADOS_EXCEL) {
    if (item.estado_correcto !== 'pendiente') continue;

    // Buscar el alumno
    const alumno = await q1('SELECT id FROM alumnos WHERE nombre = $1', [item.nombre]);
    if (!alumno) { errores.push('No encontrado: ' + item.nombre); continue; }

    // Verificar si la cuota está mal (pagada cuando debería ser pendiente)
    const cuota = await q1('SELECT * FROM cuotas WHERE alumno_id=$1 AND numero_cuota=$2', [alumno.id, item.cuota]);
    if (cuota && cuota.estado === 'pagada') {
      await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',
        ['pendiente','',0,alumno.id,item.cuota]);
      corregidas++;
    }
  }

  res.json({ ok: true, corregidas, errores, mensaje: `${corregidas} cuotas corregidas al estado original del Excel` });
});

// Corregir cuota específica de un alumno
app.get('/api/corregir-cuota/:alumnoId/:numCuota/:estado', async (req,res) => {
  const { alumnoId, numCuota, estado } = req.params;
  if (!['pagada','pendiente'].includes(estado)) return res.json({ ok: false, error: 'Estado inválido' });
  if (estado === 'pendiente') {
    await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE alumno_id=$4 AND numero_cuota=$5',
      ['pendiente','',0,alumnoId,numCuota]);
  }
  res.json({ ok: true, alumnoId, numCuota, estado });
});

// Re-aplicar pagos bancarios que quedaron sin cuota asignada
app.get('/api/reaplicar-pagos-banco', async (req,res) => {
  const dia = 19; // Día de pago original del banco
  let aplicados = 0;

  // Buscar pagos bancarios cuyo concepto es "Transferencia bancaria" (sin cuota asignada)
  const pagosHuerfanos = await q(
    "SELECT p.*, a.precio_normal, a.precio_bonificado FROM pagos p JOIN alumnos a ON p.alumno_id=a.id WHERE p.origen LIKE '%Banco%' AND (p.concepto='Transferencia bancaria' OR p.concepto LIKE '%saldo%')"
  );

  for (const pago of pagosHuerfanos) {
    const pendientes = await q(
      'SELECT * FROM cuotas WHERE alumno_id=$1 AND estado=$2 ORDER BY numero_cuota',
      [pago.alumno_id, 'pendiente']
    );
    if (!pendientes.length) continue;

    let restante = parseFloat(pago.monto);
    const conceptos = [];

    for (const c of pendientes) {
      if (restante <= 0) break;
      const esBonif = MESES_TODO_EL_MES.includes(c.numero_cuota) || dia <= 10;
      const precio = esBonif ? parseFloat(pago.precio_bonificado) : parseFloat(pago.precio_normal);
      if (restante >= precio) {
        await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4',
          ['pagada', pago.fecha, precio, c.id]);
        conceptos.push(`Cuota ${c.numero_cuota} (${MESES_NOMBRE_ALL[c.numero_cuota-1]} ${ANIO()})`);
        restante -= precio;
      }
    }

    if (conceptos.length > 0) {
      const nuevoConc = conceptos.join(', ') + (restante > 0 ? ` + saldo $${Math.round(restante).toLocaleString('es-AR')}` : '');
      await q('UPDATE pagos SET concepto=$1 WHERE id=$2', [nuevoConc, pago.id]);
      aplicados++;
    }
  }

  res.json({ ok: true, pagosReaplicados: aplicados, mensaje: `${aplicados} pagos bancarios re-aplicados a cuotas` });
});

// Aplicar saldo a favor de un alumno específico a sus cuotas pendientes
app.post('/api/alumno/:id/aplicar-saldo', async (req, res) => {
  try {
    const alumnoId = parseInt(req.params.id);
    const alumno = await q1('SELECT * FROM alumnos WHERE id=$1', [alumnoId]);
    if (!alumno) return res.json({ ok: false, error: 'Alumno no encontrado' });

    const totalPagado = parseFloat((await q1("SELECT COALESCE(SUM(monto),0) as t FROM pagos WHERE alumno_id=$1 AND medio != 'Bonificación'", [alumnoId]))?.t || 0);
    const cuotas = await q('SELECT * FROM cuotas WHERE alumno_id=$1 ORDER BY numero_cuota', [alumnoId]);
    const totalAplicado = cuotas.filter(c => c.estado === 'pagada').reduce((s, c) => s + parseFloat(c.monto_pagado || 0), 0)
                        + cuotas.filter(c => c.estado === 'pendiente').reduce((s, c) => s + parseFloat(c.monto_pagado || 0), 0);
    let saldo = totalPagado - totalAplicado;

    if (saldo < 100) return res.json({ ok: false, error: 'No hay saldo suficiente para aplicar' });

    const vencimientos = await getVencimientos();
    const hoy = normalizarFechaAR(new Date().toLocaleDateString('es-AR'));
    const pendientes = cuotas.filter(c => c.estado === 'pendiente').sort((a, b) => a.numero_cuota - b.numero_cuota);
    if (!pendientes.length) return res.json({ ok: false, error: 'No hay cuotas pendientes' });

    const conceptos = [];
    for (const c of pendientes) {
      if (saldo <= 0) break;
      const precio = await getPrecioConVenc(alumno, c.numero_cuota, hoy, vencimientos);
      const yaAbonado = parseFloat(c.monto_pagado) || 0;
      const falta = precio - yaAbonado;
      if (falta <= 0) continue;
      if (saldo >= falta) {
        await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4', ['pagada', hoy, precio, c.id]);
        conceptos.push(`Cuota ${c.numero_cuota} (${MESES_NOMBRE_ALL[c.numero_cuota - 1]} ${ANIO()})`);
        saldo -= falta;
      } else {
        const nuevoMonto = yaAbonado + saldo;
        await q('UPDATE cuotas SET monto_pagado=$1,fecha_pago=$2 WHERE id=$3', [nuevoMonto, hoy, c.id]);
        conceptos.push(`Cuota ${c.numero_cuota} (${MESES_NOMBRE_ALL[c.numero_cuota - 1]} ${ANIO()}) — pago parcial $${nuevoMonto.toLocaleString('es-AR')}`);
        saldo = 0;
      }
    }
    // Actualizar saldo_favor en alumnos
    await q('UPDATE alumnos SET saldo_favor=$1 WHERE id=$2', [saldo > 0 ? saldo : 0, alumnoId]);

    res.json({ ok: true, conceptos, saldoRestante: saldo });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Reordenar imputaciones de un alumno: resetea cuotas y reaplica pagos en orden cronológico
app.post('/api/alumno/:id/reordenar-imputaciones', async (req, res) => {
  try {
    const alumnoId = parseInt(req.params.id);
    const alumno = await q1('SELECT * FROM alumnos WHERE id=$1', [alumnoId]);
    if (!alumno) return res.json({ ok: false, error: 'Alumno no encontrado' });
    const vencimientos = await getVencimientos();
    const resultado = await resincronizarAlumnoDesdeConceptos(alumnoId, alumno, vencimientos);
    if (resultado.ok) {
      await recalcularSaldoFavor(alumnoId);
      await q("UPDATE alumnos SET metodo_resolucion='concepto' WHERE id=$1", [alumnoId]);
    }
    res.json(resultado);
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Reordenar imputaciones de TODOS los alumnos activos
// Generar cuotas faltantes para todos los meses vencidos de alumnos activos
app.post('/api/generar-cuotas-faltantes', async (req, res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE');
    const vencimientos = await getVencimientos();
    const hoy = new Date();
    const mesActual = mesDelAnio(hoy); // 0-based
    let creadas = 0;
    const detalle = [];

    for (const alumno of alumnos) {
      // Cuotas ya existentes para este alumno
      const cuotasExist = await q('SELECT numero_cuota FROM cuotas WHERE alumno_id=$1', [alumno.id]);
      const numerosExist = new Set(cuotasExist.map(c => c.numero_cuota));

      for (let n = 1; n <= 10; n++) {
        // Solo meses ya vencidos o en curso (hasta el mes actual inclusive)
        if (MESES_IDX[n-1] > mesActual) continue;
        // Si ya existe, saltar
        if (numerosExist.has(n)) continue;
        // Calcular precio usando fecha de vencimiento como referencia
        const venc = vencimientos[n-1];
        let precio = parseFloat(alumno.precio_normal) || 0;
        if (venc) {
          const [dv, mv, yv] = venc.split('/');
          const dVenc = new Date(parseInt(yv), parseInt(mv)-1, parseInt(dv), 23, 59, 59);
          // Cuota vencida → precio normal; dentro del plazo → bonificado
          precio = hoy <= dVenc ? parseFloat(alumno.precio_bonificado)||0 : parseFloat(alumno.precio_normal)||0;
        }
        await q(
          'INSERT INTO cuotas (alumno_id, numero_cuota, estado, monto_pagado, fecha_pago) VALUES ($1,$2,$3,0,$4)',
          [alumno.id, n, 'pendiente', '']
        );
        creadas++;
        detalle.push({ alumno: alumno.nombre, cuota: n });
      }
    }
    res.json({ ok: true, creadas, detalle });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// ================================================================
// SNAPSHOTS — foto del estado actual de cuotas/alumnos, guardada en la propia base
// (sobrevive a redeploys, a diferencia de un archivo en el filesystem de Render).
// NUNCA incluye "pagos" porque esa tabla no la toca ningún reordenamiento — restaurar
// un snapshot solo revierte lo que el reordenamiento pudo haber cambiado.
// ================================================================
async function crearSnapshot(etiqueta) {
  const alumnos = await q('SELECT id,saldo_favor,metodo_resolucion FROM alumnos');
  const cuotas = await q('SELECT alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada FROM cuotas');
  const datos = { alumnos, cuotas };
  const r = await q1(
    'INSERT INTO snapshots (etiqueta,datos) VALUES ($1,$2) RETURNING id,creado',
    [etiqueta || '', JSON.stringify(datos)]
  );
  // Conservar como máximo los últimos 20 snapshots para no acumular espacio indefinidamente.
  await q('DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY creado DESC LIMIT 20)');
  return { id: r.id, creado: r.creado, alumnos: alumnos.length, cuotas: cuotas.length };
}

app.get('/api/snapshots', async (req, res) => {
  try {
    const rows = await q(`
      SELECT id, creado, etiqueta,
        jsonb_array_length(datos->'alumnos') as n_alumnos,
        jsonb_array_length(datos->'cuotas') as n_cuotas
      FROM snapshots ORDER BY creado DESC
    `);
    res.json({ ok: true, snapshots: rows });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/snapshots', async (req, res) => {
  try {
    const { etiqueta } = req.body || {};
    const r = await crearSnapshot(etiqueta || 'Manual');
    res.json({ ok: true, ...r });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/snapshots/:id/restaurar', async (req, res) => {
  try {
    const snap = await q1('SELECT * FROM snapshots WHERE id=$1', [req.params.id]);
    if (!snap) return res.json({ ok: false, error: 'Snapshot no encontrado' });
    const datos = typeof snap.datos === 'string' ? JSON.parse(snap.datos) : snap.datos;
    const alumnoIds = datos.alumnos.map(a => a.id);

    await q('DELETE FROM cuotas WHERE alumno_id = ANY($1)', [alumnoIds]);
    for (const c of datos.cuotas) {
      await q(
        'INSERT INTO cuotas (alumno_id,numero_cuota,estado,fecha_pago,monto_pagado,compensada) VALUES ($1,$2,$3,$4,$5,$6)',
        [c.alumno_id, c.numero_cuota, c.estado, c.fecha_pago || '', c.monto_pagado, !!c.compensada]
      );
    }
    for (const a of datos.alumnos) {
      await q('UPDATE alumnos SET saldo_favor=$1, metodo_resolucion=$2 WHERE id=$3',
        [a.saldo_favor || 0, a.metodo_resolucion || 'concepto', a.id]);
    }

    res.json({ ok: true, alumnosRestaurados: datos.alumnos.length, cuotasRestauradas: datos.cuotas.length, snapshotTomadoEl: snap.creado });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/reordenar-imputaciones-todos', async (req, res) => {
  try {
    await crearSnapshot('Automático — antes de Reimputar todos (por concepto)');
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const vencimientos = await getVencimientos();
    const resultados = [];
    for (const alumno of alumnos) {
      try {
        const r = await resincronizarAlumnoDesdeConceptos(alumno.id, alumno, vencimientos);
        if (!r.ok) continue; // sin pagos, no hay nada que reordenar
        await recalcularSaldoFavor(alumno.id);
        await q("UPDATE alumnos SET metodo_resolucion='concepto' WHERE id=$1", [alumno.id]);
        resultados.push({ nombre: alumno.nombre, pagos: r.pagosReaplicados, ok: true });
      } catch(e) {
        resultados.push({ nombre: alumno.nombre, ok: false, error: e.message });
      }
    }
    const errores = resultados.filter(r => !r.ok);
    res.json({ ok: true, procesados: resultados.length, errores: errores.length, detalle: errores });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Igual que el anterior, pero ignorando el concepto de cada pago — solo fecha y monto,
// llenando la cuota pendiente más vieja en orden cronológico. Para cuando el concepto de
// varios pagos no representa la realidad y conviene resincronizar todo por fecha.
app.post('/api/reordenar-por-fecha-todos', async (req, res) => {
  try {
    await crearSnapshot('Automático — antes de Reordenar todos por fecha');
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const vencimientos = await getVencimientos();
    const resultados = [];
    for (const alumno of alumnos) {
      try {
        const r = await resincronizarAlumnoPorFecha(alumno.id, alumno, vencimientos);
        if (!r.ok) continue;
        await recalcularSaldoFavor(alumno.id);
        await q("UPDATE alumnos SET metodo_resolucion='fecha' WHERE id=$1", [alumno.id]);
        resultados.push({ nombre: alumno.nombre, pagos: r.pagosReaplicados, ok: true });
      } catch(e) {
        resultados.push({ nombre: alumno.nombre, ok: false, error: e.message });
      }
    }
    const errores = resultados.filter(r => !r.ok);
    res.json({ ok: true, procesados: resultados.length, errores: errores.length, detalle: errores });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Aplicar saldo disponible a cuotas pendientes para todos los alumnos con saldo sin aplicar
app.get('/api/aplicar-saldos-pendientes', async (req,res) => {
  const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
  let corregidos = 0;
  const detalle = [];

  for (const a of alumnos) {
    const totalPagado = parseFloat((await q1("SELECT COALESCE(SUM(monto),0) as t FROM pagos WHERE alumno_id=$1 AND medio != 'Bonificación'",[a.id]))?.t||0);
    const cuotas = await q('SELECT * FROM cuotas WHERE alumno_id=$1 ORDER BY numero_cuota',[a.id]);
    const totalAplicado = cuotas.filter(c=>c.estado==='pagada').reduce((s,c)=>s+parseFloat(c.monto_pagado||0),0);
    let saldo = totalPagado - totalAplicado;

    if (saldo < 100) continue;

    const pendientes = cuotas.filter(c=>c.estado==='pendiente').sort((a,b)=>a.numero_cuota-b.numero_cuota);
    if (!pendientes.length) continue;

    const dia = 19; // Día de referencia para precios
    const cuotasAplicadas = [];

    for (const c of pendientes) {
      if (saldo <= 0) break;
      const esBonif = MESES_TODO_EL_MES.includes(c.numero_cuota) || dia <= 10;
      const precio = esBonif ? parseFloat(a.precio_bonificado) : parseFloat(a.precio_normal);
      if (saldo >= precio * 0.9) { // 90% mínimo para cubrir la cuota
        await q('UPDATE cuotas SET estado=$1,fecha_pago=$2,monto_pagado=$3 WHERE id=$4',
          ['pagada', '19/5/2026', precio, c.id]);
        cuotasAplicadas.push(c.numero_cuota);
        saldo -= precio;
      }
    }

    if (cuotasAplicadas.length > 0) {
      // Actualizar concepto del último pago bancario
      const ultimoPago = await q1(
        "SELECT * FROM pagos WHERE alumno_id=$1 AND origen LIKE '%Banco%' ORDER BY id DESC LIMIT 1",
        [a.id]
      );
      if (ultimoPago) {
        const nuevoConc = ultimoPago.concepto + ', ' + cuotasAplicadas.map(n=>`Cuota ${n} (${MESES_NOMBRE_ALL[n-1]} ${ANIO()})`).join(', ');
        await q('UPDATE pagos SET concepto=$1 WHERE id=$2',[nuevoConc, ultimoPago.id]);
      }
      corregidos++;
      detalle.push({ nombre: a.nombre, cuotasAplicadas });
    }
  }

  res.json({ ok: true, corregidos, detalle });
});

// Recalcula saldo_favor de TODOS los alumnos activos a partir de sus pagos/cuotas reales.
// No inventa saldo nuevo: solo corrige la columna cacheada para que refleje totalPagado - totalAplicado.
app.get('/api/recalcular-saldos-favor', async (req,res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const cambios = [];
    for (const a of alumnos) {
      const anterior = parseFloat(a.saldo_favor) || 0;
      const nuevo = await recalcularSaldoFavor(a.id);
      if (Math.abs(nuevo - anterior) >= 1) {
        cambios.push({ id: a.id, nombre: a.nombre, curso: a.curso, saldoAnterior: anterior, saldoNuevo: nuevo });
      }
    }
    res.json({ ok: true, revisados: alumnos.length, corregidos: cambios.length, cambios });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// Auditoría general: para cada alumno, compara la plata realmente recibida (tabla pagos)
// contra lo que el sistema tiene asignado a cuotas + saldo a favor. Si no cierra, hay una
// cuota marcada como pagada sin respaldo real (o plata real que no quedó reflejada en ningún lado).
app.get('/api/auditoria/consistencia', async (req,res) => {
  try {
    const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
    const problemas = [];
    for (const al of alumnos) {
      const totalPagado = parseFloat((await q1("SELECT COALESCE(SUM(monto),0) as t FROM pagos WHERE alumno_id=$1 AND medio != 'Bonificación'",[al.id]))?.t || 0);
      const cuotas = await q('SELECT * FROM cuotas WHERE alumno_id=$1', [al.id]);
      const pagosAl = await q('SELECT * FROM pagos WHERE alumno_id=$1', [al.id]);
      const bonifAl = detectarBonificaciones(pagosAl); // cuotas legítimamente perdonadas: 'pagada' con monto_pagado=0 es su estado CORRECTO, no un problema
      let totalAsignado = 0;
      const cuotasPagadaSinPlata = [];
      cuotas.forEach(c => {
        const mp = parseFloat(c.monto_pagado) || 0;
        if (c.estado === 'pagada' || (c.estado === 'pendiente' && mp > 0)) totalAsignado += mp;
        if (c.estado === 'pagada' && mp <= 0 && !bonifAl[c.numero_cuota]) cuotasPagadaSinPlata.push(c.numero_cuota);
      });
      const saldoFavor = parseFloat(al.saldo_favor) || 0;
      const diferencia = totalPagado - (totalAsignado + saldoFavor);
      if (Math.abs(diferencia) >= 100 || cuotasPagadaSinPlata.length > 0) {
        problemas.push({
          id: al.id, nombre: al.nombre, curso: al.curso,
          totalPagado, totalAsignado, saldoFavor,
          diferencia, // > 0: hay plata real sin reflejar en ninguna cuota ni saldo a favor
                      // < 0: hay cuotas marcadas pagadas con más plata "asignada" que la recibida (el caso grave)
          cuotasPagadaSinPlata // cuotas 'pagada' con monto_pagado = 0 — señal más directa del problema
        });
      }
    }
    problemas.sort((a,b)=>Math.abs(b.diferencia)-Math.abs(a.diferencia));
    res.json({ ok:true, revisados: alumnos.length, conProblemas: problemas.length, problemas });
  } catch(e) {
    res.json({ ok:false, error: e.message });
  }
});

// Verificar qué alumnos tienen saldo sin aplicar (pagos sin cuota asignada)
app.get('/api/diagnostico/saldos-sin-aplicar', async (req,res) => {
  const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE ORDER BY nombre');
  const resultado = [];
  for (const a of alumnos) {
    const totalPagado = parseFloat((await q1("SELECT COALESCE(SUM(monto),0) as t FROM pagos WHERE alumno_id=$1 AND medio != 'Bonificación'",[a.id]))?.t||0);
    const cuotas = await q('SELECT * FROM cuotas WHERE alumno_id=$1',[a.id]);
    const totalAplicado = cuotas.filter(c=>c.estado==='pagada').reduce((s,c)=>s+parseFloat(c.monto_pagado||0),0);
    const saldo = totalPagado - totalAplicado;
    if (saldo >= 100) {
      const pendientes = cuotas.filter(c=>c.estado==='pendiente').map(c=>c.numero_cuota);
      resultado.push({ nombre: a.nombre, id: a.id, totalPagado, totalAplicado, saldo, cuotasPendientes: pendientes });
    }
  }
  res.json({ total: resultado.length, alumnos: resultado });
});

// Endpoint para despertar el servicio (usado por cronjobs externos)
app.get('/api/wake-up', (req, res) => {
  res.json({ ok: true, status: 'awake', time: new Date().toISOString() });
  // Aprovechar el wake-up para ejecutar backup si corresponde
  ejecutarBackupSiNecesario().catch(e => console.error('Error backup en wake-up:', e));
});

// Ruta manual para ejecutar backup
app.get('/api/backup', (req,res) => {
  res.set('Content-Type','application/json');
  res.send('{"ok":true}');
  // Ejecutar backup después de responder
  ejecutarBackup().catch(e => console.error('Error backup:', e));
});

// ================================================================
// BACKUP AUTOMÁTICO A GOOGLE SHEETS
// ================================================================
const SHEET_ID = '16aU_TffL58PWkSGIIMj3JkSCtj1kh682bsF8zshexsE';
const SERVICE_ACCOUNT = {
  client_email: 'cobranzas-backup@crypto-trail-496813-t8.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQCwwZw/OdSOveeU\nu34q2g3Z3h8CsvfqgR8RqqA7t7c8xMTeT5/poK1IF2tNRcVUIsE77zplj11bgdmD\nkG/hPgGamq6HYJNwMYuahOFwB79p6ei0NMz0ecxzta2CVmjuNhVL0QlelGGumEby\nCxnphxywOhi+z+26PjFS4CGbw+zzgSLVBXg8JCthyUcdnIh0zb2057an8d+9tQ+3\nmlLDg1NYh6dg5VVXzbmK4GoNwoPT7O0c7UXoj08KW1ptLgIekOTxLqPOv/Go9B84\n1juPJdljqCWe43OPhiC/Rh730UIwowPW0qqopxKmi5R7FJcPXOC4VpB5VgaeF2KL\nWh2/tHTTAgMBAAECggEAAY+7RCmRAazH86LLQSArIswC/uNxFSx1WXiuOQX1P4oN\nj1+pd9rpIk1dH0aUb3Oo4/VLIzUoX4k2jqxJBnoH4TzPzxFf+z0oF0B1noAFe6i8\nLTIh5/Dt3iKUwhhV/TkJpsPVsW5uZIecTzFiRYzoL/97Lv5koBQHL+CfQYmz1V9A\neQ5CDsLUh0vhOJl++lb0+V+/RuG2YT7p6vkau+WwhrUfJhNzo9Kg1z3ubedPLkCA\nRxFZ/E6FwerSaFNAEmjBnS+VBp3svFpBwEL7Ve9T4vsvfshWjJwMwHBw8cYGp3iO\ni0ktfoZxISVxDZPuCJiCEfTtfEbAXTF6lxCN7mN3YQKBgQDfPt72mkEa/ZR1VKqc\nAaapn26NLeRKVqIa2+5lQWnZ5dHlGuw5G5Od44zOhWTqr7BHgRQkyddvgft0EsQs\ngNz4cGKHCLSv3y9IybCuKTFPo/8H59Oe8uh3Gbm1x+g4upoUSUfAMMzw/ORlmPG0\n5ckMTHixB6vHluzYSyhVgoW6AwKBgQDKsJieRmTP+ywZN7S87+BfR0G/vocc7rpM\n8o2XmYSUEGsJhkEvyQcq+7a7v7J1rXnxo5vNJ5v8xYlDtobpKnXWlBCC7nC5KAk6\nUbTtzs9qyL6Sf7oVBfPrwe7NXX2dAlQN85gQKYjyE/RrgpwwrBZgIFhu+MnJ6JbP\nt1xS9irI8QKBgQC8/aORjsrZB517qr54Lami5XaYjCY8jJTVOiTakYMD1VxYoO8j\n9WWFf5K/bwwc5bjM/8hG0JzSKG7wN8bdigYHSFUQzdzxGncUHrK07ehx7HrFfYuY\nfzkvQpcF/gNoqwgvbk4QtP96cA0GuXC93N3TzJVMARt6bxl4jj/KDCIbcwKBgC/G\nFgLgRqy63/cFqUULKRBsBDREnSYVorW2SedcmOIpSIFTMpQnxte7wqNYGKEiBWcO\nEA/38Q1QJf1ezUex6VptRcMGnm0V4a7sST/wCfV6YWi4UEzaPVbpO/cNvSi/vr4X\nF1Vf5NZiG68ndtcGCLQZi56EZ1N+zeUhq9ImEYmRAoGBAKKRux+H25C/MZW56cuu\n2JgZfmQKNyC+myt+oZQrB1MggETr7h4i0Z9oarYj0nfd3IAsStU5NMJvZAAPj6iz\ncJr9JzLihSMDadPxLYVInoUx/pwWC02ivHikAINrDQXYCrMmvbae44Rhs4QnScEA\n5iojtl3Rkc4jyxvX4jKKtHfc\n-----END PRIVATE KEY-----\n'
};

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({alg:'RS256',typ:'JWT'})).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: SERVICE_ACCOUNT.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    exp: now + 3600, iat: now
  })).toString('base64url');

  const crypto = require('crypto');
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(`${header}.${payload}`);
  const signature = sign.sign(SERVICE_ACCOUNT.private_key, 'base64url');
  const jwt = `${header}.${payload}.${signature}`;

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {'Content-Type':'application/x-www-form-urlencoded'},
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`
  });
  const data = await resp.json();
  return data.access_token;
}

async function sheetsRequest(token, method, path, body) {
  const resp = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}${path}`, {
    method, headers: {'Authorization':`Bearer ${token}`,'Content-Type':'application/json'},
    body: body ? JSON.stringify(body) : undefined
  });
  return resp.json();
}

async function ejecutarBackup() {
  console.log('Iniciando backup a Google Sheets...');
  const token = await getAccessToken();

  // Obtener hojas existentes
  const meta = await sheetsRequest(token, 'GET', '', null);
  const hojas = (meta.sheets||[]).map(s=>s.properties.title);

  // Función para crear hoja si no existe
  async function asegurarHoja(nombre) {
    if (!hojas.includes(nombre)) {
      await sheetsRequest(token, 'POST', ':batchUpdate', {
        requests:[{addSheet:{properties:{title:nombre}}}]
      });
    }
  }

  const fecha = new Date().toLocaleDateString('es-AR');
  const hora = new Date().toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit'});

  // 1. BACKUP ALUMNOS
  await asegurarHoja('Alumnos_Backup');
  const alumnos = await q('SELECT * FROM alumnos ORDER BY nombre');
  const rowsAlumnos = [
    ['ID','Nombre','Curso','CUITs','Precio Normal','Precio Bonificado','Activo','Telefono','Backup: '+fecha+' '+hora],
    ...alumnos.map(a=>[a.id,a.nombre,a.curso,a.cuits,parseFloat(a.precio_normal),parseFloat(a.precio_bonificado),a.activo?'Si':'No',a.telefono||''])
  ];
  await sheetsRequest(token,'PUT',`/values/Alumnos_Backup!A1:I${rowsAlumnos.length}?valueInputOption=RAW`,{values:rowsAlumnos});

  // 2. BACKUP PAGOS
  await asegurarHoja('Pagos_Backup');
  const pagos = await q('SELECT * FROM pagos ORDER BY id');
  const rowsPagos = [
    ['ID','Fecha','Alumno','Curso','Monto','Concepto','Medio','Origen','Backup: '+fecha+' '+hora],
    ...pagos.map(p=>[p.id,p.fecha,p.alumno_nombre,p.curso,parseFloat(p.monto),p.concepto,p.medio,p.origen])
  ];
  await sheetsRequest(token,'PUT',`/values/Pagos_Backup!A1:I${rowsPagos.length}?valueInputOption=RAW`,{values:rowsPagos});

  // 3. BACKUP CUOTAS
  await asegurarHoja('Cuotas_Backup');
  const cuotas = await q('SELECT c.*,a.nombre FROM cuotas c JOIN alumnos a ON c.alumno_id=a.id ORDER BY a.nombre,c.numero_cuota');
  const rowsCuotas = [
    ['ID','Alumno','Cuota','Estado','Fecha Pago','Monto Pagado','Backup: '+fecha+' '+hora],
    ...cuotas.map(c=>[c.id,c.nombre,c.numero_cuota,c.estado,c.fecha_pago||'',parseFloat(c.monto_pagado)||0])
  ];
  await sheetsRequest(token,'PUT',`/values/Cuotas_Backup!A1:G${rowsCuotas.length}?valueInputOption=RAW`,{values:rowsCuotas});

  console.log(`Backup completado: ${alumnos.length} alumnos, ${pagos.length} pagos, ${cuotas.length} cuotas`);
}

// Ejecutar backup cada 24 horas
let _ultimoBackupFecha = null; // cache en memoria

async function getUltimoBackupFecha() {
  if (_ultimoBackupFecha) return _ultimoBackupFecha;
  try {
    const row = await q1("SELECT valor FROM config WHERE clave='ultimo_backup_fecha'");
    _ultimoBackupFecha = row ? row.valor : null;
  } catch(e) {}
  return _ultimoBackupFecha;
}

async function setUltimoBackupFecha(fecha) {
  _ultimoBackupFecha = fecha;
  try {
    await q("INSERT INTO config(clave,valor) VALUES('ultimo_backup_fecha',$1) ON CONFLICT(clave) DO UPDATE SET valor=$1", [fecha]);
  } catch(e) {}
}

async function ejecutarBackupSiNecesario() {
  return enAnio(_anioDefault, ejecutarBackupSiNecesarioAnio);
}
async function ejecutarBackupSiNecesarioAnio() {
  const hoyAR = new Date().toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
  const ultimoBackup = await getUltimoBackupFecha();
  if (ultimoBackup === hoyAR) return; // ya se hizo hoy
  console.log(`[backup] Ejecutando backup pendiente del día ${hoyAR}`);
  // También generar cuotas faltantes del mes actual al arrancar el día
  try { await generarCuotasFaltantesInterno(); } catch(e) { console.error('[cuotas] Error generando faltantes:', e.message); }
  await setUltimoBackupFecha(hoyAR);
  await ejecutarBackup().catch(e => console.error('Error backup:', e));
}

async function generarCuotasFaltantesInterno() {
  for (const a of aniosConocidos) await enAnio(a, generarCuotasFaltantesAnio);
}
async function generarCuotasFaltantesAnio() {
  const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE');
  const vencimientos = await getVencimientos();
  const hoy = new Date();
  const mesActual = mesDelAnio(hoy);
  let creadas = 0;
  for (const alumno of alumnos) {
    const cuotasExist = await q('SELECT numero_cuota FROM cuotas WHERE alumno_id=$1', [alumno.id]);
    const numerosExist = new Set(cuotasExist.map(c => c.numero_cuota));
    for (let n = 1; n <= 10; n++) {
      if (MESES_IDX[n-1] > mesActual) continue;
      if (numerosExist.has(n)) continue;
      await q('INSERT INTO cuotas (alumno_id, numero_cuota, estado, monto_pagado, fecha_pago) VALUES ($1,$2,$3,0,$4)',
        [alumno.id, n, 'pendiente', '']);
      creadas++;
    }
  }
  if (creadas > 0) console.log(`[cuotas] Generadas ${creadas} cuotas faltantes`);
}

function programarBackup() {
  // Intentar backup cada 15 minutos — solo corre si no se hizo hoy y está en ventana
  setInterval(() => {
    ejecutarBackupSiNecesario().catch(e => console.error('Error backup scheduler:', e));
  }, 15 * 60 * 1000);
  // También intentar al arrancar el servidor
  ejecutarBackupSiNecesario().catch(e => console.error('Error backup inicial:', e));
}

// ================================================================
// MODO DEMO — variables ya declaradas al inicio
// ================================================================
let systemRecoveryCode = null;
let systemRecoveryExpiry = null;

// Verificar clave para acciones sensibles (bonificar, etc.)
app.post('/api/verificar-clave', (req, res) => {
  const {clave, tipo} = req.body;
  if (tipo === 'admin') return res.json({ok: clave === adminPassword});
  if (tipo === 'sistema') return res.json({ok: clave === systemPassword});
  res.json({ok: false, error: 'Tipo desconocido'});
});

app.post('/api/login', (req, res) => {
  const { password } = req.body;
  res.json({ ok: password === systemPassword });
});

app.post('/api/login/recuperar', async (req, res) => {
  systemRecoveryCode = Math.floor(100000 + Math.random() * 900000).toString();
  systemRecoveryExpiry = Date.now() + 15 * 60 * 1000;
  console.log(`=== CÓDIGO RECUPERACIÓN SISTEMA: ${systemRecoveryCode} (válido 15 min) ===`);
  res.json({ ok: true });
});

app.post('/api/login/verificar', (req, res) => {
  const { codigo, nuevaClave } = req.body;
  if (!systemRecoveryCode || Date.now() > systemRecoveryExpiry)
    return res.json({ ok: false, error: 'El código expiró. Solicitá uno nuevo.' });
  if (codigo !== systemRecoveryCode)
    return res.json({ ok: false, error: 'Código incorrecto.' });
  systemPassword = nuevaClave;
  systemRecoveryCode = null;
  systemRecoveryExpiry = null;
  res.json({ ok: true });
});

// ================================================================
// ADMINISTRACIÓN — AUTH Y ESTADÍSTICAS
// ================================================================
const ADMIN_EMAIL = 'jzitelli@gmail.com';
let adminPassword = process.env.ADMIN_PASSWORD || (DEMO_MODE ? 'DEMO2024' : 'Stefano2008');
let systemPassword = process.env.SYSTEM_PASSWORD || (DEMO_MODE ? 'DEMO' : '1997');
let recoveryCode = null;
let recoveryExpiry = null;

app.post('/api/admin/cambiar-clave', (req,res) => {
  const {claveActual, nuevaClave} = req.body;
  if (claveActual !== adminPassword) return res.json({ok:false, error:'Clave actual incorrecta.'});
  if (!nuevaClave || nuevaClave.length < 4) return res.json({ok:false, error:'La nueva clave debe tener al menos 4 caracteres.'});
  adminPassword = nuevaClave;
  res.json({ok:true});
});

app.post('/api/sistema/cambiar-clave', (req,res) => {
  const {claveActual, nuevaClave} = req.body;
  if (claveActual !== systemPassword) return res.json({ok:false, error:'Clave actual incorrecta.'});
  if (!nuevaClave || nuevaClave.length < 4) return res.json({ok:false, error:'La nueva clave debe tener al menos 4 caracteres.'});
  systemPassword = nuevaClave;
  res.json({ok:true});
});

app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  res.json({ ok: password === adminPassword });
});

app.post('/api/admin/recuperar', async (req, res) => {
  recoveryCode = Math.floor(100000 + Math.random() * 900000).toString();
  recoveryExpiry = Date.now() + 15 * 60 * 1000;
  console.log(`=== CÓDIGO DE RECUPERACIÓN ADMIN: ${recoveryCode} (válido 15 min) ===`);
  try {
    await fetch('https://api.emailjs.com/api/v1.0/email/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service_id: 'service_gmail', template_id: 'template_recovery', user_id: 'placeholder', template_params: { to_email: ADMIN_EMAIL, code: recoveryCode } })
    });
  } catch(e) { console.log('Email no enviado:', e.message); }
  res.json({ ok: true, mensaje: `Código enviado a ${ADMIN_EMAIL.slice(0,2)}***@gmail.com. Si no llega, revisá los logs de Render.` });
});

app.post('/api/admin/verificar-codigo', (req, res) => {
  const { codigo, nuevaClave } = req.body;
  if (!recoveryCode || Date.now() > recoveryExpiry) return res.json({ ok: false, error: 'El código expiró. Solicitá uno nuevo.' });
  if (codigo !== recoveryCode) return res.json({ ok: false, error: 'Código incorrecto.' });
  adminPassword = nuevaClave;
  recoveryCode = null; recoveryExpiry = null;
  res.json({ ok: true });
});

app.get('/api/admin/stats', async (req, res) => {
  const mesActual = mesDelAnio(); // 0-based
  const dia = new Date().getDate();
  const [totalAlumnosQ, totalPagos, porMedio, porCurso] = await Promise.all([
    q1('SELECT COUNT(*) as n FROM alumnos WHERE activo=TRUE'),
    q1("SELECT COUNT(*) as n, COALESCE(SUM(monto),0) as total FROM pagos WHERE medio != 'Bonificación'"),
    q('SELECT medio, COUNT(*) as cantidad, SUM(monto) as total FROM pagos GROUP BY medio ORDER BY total DESC'),
    q(`SELECT a.curso, COUNT(DISTINCT a.id) as alumnos, COALESCE(SUM(p.monto),0) as cobrado FROM alumnos a LEFT JOIN pagos p ON a.id=p.alumno_id AND (p.medio IS NULL OR p.medio != 'Bonificación') WHERE a.activo=TRUE GROUP BY a.curso ORDER BY cobrado DESC`)
  ]);

  // Deuda total y Con deuda/Al día: MISMA fuente que /api/reporte (calcularFilaReporte),
  // para que el panel de administración siempre coincida con el Reporte de deuda.
  const alumnos = await q('SELECT * FROM alumnos WHERE activo=TRUE');
  const mapPagos = await pagosPorAlumno(alumnos.map(a=>a.id));
  const vencimientosStats = await getVencimientos();
  let totalDeuda = 0, deudoresN = 0;
  for (const a of alumnos) {
    const { deudaReal } = await calcularFilaReporte(a, mapPagos[a.id]||[], vencimientosStats, mesActual);
    totalDeuda += deudaReal;
    if (deudaReal > 0) deudoresN++;
  }
  const alDia = parseInt(totalAlumnosQ?.n||0) - deudoresN;

  res.json({ totalAlumnos: parseInt(totalAlumnosQ?.n||0), totalPagos: parseInt(totalPagos?.n||0), totalCobrado: parseFloat(totalPagos?.total||0), conDeuda: deudoresN, alDia, totalDeuda, porMedio, porCurso });
});

app.get('*', (req,res) => { res.sendFile(path.join(__dirname,'public','index.html')); });

async function inicializarConRetry(intentos=5, delay=5000) {
  for (let i = 1; i <= intentos; i++) {
    try {
      console.log(`Intento ${i} de conexión a la DB...`);
      await inicializarDB();
      console.log('DB conectada OK');
      return;
    } catch(err) {
      console.error(`Error intento ${i}:`, err.message);
      if (i === intentos) { console.error('No se pudo conectar a la DB'); process.exit(1); }
      console.log(`Reintentando en ${delay/1000}s...`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

function enVentanaActiva() {
  // Ventana activa: 4:00 AM a 8:00 AM hora Argentina (UTC-3)
  const ahoraAR = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' }));
  const hora = ahoraAR.getHours();
  return hora >= 4 && hora < 8;
}

function keepAliveDB() {
  setInterval(async () => {
    if (!enVentanaActiva()) return;
    try { await q('SELECT 1'); } catch(e) {}
  }, 9 * 60 * 1000); // cada 9 minutos, solo entre 4-8 AM Argentina
}

function keepAliveHTTP() {
  const url = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
  setInterval(async () => {
    if (!enVentanaActiva()) return;
    try {
      const res = await fetch(`${url}/api/wake-up`);
      console.log(`[keep-alive] ping OK: ${res.status}`);
    } catch(e) {
      console.log(`[keep-alive] ping error: ${e.message}`);
    }
  }, 9 * 60 * 1000); // cada 9 minutos, solo entre 4-8 AM Argentina
}

inicializarConRetry().then(() => {
  app.listen(PORT, () => {
    console.log(`Servidor en puerto ${PORT}`);
    programarBackup();
    keepAliveDB();
    keepAliveHTTP();
  });
});
