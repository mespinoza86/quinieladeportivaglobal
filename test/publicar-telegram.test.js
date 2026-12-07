/*
 * La publicación en el grupo de Telegram (Entrada 145).
 *
 * ⚠️ Ninguna prueba sale a la red: el envío se inyecta, y lo que se comprueba
 * es QUÉ se manda, CUÁNDO, y que no se repita ni se pierda.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const usuarios = require('../src/usuarios');
const quinielasMod = require('../src/quinielas');
const jornadas = require('../src/jornadas');
const pronosticos = require('../src/pronosticos');
const oficiales = require('../src/oficiales');
const telegram = require('../src/telegram');
const publicar = require('../src/publicar-telegram');
const { normalizarMarcador } = require('../src/validacion');
const enMemoria = require('./postgres-en-memoria');

test.before(async () => { await enMemoria.levantar(); });
test.after(async () => { await db.cerrar(); });
test.beforeEach(async () => { await enMemoria.vaciar(); });

let n = 0;
async function quinielaNueva() {
  n += 1;
  const u = await usuarios.crear({
    username: `dueno${n}`, email: `dueno${n}@x.com`, password: 'contrasena-larga-1'
  });
  return quinielasMod.crear({ nombre: `Q-${n}`, propietarioId: u.id });
}

/* Los partidos son el 10 de diciembre a las 15:00 de Costa Rica = 21:00 UTC. */
const HORA = '2026-12-10 15:00';
const ANTES_DE_EMPEZAR = new Date('2026-12-10T20:55:00Z');
const YA_EMPEZO = new Date('2026-12-10T21:05:00Z');
const YA_TERMINO = new Date('2026-12-10T23:30:00Z');
/* El grupo se vinculó el 6 de diciembre. */
const VINCULADO = '2026-12-06T12:00:00.000Z';
/* Los pronósticos se mandaron con tiempo. */
const CON_TIEMPO = new Date('2026-12-08T12:00:00Z');

const partido = (equipo1, equipo2, apiDate = HORA) => ({
  equipo1, equipo2, logoEquipo1: '', logoEquipo2: '', comodin: false,
  apiFixtureId: null, apiLeagueId: null, apiDate, apiStatus: null
});

async function vincular(quinielaId, telegramConf = { chatId: '-100123', desde: VINCULADO }) {
  await db.consulta(
    `UPDATE quinielas SET configuracion = configuracion || jsonb_build_object('telegram', $2::jsonb) WHERE id = $1`,
    [quinielaId, JSON.stringify(telegramConf)]);
}

/** Un Telegram de mentira: guarda lo que se le manda y numera los mensajes. */
function telegramFalso({ falla = () => null } = {}) {
  const enviados = [];
  const fijados = [];
  let id = 100;
  return {
    enviados, fijados,
    enviar: async (chatId, html) => {
      const error = falla(chatId, html, enviados.length);
      if (error) return error;
      id += 1;
      enviados.push({ chatId, html, messageId: id });
      return { ok: true, messageId: id };
    },
    fijar: async (chatId, messageId) => { fijados.push({ chatId, messageId }); return { ok: true }; }
  };
}

async function pronostico(quinielaId, jugador, jornada, marcadores) {
  await pronosticos.guardar(quinielaId, { jugador, jornada, ahora: CON_TIEMPO, pronosticos: marcadores });
}

async function cargarOficiales(quinielaId, jornada, marcadores) {
  return oficiales.guardarManual(quinielaId, jornada, marcadores, normalizarMarcador);
}

/* ==================== Sin grupo, nada ==================== */

test('una quiniela sin grupo vinculado no publica nada', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B')]);
  await pronostico(q.id, 'ana', 'J1', [{ marcador1: 1, marcador2: 0 }]);

  const t = telegramFalso();
  const r = await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });

  assert.equal(r.quinielas, 0);
  assert.equal(t.enviados.length, 0);
});

test('⛔ un grupo vinculado SIN fecha de vinculación no publica: es el freno del alud', () => {
  assert.equal(publicar.grupoDe({ telegram: { chatId: '-1' } }), null);
  assert.equal(publicar.grupoDe({ telegram: { chatId: '-1', desde: 'ayer' } }), null);
  assert.ok(publicar.grupoDe({ telegram: { chatId: '-1', desde: VINCULADO } }));
});

/* ==================== 1. Pronósticos al empezar ==================== */

test('⛔ los pronósticos salen al EMPEZAR el partido, ni un minuto antes', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('Saprissa', 'Heredia')]);
  await pronostico(q.id, 'ana', 'J1', [{ marcador1: 2, marcador2: 1 }]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: ANTES_DE_EMPEZAR, ...t });
  assert.equal(t.enviados.length, 0, 'antes de empezar, los pronósticos son secretos');

  await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });
  assert.equal(t.enviados.length, 1);
  assert.match(t.enviados[0].html, /Saprissa vs Heredia/);
  assert.match(t.enviados[0].html, /ana\s+2 - 1/);
  /* El dueño es miembro y no pronosticó: sale, y no como un cero. */
  assert.match(t.enviados[0].html, /dueno\d+\s+sin pronóstico/);
});

test('⛔ cada partido se publica UNA vez, aunque el trabajo corra cada minuto', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B')]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });
  await publicar.publicarDeTodas({ ahora: new Date(YA_EMPEZO.getTime() + 60000), ...t });
  await publicar.publicarDeTodas({ ahora: new Date(YA_EMPEZO.getTime() + 120000), ...t });

  assert.equal(t.enviados.length, 1);
});

test('los partidos que empiezan a la misma hora van en UN mensaje', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [
    partido('A', 'B'), partido('C', 'D'), partido('E', 'F', '2026-12-10 18:00')
  ]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });

  assert.equal(t.enviados.length, 1);
  assert.match(t.enviados[0].html, /A vs B/);
  assert.match(t.enviados[0].html, /C vs D/);
  assert.doesNotMatch(t.enviados[0].html, /E vs F/, 'el de las 18:00 todavía no empezó');
});

test('⛔ lo que empezó ANTES de vincular el grupo no se publica nunca', async () => {
  /*
   * Las marcas de la migración 018 nacen vacías para toda la temporada. Sin el
   * corte por `desde`, el primer minuto publicaría tres meses de resultados.
   */
  const q = await quinielaNueva();
  await vincular(q.id, { chatId: '-100123', desde: '2026-12-10T22:00:00.000Z' });   // vinculado a las 16:00
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B'), partido('C', 'D')]);
  await cargarOficiales(q.id, 'J1', [{ marcador1: 1, marcador2: 0 }, { marcador1: 2, marcador2: 2 }]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_TERMINO, ...t });

  assert.equal(t.enviados.length, 0, 'ni pronósticos, ni finales, ni cierre');
});

/* ==================== 2. Finales con la tabla provisional ==================== */

test('al terminar un partido: su marcador y la tabla PROVISIONAL de la jornada', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B'), partido('C', 'D', '2026-12-11 15:00')]);
  await pronostico(q.id, 'ana', 'J1', [{ marcador1: 1, marcador2: 0 }, { marcador1: 0, marcador2: 0 }]);
  await pronostico(q.id, 'beto', 'J1', [{ marcador1: 0, marcador2: 2 }, { marcador1: 0, marcador2: 0 }]);
  await cargarOficiales(q.id, 'J1', [{ marcador1: 1, marcador2: 0 }, {}]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_TERMINO, ...t });

  const final = t.enviados.find(m => /Final/.test(m.html));
  assert.ok(final, 'tiene que salir el final');
  assert.match(final.html, /A <b>1 - 0<\/b> B/);
  assert.match(final.html, /Tabla de J1 \(provisional\)/);
  assert.match(final.html, /1\. ana\s+\d+/, 'ana acertó: va primera');
  assert.doesNotMatch(final.html, /C .*D/, 'el partido que no se jugó no sale como final');
  assert.equal(t.fijados.length, 0, 'una tabla provisional no se fija');

  /* Y no se repite. */
  const antes = t.enviados.length;
  await publicar.publicarDeTodas({ ahora: new Date(YA_TERMINO.getTime() + 60000), ...t });
  assert.equal(t.enviados.length, antes);
});

test('un partido terminado sin marcador se anuncia como tal, no como «null - null»', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B'), partido('C', 'D', '2026-12-11 15:00')]);
  await cargarOficiales(q.id, 'J1', [{ final: true }, {}]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_TERMINO, ...t });

  const final = t.enviados.find(m => /Final/.test(m.html));
  assert.ok(final);
  assert.match(final.html, /sin marcador/);
  assert.doesNotMatch(final.html, /null|undefined/);
});

/* ==================== 3. El cierre ==================== */

test('⛔ al cerrar la jornada: final, y DESPUÉS las dos tablas, fijadas', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B')]);
  await pronostico(q.id, 'ana', 'J1', [{ marcador1: 1, marcador2: 0 }]);
  await cargarOficiales(q.id, 'J1', [{ marcador1: 1, marcador2: 0 }]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_TERMINO, ...t });

  const i = tipo => t.enviados.findIndex(m => tipo.test(m.html));
  const pron = i(/pronósticos de todos/);
  const fin = i(/🏁/);
  const cierre = i(/Cierre de J1/);

  assert.ok(pron >= 0 && fin > pron && cierre > fin,
    `el orden tiene que ser pronósticos → final → cierre (salió ${pron}, ${fin}, ${cierre})`);

  /* La tabla no va dos veces seguidas: el final remite al cierre. */
  assert.doesNotMatch(t.enviados[fin].html, /provisional/);

  const html = t.enviados[cierre].html;
  assert.match(html, /Tabla de J1/);
  assert.match(html, /Tabla general/);
  assert.doesNotMatch(html, /provisional/);

  assert.deepEqual(t.fijados, [{ chatId: '-100123', messageId: t.enviados[cierre].messageId }]);

  /* Una sola vez. */
  const antes = t.enviados.length;
  await publicar.publicarDeTodas({ ahora: new Date(YA_TERMINO.getTime() + 60000), ...t });
  assert.equal(t.enviados.length, antes);
  assert.equal(t.fijados.length, 1);
});

test('una jornada sin terminar no publica cierre', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B'), partido('C', 'D')]);
  await cargarOficiales(q.id, 'J1', [{ marcador1: 1, marcador2: 0 }, {}]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_TERMINO, ...t });

  assert.equal(t.enviados.filter(m => /Cierre/.test(m.html)).length, 0);
});

/* ==================== Fallos ==================== */

test('⛔ si Telegram falla, NO se marca: sale en la pasada siguiente', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B')]);

  let caido = true;
  const t = telegramFalso({ falla: () => (caido ? { ok: false, motivo: '502 Bad Gateway' } : null) });
  const errores = console.error;
  console.error = () => {};
  try {
    await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });
  } finally {
    console.error = errores;
  }
  assert.equal(t.enviados.length, 0);

  caido = false;
  await publicar.publicarDeTodas({ ahora: new Date(YA_EMPEZO.getTime() + 60000), ...t });
  assert.equal(t.enviados.length, 1, 'el mensaje que falló tiene que salir ahora');
});

test('⛔ si el grupo cambió de identificador, se guarda el nuevo y se reintenta', async () => {
  /*
   * Pasa al CERRAR el grupo: Telegram lo convierte en supergrupo y cambia su
   * número. Sin esto, el día que Marco quitó el permiso de escribir, el grupo
   * se habría quedado sin resultados para siempre.
   */
  const q = await quinielaNueva();
  await vincular(q.id, { chatId: '-555', desde: VINCULADO });
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B')]);

  const t = telegramFalso({
    falla: chatId => (chatId === '-555' ? { ok: false, motivo: '400 migrated', migrarA: '-100999' } : null)
  });
  const log = console.log;
  console.log = () => {};
  try {
    await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });
  } finally {
    console.log = log;
  }

  assert.equal(t.enviados.length, 1);
  assert.equal(t.enviados[0].chatId, '-100999');

  const { rows: [fila] } = await db.consulta('SELECT configuracion FROM quinielas WHERE id = $1', [q.id]);
  assert.equal(fila.configuracion.telegram.chatId, '-100999');
  assert.equal(fila.configuracion.telegram.desde, VINCULADO, 'la fecha de vinculación no se toca');
});

/* ==================== El formato ==================== */

test('⛔ los nombres se escapan: un «<» no puede romper el mensaje', async () => {
  const q = await quinielaNueva();
  await vincular(q.id);
  await jornadas.guardar(q.id, 'J1', [partido('A<b>', 'B & C')]);
  await pronostico(q.id, 'x<y', 'J1', [{ marcador1: 1, marcador2: 0 }]);

  const t = telegramFalso();
  await publicar.publicarDeTodas({ ahora: YA_EMPEZO, ...t });

  const html = t.enviados[0].html;
  assert.match(html, /A&lt;b&gt; vs B &amp; C/);
  assert.match(html, /x&lt;y/);
  assert.doesNotMatch(html, /A<b>/);
});

test('partirEnMensajes junta bloques sin pasarse y nunca corta uno', () => {
  const b = n => 'x'.repeat(n);
  assert.deepEqual(telegram.partirEnMensajes([b(10), b(10)], 30).length, 1);
  const tres = telegram.partirEnMensajes([b(20), b(20), b(20)], 30);
  assert.equal(tres.length, 3);
  assert.ok(tres.every(m => m === b(20)), 'ningún bloque partido');
  /* Un bloque que no cabe solo se manda entero: mejor un error visible que media tabla. */
  assert.deepEqual(telegram.partirEnMensajes([b(50)], 30), [b(50)]);
  assert.deepEqual(telegram.partirEnMensajes(['', null, b(5)], 30), [b(5)]);
});

test('la tabla general se ordena por total y comparte puesto en el empate', () => {
  const filas = publicar.filasGenerales({
    beto: { total: 10 }, ana: { total: 12 }, carla: { total: 10 }, dani: { total: 3 }
  });
  assert.deepEqual(filas.map(f => [f.puesto, f.jugador, f.puntos]),
    [[1, 'ana', 12], [2, 'beto', 10], [2, 'carla', 10], [4, 'dani', 3]]);
});

/* ==================== El token ==================== */

test('⛔ el token del bot no sale nunca en un error', async () => {
  const original = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '123456:SECRETO-de-prueba';
  telegram.usarFuente(async () => ({
    ok: false, error_code: 0,
    description: 'request to https://api.telegram.org/bot123456:SECRETO-de-prueba/sendMessage failed'
  }));
  try {
    const r = await telegram.enviar('-1', 'hola');
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.motivo, /SECRETO/);
    assert.match(r.motivo, /‹token›/);

    const f = await telegram.fijar('-1', 5);
    assert.doesNotMatch(f.motivo, /SECRETO/);
  } finally {
    telegram.usarFuente(null);
    if (original === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = original;
  }
});

test('enviar devuelve el nuevo identificador cuando Telegram dice que el grupo migró', async () => {
  telegram.usarFuente(async () => ({
    ok: false, error_code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat',
    parameters: { migrate_to_chat_id: -100777 }
  }));
  try {
    const r = await telegram.enviar('-5', 'hola');
    assert.equal(r.migrarA, '-100777');
  } finally {
    telegram.usarFuente(null);
  }
});
