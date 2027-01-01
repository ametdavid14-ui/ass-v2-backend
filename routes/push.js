// =============================================
// ASS v2.0 — Avisos push del turno (día anterior)
// Solo horarios de turno del propio usuario. NO maneja datos de pacientes.
// El disparador diario es pg_cron + pg_net (ver sql/turnos-cron.sql),
// que llama a POST /api/push/recordar con la cabecera x-cron-key.
// =============================================
const router = require('express').Router();
const crypto = require('crypto');
const webpush = require('web-push');
const { db } = require('../db');
const { authMiddleware } = require('../middleware/auth');

const SUBJECT = 'mailto:ametdavid14@gmail.com';
const TZ = 'America/Bogota';
const MAX_SUBS = 5;

// ---------- Tablas y secretos (se crean solos, idempotente) ----------
let listo = null;
function asegurar() {
  if (!listo) {
    listo = (async () => {
      await db.query(`CREATE TABLE IF NOT EXISTS push_subs (
        endpoint text PRIMARY KEY,
        usuario_id UUID NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
        sub jsonb NOT NULL,
        ua text,
        created_at timestamptz DEFAULT now())`);
      await db.query('CREATE TABLE IF NOT EXISTS app_secrets (name text PRIMARY KEY, value jsonb NOT NULL)');
      await db.query('CREATE TABLE IF NOT EXISTS reminder_log (k text PRIMARY KEY, at timestamptz DEFAULT now())');
      // VAPID: se generan la primera vez y quedan guardadas
      let r = await db.query("SELECT value FROM app_secrets WHERE name = 'vapid'");
      if (!r.rows.length) {
        const k = webpush.generateVAPIDKeys();
        await db.query("INSERT INTO app_secrets (name, value) VALUES ('vapid', $1::jsonb) ON CONFLICT (name) DO NOTHING",
          [JSON.stringify({ publica: k.publicKey, privada: k.privateKey })]);
        r = await db.query("SELECT value FROM app_secrets WHERE name = 'vapid'");
      }
      const v = typeof r.rows[0].value === 'string' ? JSON.parse(r.rows[0].value) : r.rows[0].value;
      webpush.setVapidDetails(SUBJECT, v.publica, v.privada);
      // Secreto del cron (texto JSON); si ya existe no se toca
      const c = await db.query("SELECT 1 FROM app_secrets WHERE name = 'cron'");
      if (!c.rows.length) {
        await db.query("INSERT INTO app_secrets (name, value) VALUES ('cron', $1::jsonb) ON CONFLICT (name) DO NOTHING",
          [JSON.stringify(crypto.randomBytes(24).toString('hex'))]);
      }
      return v.publica;
    })().catch(e => { listo = null; throw e; }); // si falla, se reintenta en la próxima llamada
  }
  return listo;
}
asegurar().catch(e => console.error('[PUSH] Preparación pendiente:', e.message));

// ---------- Utilidades ----------
function hoyBogota(ms) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms));
  const g = t => p.find(x => x.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}
function masUnDia(f) {
  const [y, m, d] = f.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}
function parsear(valor) {
  try { return typeof valor === 'string' ? JSON.parse(valor) : valor; } catch (_) { return null; }
}
const FECHA = /^\d{4}-\d{2}-\d{2}$/, HORA = /^\d{2}:\d{2}$/;
function mensajeManana(valor, hoy, manana) {
  const v = parsear(valor);
  const ts = (v && Array.isArray(v.turnos) ? v.turnos : []).filter(t => t && FECHA.test(t.fecha) && HORA.test(t.ini) && HORA.test(t.fin));
  if (!ts.length) return null; // sin datos: no se envía nada
  const demanana = ts.filter(t => t.fecha === manana).sort((a, b) => a.ini.localeCompare(b.ini));
  if (demanana.length) {
    const txt = demanana.map(t => `${t.ini} a ${t.fin}${t.fin <= t.ini ? ' (termina el día siguiente)' : ''}`).join(' · ');
    return { title: 'Turno de mañana', body: `Mañana: ${txt}` };
  }
  const fechas = ts.map(t => t.fecha).sort();
  const hoyTiene = ts.some(t => t.fecha === hoy);
  if (hoyTiene || (manana >= fechas[0] && manana <= fechas[fechas.length - 1])) {
    return { title: 'Turno de mañana', body: 'Mañana: descanso' };
  }
  return null;
}
async function enviar(fila, payload) {
  // devuelve 'ok' | 'borrar' | 'error'
  try {
    await webpush.sendNotification(fila.sub, payload, { TTL: 12 * 3600 });
    return 'ok';
  } catch (e) {
    return (e && (e.statusCode === 404 || e.statusCode === 410)) ? 'borrar' : 'error';
  }
}
function claveValida(req) {
  const dado = Buffer.from(String(req.headers['x-cron-key'] || ''));
  return db.query("SELECT value FROM app_secrets WHERE name = 'cron'").then(r => {
    if (!r.rows.length) return false;
    const v = r.rows[0].value;
    const esp = Buffer.from(typeof v === 'string' ? v : String(v));
    return dado.length === esp.length && dado.length > 0 && crypto.timingSafeEqual(dado, esp);
  });
}

// ---------- Endpoints ----------
router.get('/clave', authMiddleware, async (req, res) => {
  try { res.json({ publica: await asegurar() }); }
  catch (e) { res.status(500).json({ error: 'No se pudo obtener la clave de avisos' }); }
});

router.post('/suscribir', authMiddleware, async (req, res) => {
  try {
    await asegurar();
    const b = req.body || {};
    const k = b.keys || {};
    if (typeof b.endpoint !== 'string' || !/^https:\/\//.test(b.endpoint) || b.endpoint.length > 2048 ||
        typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || !k.p256dh || !k.auth) {
      return res.status(400).json({ error: 'Suscripción no válida' });
    }
    const n = await db.query('SELECT COUNT(*)::int AS n FROM push_subs WHERE usuario_id = $1 AND endpoint <> $2', [req.user.id, b.endpoint]);
    if ((n.rows[0] && n.rows[0].n) >= MAX_SUBS) return res.status(400).json({ error: 'Máximo ' + MAX_SUBS + ' dispositivos con avisos' });
    const sub = { endpoint: b.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } };
    await db.query(`INSERT INTO push_subs (endpoint, usuario_id, sub, ua) VALUES ($1, $2, $3::jsonb, $4)
      ON CONFLICT (endpoint) DO UPDATE SET usuario_id = $2, sub = $3::jsonb, ua = $4`,
      [b.endpoint, req.user.id, JSON.stringify(sub), String(b.ua || '').slice(0, 200)]);
    res.json({ ok: true });
  } catch (e) {
    console.error('[PUSH] suscribir:', e.message);
    res.status(500).json({ error: 'No se pudo activar los avisos' });
  }
});

router.delete('/suscribir', authMiddleware, async (req, res) => {
  try {
    await asegurar();
    const ep = req.body && req.body.endpoint;
    if (typeof ep !== 'string' || !ep) return res.status(400).json({ error: 'Falta el endpoint' });
    await db.query('DELETE FROM push_subs WHERE endpoint = $1 AND usuario_id = $2', [ep, req.user.id]);
    res.json({ ok: true });
  } catch (e) {
    console.error('[PUSH] desuscribir:', e.message);
    res.status(500).json({ error: 'No se pudo desactivar los avisos' });
  }
});

router.post('/probar', authMiddleware, async (req, res) => {
  try {
    await asegurar();
    const r = await db.query('SELECT endpoint, sub FROM push_subs WHERE usuario_id = $1', [req.user.id]);
    if (!r.rows.length) return res.status(400).json({ error: 'No hay avisos activos en este usuario' });
    const payload = JSON.stringify({ title: 'Avisos de turno', body: 'Prueba: los avisos funcionan.', tag: 'turno' });
    let enviados = 0, borradas = 0;
    for (const f of r.rows) {
      const s = await enviar(f, payload);
      if (s === 'ok') enviados++;
      else if (s === 'borrar') { await db.query('DELETE FROM push_subs WHERE endpoint = $1', [f.endpoint]); borradas++; }
    }
    if (!enviados) return res.status(502).json({ error: 'No se pudo enviar la prueba' });
    res.json({ enviados, borradas });
  } catch (e) {
    console.error('[PUSH] probar:', e.message);
    res.status(500).json({ error: 'No se pudo enviar la prueba' });
  }
});

// Lo llama pg_cron (sin sesión de usuario): exige x-cron-key
router.post('/recordar', async (req, res) => {
  try {
    await asegurar();
    if (!(await claveValida(req))) return res.status(401).json({ error: 'No autorizado' });
    const ahora = Date.now();
    const hoy = hoyBogota(ahora), manana = masUnDia(hoy);
    const subs = await db.query('SELECT usuario_id, endpoint, sub FROM push_subs');
    const porUsuario = new Map();
    for (const f of subs.rows) {
      if (!porUsuario.has(f.usuario_id)) porUsuario.set(f.usuario_id, []);
      porUsuario.get(f.usuario_id).push(f);
    }
    let enviados = 0, omitidos = 0, borradas = 0;
    for (const [uid, filas] of porUsuario) {
      const cfg = await db.query("SELECT valor FROM config_personal WHERE usuario_id = $1 AND clave = 'turnos_personal'", [uid]);
      const msg = cfg.rows.length ? mensajeManana(cfg.rows[0].valor, hoy, manana) : null;
      if (!msg) { omitidos++; continue; }
      const k = `${uid}|${manana}`;
      const claim = await db.query('INSERT INTO reminder_log (k) VALUES ($1) ON CONFLICT (k) DO NOTHING RETURNING k', [k]);
      if (!claim.rows.length) { omitidos++; continue; } // ya avisado
      const payload = JSON.stringify({ ...msg, tag: 'turno' });
      let ok = 0, hayError = false;
      for (const f of filas) {
        const s = await enviar(f, payload);
        if (s === 'ok') { ok++; enviados++; }
        else if (s === 'borrar') { await db.query('DELETE FROM push_subs WHERE endpoint = $1', [f.endpoint]); borradas++; }
        else hayError = true;
      }
      if (!ok && hayError) await db.query('DELETE FROM reminder_log WHERE k = $1', [k]); // permitir reintento
    }
    await db.query("DELETE FROM reminder_log WHERE at < now() - interval '7 days'");
    console.log(`[PUSH] recordatorios: enviados=${enviados} omitidos=${omitidos} borradas=${borradas}`);
    res.json({ enviados, omitidos, borradas });
  } catch (e) {
    console.error('[PUSH] recordar:', e.message);
    res.status(500).json({ error: 'No se pudieron enviar los avisos' });
  }
});

module.exports = router;
