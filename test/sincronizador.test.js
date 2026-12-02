/*
 * Sincronizador, caché de partidos y cerrojo (tajada 6 de la migración).
 *
 * Lo que se prueba con especial cuidado, porque es donde está el dinero —la
 * cuota del proveedor— y donde estaban C-01, C-02 y C-05:
 *
 *   - **Dos quinielas que siguen el mismo partido lo consultan UNA vez.**
 *   - **La ventana evita preguntar por lo que no ha cambiado**, y un partido
 *     terminado no se vuelve a consultar jamás.
 *   - **El cerrojo sólo lo tiene uno**, caduca solo, y sólo lo suelta su dueño.
 *   - **Un error del proveedor no borra un marcador bueno.**
 *   - **El censo no cruza quinielas** aunque compartan nombre de jornada.
 *
 * ⚠️ Ni una sola prueba de aquí sale a la red: `consultar` es un argumento.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../src/db');
const usuarios = require('../src/usuarios');
const quinielasMod = require('../src/quinielas');
const jornadas = require('../src/jornadas');
const fixtures = require('../src/fixtures');
const cerrojos = require('../src/cerrojos');
const sinc = require('../src/sincronizador');
const avisoHora = require('../src/aviso-hora');
const oficiales = require('../src/oficiales');
const pronosticos = require('../src/pronosticos');
const ranking = require('../src/ranking');
const eventos = require('../src/eventos');
const enMemoria = require('./postgres-en-memoria');

test.before(async () => { await enMemoria.levantar(); });
test.after(async () => { await db.cerrar(); });
test.beforeEach(async () => { await enMemoria.vaciar(); sinc.reiniciarMetricas(); });

const PUNTUACION = quinielasMod.PUNTUACION_POR_DEFECTO;

let n = 0;
async function quinielaNueva() {
  n += 1;
  const u = await usuarios.crear({
    username: `u${n}`, email: `u${n}@x.com`, password: 'contrasena-larga-1'
  });
  return quinielasMod.crear({ nombre: `Q-${n}`, propietarioId: u.id });
}

const partido = (equipo1, equipo2, extra = {}) => ({
  equipo1, equipo2, logoEquipo1: '', logoEquipo2: '', comodin: false,
  apiFixtureId: null, apiLeagueId: null, apiDate: '2026-09-01 15:00', apiStatus: null,
  ...extra
});

/** Un evento del proveedor, con la forma que devuelve APIFootball. */
const eventoDe = ({ local = 'A', visitante = 'B', m1 = 1, m2 = 0, estado = 'Finished' } = {}) => ({
  match_hometeam_name: local,
  match_awayteam_name: visitante,
  match_hometeam_score: String(m1),
  match_awayteam_score: String(m2),
  match_hometeam_ft_score: String(m1),
  match_awayteam_ft_score: String(m2),
  match_status: estado
});

const descriptor = (clave, extra = {}) => ({
  clave, apiFixtureId: clave, apiDate: '2026-09-01 15:00',
  busqueda: { fecha: '2026-09-01', ligaId: '', equipo1: 'A', equipo2: 'B' },
  ...extra
});

/* ==================== La identidad compartida ==================== */

test('un partido con id del proveedor se identifica por ese id', () => {
  assert.equal(fixtures.claveDeFixture({ apiFixtureId: '12345' }), '12345');
  assert.equal(fixtures.claveDeFixture({ api_fixture_id: '12345' }), '12345',
    'las dos formas del nombre, porque la fila viene de PostgreSQL');
});

test('sin id del proveedor, la fecha y los equipos son la identidad', () => {
  const clave = fixtures.claveDeFixture({
    apiDate: '2026-09-01 15:00', equipo1: 'Sapríssa F.C.', equipo2: 'Alajuelense'
  });
  assert.equal(clave, 'sin-id:2026-09-01:saprissa fc|alajuelense');
});

test('un partido sin fecha ni equipos no tiene clave, y no se sigue', () => {
  assert.equal(fixtures.claveDeFixture({ equipo1: 'A' }), null);
  assert.equal(fixtures.claveDeFixture({}), null);
});

/* ==================== La ventana ==================== */

test('un partido terminado no se vuelve a consultar nunca', () => {
  assert.equal(fixtures.calcularProximaConsulta('TC', '2026-09-01 15:00'), null);
});

test('un partido en vivo se consulta cada minuto', () => {
  const ahora = new Date('2026-09-01T21:20:00Z');
  const proxima = fixtures.calcularProximaConsulta('LIVE', '2026-09-01 15:00', ahora);
  assert.equal(proxima.getTime() - ahora.getTime(), fixtures.VENTANAS_MS.enVivo);
});

test('la próxima consulta nunca se pospone más allá del pitido inicial', () => {
  /*
   * Un partido que empieza en tres horas cae en la ventana "lejano" de seis.
   * Sin el tope se consultaría por primera vez tres horas DESPUÉS de empezar.
   */
  const ahora = new Date('2026-09-01T18:00:00Z');          // faltan 3 h
  const proxima = fixtures.calcularProximaConsulta('PROGRAMADO', '2026-09-01 15:00', ahora);

  assert.equal(proxima.toISOString(), '2026-09-01T21:00:00.000Z',
    'debe caer justo en el inicio, no seis horas después');
});

test('un error acorta la espera en vez de alargarla', () => {
  const ahora = new Date('2026-08-01T00:00:00Z');
  const conError = fixtures.calcularProximaConsulta('PROGRAMADO', '2026-09-01 15:00', ahora, true);
  const sinError = fixtures.calcularProximaConsulta('PROGRAMADO', '2026-09-01 15:00', ahora, false);

  assert.ok(conError < sinError, 'ante un fallo se reintenta antes, no después');
});

test('tocaConsultar respeta la ventana, el estado y el forzado', () => {
  const ahora = new Date('2026-09-01T12:00:00Z');
  const futuro = { estado: 'PROGRAMADO', proximaConsulta: new Date('2026-09-01T18:00:00Z') };
  const vencido = { estado: 'PROGRAMADO', proximaConsulta: new Date('2026-09-01T06:00:00Z') };

  assert.equal(fixtures.tocaConsultar(null, ahora), true, 'nunca visto: se consulta');
  assert.equal(fixtures.tocaConsultar(futuro, ahora), false);
  assert.equal(fixtures.tocaConsultar(vencido, ahora), true);
  assert.equal(fixtures.tocaConsultar({ estado: 'TC' }, ahora), false);
  assert.equal(fixtures.tocaConsultar(futuro, ahora, true), true, 'forzar se salta la ventana');
});

/* ==================== La caché ==================== */

test('guardar un evento deja el fixture consultable, con su estado', async () => {
  const d = descriptor('fx1');
  const hubo = await fixtures.guardar(d, { evento: eventoDe({ estado: 'Finished' }) });

  assert.equal(hubo, true);

  const cache = await fixtures.porClaves(['fx1']);
  assert.equal(cache.get('fx1').estado, 'TC');
  assert.equal(cache.get('fx1').proximaConsulta, null, 'terminado: no se pregunta más');
});

test('⛔ decidir si toca consultar NO se trae los JSON del proveedor', async () => {
  /*
   * Es el arreglo de la Entrada 090, y lo que vigila no es una comodidad: el
   * ciclo corre cada 60 segundos y pedía estas mismas filas con `SELECT *`,
   * que arrastra `evento` y `busqueda` —las respuestas crudas del API, ~3 KB
   * por partido— para mirar dos campos.
   *
   * Medido contra la base de verdad con 64 partidos: 539 KB por ciclo, **22 GB
   * al mes**. Agotó la cuota de transferencia de Neon y dejó la base a punto
   * de suspenderse.
   *
   * ⚠️ QUÉ CUBRE ESTA PRUEBA Y QUÉ NO, porque no es obvio.
   *
   * Cubre el CONTRATO: que quien llama recibe lo justo, y que con eso decide
   * igual que con la fila entera. Si alguien vuelve a `porClaves` «porque ya
   * existe», esto se pone rojo.
   *
   * ⛔ NO cubre los BYTES. El objeto que se devuelve se arma campo a campo, así
   * que añadir `evento` al `SELECT` dejaría esta prueba en verde mientras
   * vuelven a viajar 22 GB al mes. Se comprobó rompiéndolo a propósito. De eso
   * se encarga el centinela «el ciclo de cada minuto no arrastra los JSON
   * crudos del proveedor», en `architecture.test.js`, que sí mira el SQL.
   *
   * Hacen falta las dos: una vigila lo que se recibe, la otra lo que cuesta.
   */
  const d = descriptor('fx1');
  await fixtures.guardar(d, { evento: eventoDe({ m1: 2, m2: 1, estado: 'Finished' }) });

  const ligero = (await fixtures.paraDecidirConsulta(['fx1'])).get('fx1');

  assert.ok(ligero, 'tiene que encontrar el fixture');
  assert.equal('evento' in ligero, false, 'el evento crudo NO puede viajar en cada ciclo');
  assert.equal('busqueda' in ligero, false, 'la búsqueda cruda, tampoco');

  /* Y lo que sí necesita quien lo usa, está: `tocaConsultar` y `guardar`. */
  assert.equal(ligero.estado, 'TC');
  assert.equal(ligero.proximaConsulta, null);
  assert.equal(ligero.fallosConsecutivos, 0);

  /*
   * La prueba de que basta: con lo que devuelve, `tocaConsultar` decide igual
   * que con la fila entera.
   */
  const completo = (await fixtures.porClaves(['fx1'])).get('fx1');
  assert.equal(
    fixtures.tocaConsultar(ligero),
    fixtures.tocaConsultar(completo),
    'la versión ligera tiene que decidir lo mismo que la completa');
});

test('⛔ y el contador de fallos sobrevive a la versión ligera', async () => {
  /*
   * `guardar` usa `previo.fallosConsecutivos` para ir sumando los errores de
   * red. Si la consulta ligera se dejara ese campo fuera, el contador volvería
   * a cero en cada intento y **el abandono por fallos no llegaría nunca**: se
   * seguiría gastando cuota del proveedor contra un partido roto, para siempre.
   */
  const d = descriptor('fx1');
  await fixtures.guardar(d, { evento: null, error: 'ECONNRESET' });

  const previo = (await fixtures.paraDecidirConsulta(['fx1'])).get('fx1');
  assert.equal(previo.fallosConsecutivos, 1);

  await fixtures.guardar(d, { evento: null, error: 'ECONNRESET', previo });

  const despues = (await fixtures.paraDecidirConsulta(['fx1'])).get('fx1');
  assert.equal(despues.fallosConsecutivos, 2, 'los fallos siguen sumando');
});

test('un error del proveedor NO borra el marcador que ya se tenía', async () => {
  const d = descriptor('fx1');
  await fixtures.guardar(d, { evento: eventoDe({ m1: 3, m2: 2, estado: '70' }) });

  const previo = (await fixtures.porClaves(['fx1'])).get('fx1');
  await fixtures.guardar(d, { evento: null, error: 'ECONNRESET', previo });

  const despues = (await fixtures.porClaves(['fx1'])).get('fx1');
  assert.equal(despues.evento.match_hometeam_score, '3', 'el marcador bueno sobrevive al fallo de red');
  assert.equal(despues.estado, 'LIVE', 'y el estado también: se conserva el último que se supo');
  assert.equal(despues.fallosConsecutivos, 1);
  assert.equal(despues.ultimoError, 'ECONNRESET');
});

test('un acierto después de un fallo pone el contador de fallos a cero', async () => {
  const d = descriptor('fx1');
  await fixtures.guardar(d, { evento: null, error: 'timeout' });

  const previo = (await fixtures.porClaves(['fx1'])).get('fx1');
  await fixtures.guardar(d, { evento: eventoDe(), previo });

  assert.equal((await fixtures.porClaves(['fx1'])).get('fx1').fallosConsecutivos, 0);
});

/* ==================== El cerrojo ==================== */

test('el cerrojo lo toma uno solo', async () => {
  const ahora = new Date('2026-09-01T12:00:00Z');

  assert.equal(await cerrojos.tomar('prueba', 60_000, ahora, 'A'), true);
  assert.equal(await cerrojos.tomar('prueba', 60_000, ahora, 'B'), false,
    'mientras el de A siga vivo, B no lo consigue');
});

test('el cerrojo caduca solo: un proceso muerto no lo bloquea para siempre', async () => {
  const ahora = new Date('2026-09-01T12:00:00Z');
  const masTarde = new Date('2026-09-01T12:02:00Z');

  await cerrojos.tomar('prueba', 60_000, ahora, 'A');   // caduca al minuto
  assert.equal(await cerrojos.tomar('prueba', 60_000, masTarde, 'B'), true);
});

test('sólo lo suelta su dueño', async () => {
  const ahora = new Date('2026-09-01T12:00:00Z');
  await cerrojos.tomar('prueba', 60_000, ahora, 'A');

  assert.equal(await cerrojos.soltar('prueba', 'B'), false, 'B no puede soltar lo de A');
  assert.equal(await cerrojos.tomar('prueba', 60_000, ahora, 'B'), false);

  assert.equal(await cerrojos.soltar('prueba', 'A'), true);
  assert.equal(await cerrojos.tomar('prueba', 60_000, ahora, 'B'), true);
});

test('un ciclo abandonado que termina tarde no le quita el cerrojo al siguiente', async () => {
  const ahora = new Date('2026-09-01T12:00:00Z');
  const masTarde = new Date('2026-09-01T12:10:00Z');

  await cerrojos.tomar('prueba', 60_000, ahora, 'proc#1');       // ciclo 1, se abandona
  await cerrojos.tomar('prueba', 60_000, masTarde, 'proc#2');    // ciclo 2, mismo proceso

  // El ciclo 1 termina por fin y suelta. No debe llevarse el cerrojo del 2.
  await cerrojos.soltar('prueba', 'proc#1');

  assert.equal(await cerrojos.tomar('prueba', 60_000, masTarde, 'otro'), false,
    'el cerrojo sigue siendo del ciclo 2');
});

/* ==================== El censo y la deduplicación ==================== */

test('dos quinielas con el mismo partido lo consultan UNA vez', async () => {
  const a = await quinielaNueva();
  const b = await quinielaNueva();

  for (const q of [a, b]) {
    await jornadas.guardar(q.id, 'J1', [
      partido('A', 'B', { apiFixtureId: '111' }),
      partido('C', 'D', { apiFixtureId: '222' })
    ]);
  }

  const { catalogo, partidosSeguidos, trabajo } = await sinc.censar();

  assert.equal(partidosSeguidos, 4, 'cuatro partidos entre las dos quinielas');
  assert.equal(catalogo.size, 2, 'pero sólo dos partidos distintos que consultar');
  assert.equal(trabajo.length, 2, 'una entrada de trabajo por jornada y quiniela');
});

test('el censo no mezcla las jornadas de dos quinielas con el mismo nombre', async () => {
  const a = await quinielaNueva();
  const b = await quinielaNueva();

  await jornadas.guardar(a.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);
  await jornadas.guardar(b.id, 'J1', [partido('C', 'D', { apiFixtureId: '222' })]);

  const { trabajo } = await sinc.censar();

  const deA = trabajo.find(t => t.quinielaId === a.id);
  const deB = trabajo.find(t => t.quinielaId === b.id);

  assert.deepEqual(deA.claves, ['111']);
  assert.deepEqual(deB.claves, ['222'], 'es C-02: mismo nombre, datos distintos');
});

test('una quiniela archivada no gasta cuota', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);
  await quinielasMod.cambiarEstado(q.id, 'archivada');

  const { catalogo, quinielas } = await sinc.censar();

  assert.equal(quinielas.length, 0);
  assert.equal(catalogo.size, 0);
});

/* ==================== El refresco ==================== */

test('sólo se consulta lo que ya venció, y se cuenta lo evitado', async () => {
  const ahora = new Date('2026-09-01T12:00:00Z');

  await fixtures.guardar(descriptor('fx1'), { evento: eventoDe({ estado: 'Finished' }), ahora });

  const catalogo = new Map([['fx1', descriptor('fx1')], ['fx2', descriptor('fx2')]]);

  const consultadas = [];
  const refrescadas = await sinc.refrescarPendientes(catalogo, {
    ahora,
    consultar: async d => { consultadas.push(d.clave); return eventoDe(); }
  });

  assert.deepEqual(consultadas, ['fx2'], 'fx1 está terminado: no se le pregunta');
  assert.deepEqual([...refrescadas], ['fx2']);
  assert.equal(sinc.metricas.consultasEvitadasPorVentana, 1);
});

test('un fallo del proveedor no tumba el refresco de los demás', async () => {
  const catalogo = new Map([['fx1', descriptor('fx1')], ['fx2', descriptor('fx2')]]);

  const refrescadas = await sinc.refrescarPendientes(catalogo, {
    consultar: async d => {
      if (d.clave === 'fx1') throw new Error('el proveedor devolvió 500');
      return eventoDe();
    }
  });

  assert.deepEqual([...refrescadas], ['fx2']);
  assert.equal(sinc.metricas.erroresApi, 1);
  assert.equal((await fixtures.porClaves(['fx1'])).get('fx1').ultimoError, 'el proveedor devolvió 500');
});

/* ==================== El ciclo entero ==================== */

test('un ciclo completo escribe los resultados oficiales y mueve los puntos', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);
  await pronosticos.guardar(q.id, {
    jugador: 'ana', jornada: 'J1', pronosticos: [{ marcador1: 2, marcador2: 1 }],
    ahora: new Date('2026-01-01')
  });

  const r = await sinc.ejecutarCiclo({
    consultar: async () => eventoDe({ m1: 2, m2: 1, estado: 'Finished' }),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  assert.equal(r.omitido, false);
  assert.equal(r.fixturesUnicos, 1);
  assert.equal(r.jornadasReescritas, 1);

  const { clasificacion, estado } = await ranking.clasificacionDeJornada(q.id, 'J1', { puntuacionActual: PUNTUACION });
  assert.equal(estado, 'confirmada', 'el partido terminó: la jornada se congela');
  assert.equal(clasificacion.find(f => f.jugador === 'ana').puntos, 5);
});

test('el proveedor que da local y visitante al revés no invierte el marcador', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);
  await pronosticos.guardar(q.id, {
    jugador: 'ana', jornada: 'J1', pronosticos: [{ marcador1: 0, marcador2: 3 }],
    ahora: new Date('2026-01-01')
  });

  // El proveedor devuelve B como local: su 3-0 es el 0-3 de la jornada.
  await sinc.ejecutarCiclo({
    consultar: async () => eventoDe({ local: 'B', visitante: 'A', m1: 3, m2: 0, estado: 'Finished' }),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const { clasificacion } = await ranking.clasificacionDeJornada(q.id, 'J1', { puntuacionActual: PUNTUACION });
  assert.equal(clasificacion.find(f => f.jugador === 'ana').puntos, 5,
    'sin voltear, un 0-3 acertado contaría como fallo');
});

test('un ciclo sin datos nuevos no reescribe ninguna jornada', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoDe({ estado: 'Finished' }),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const segundo = await sinc.ejecutarCiclo({
    consultar: async () => { throw new Error('no debería preguntarse'); },
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  assert.equal(segundo.jornadasReescritas, 0);
  assert.equal(segundo.fixturesRefrescados, 0);
});

test('el minuto en vivo llega a la pantalla pero no rehace la clasificación', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoDe({ m1: 0, m2: 0, estado: '31' }),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const antes = sinc.metricas.syncsSinCambioDePuntos;

  // Mismo 0-0, otro minuto: cambia lo que se ve, no lo que se puntúa.
  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');
  await fixtures.guardar(descriptor('111'), { evento: eventoDe({ m1: 0, m2: 0, estado: '75' }) });
  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  assert.ok(sinc.metricas.syncsSinCambioDePuntos > antes,
    'invalidar la tabla cada minuto es el peor momento para recalcularla');

  const { partidos } = await oficiales.deJornada(q.id, 'J1');
  assert.equal(partidos[0].minuto, '75', 'y aun así el minuto nuevo sí se guardó');
});

test('una carga manual bloqueada no la pisa el proveedor', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);

  /*
   * ⚠️ `final: true` desde el 25 de agosto. Antes CUALQUIER carga manual
   * congelaba el partido, y por eso esta prueba no lo declaraba; ahora hace
   * falta decir que el partido terminó, porque guardar un marcador de un
   * partido que aún no se ha jugado **no debe** dejar al proveedor sin poder
   * actualizarlo.
   *
   * La intención de la prueba no cambia: lo que el administrador fija, se
   * respeta. Lo que cambió es cómo se fija.
   */
  const { normalizarMarcador } = require('../src/validacion');
  await oficiales.guardarManual(
    q.id, 'J1', [{ marcador1: 4, marcador2: 4, final: true }], normalizarMarcador);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoDe({ m1: 1, m2: 0, estado: 'Finished' }),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const { partidos } = await oficiales.deJornada(q.id, 'J1');
  assert.deepEqual([partidos[0].marcador1, partidos[0].marcador2], [4, 4],
    'el administrador miró el partido: es la última palabra');
});

test('el ciclo se salta si otra instancia tiene el cerrojo', async () => {
  const ahora = new Date('2026-09-01T12:00:00Z');
  await cerrojos.tomar(sinc.CERROJO_SYNC, 5 * 60_000, ahora, 'otra-instancia');

  const r = await sinc.ejecutarCiclo({
    ahora,
    consultar: async () => { throw new Error('no debería llegar aquí'); },
    reescribirJornada: async () => {}
  });

  assert.equal(r.omitido, true);
  assert.equal(sinc.metricas.ciclosOmitidosPorCerrojo, 1);
});

test('el ciclo suelta el cerrojo aunque falle por el camino', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: '111' })]);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoDe(),
    reescribirJornada: async () => { throw new Error('reventó al reescribir'); }
  });

  const estado = await cerrojos.estado(sinc.CERROJO_SYNC);
  assert.ok(new Date(estado.expira_en) <= new Date(0),
    'sin esto, un fallo dejaría la sincronización parada cinco minutos');
});

/* ==================== El vigilante ==================== */

test('el vigilante devuelve el control cuando una promesa no termina', async () => {
  const nuncaTermina = new Promise(() => {});

  await assert.rejects(
    () => sinc.conVigilante(nuncaTermina, 20, 'se acabó el tiempo'),
    error => error.esTiempoAgotado === true && /se acabó el tiempo/.test(error.message));
});

test('el limitador no lanza más tareas a la vez de las permitidas', async () => {
  let simultaneas = 0;
  let maximo = 0;

  await sinc.conLimiteDeConcurrencia([1, 2, 3, 4, 5, 6, 7, 8], 3, async () => {
    simultaneas += 1;
    maximo = Math.max(maximo, simultaneas);
    await new Promise(r => setTimeout(r, 5));
    simultaneas -= 1;
  });

  assert.equal(maximo, 3, 'sin tope, ocho peticiones a la vez contra el proveedor');
});


/* ============ El partido que todavía no tiene marcador ============ */

/*
 * ⛔ EL CASO QUE FALTABA, Y QUE ROMPIÓ PRODUCCIÓN.
 *
 * Todas las pruebas de arriba construyen eventos CON marcador (`m1 = 1, m2 = 0`
 * por defecto). Un partido programado —el estado normal de cualquier partido
 * antes de jugarse— llega del proveedor con los marcadores vacíos, y eso no se
 * probaba en ningún sitio.
 *
 * En Mongo daba igual: el campo aceptaba `''`. En PostgreSQL `marcador1` es
 * `integer` y la cadena vacía la rechaza:
 *
 *     invalid input syntax for type integer: ""
 *
 * El error tumbaba la reescritura de la jornada entera, así que los resultados
 * oficiales se quedaban congelados y el registro repetía lo mismo cada minuto.
 */

const eventoSinMarcador = ({ local = 'A', visitante = 'B' } = {}) => ({
  match_hometeam_name: local,
  match_awayteam_name: visitante,
  match_hometeam_score: '',
  match_awayteam_score: '',
  match_hometeam_ft_score: '',
  match_awayteam_ft_score: '',
  match_status: '',
  goalscorer: []
});

test('⛔ un partido sin marcador da null, no cadena vacía', () => {
  const evento = eventoSinMarcador();
  const estado = eventos.obtenerEstadoPartido(evento, { apiStatus: '' });
  const marcador = eventos.obtenerMarcador90Minutos(evento, estado);

  assert.equal(marcador.marcador1, null, 'una cadena vacía no cabe en una columna integer');
  assert.equal(marcador.marcador2, null);

  // Y el 0 sigue siendo un marcador de verdad, no «vacío».
  const cero = eventos.obtenerMarcador90Minutos({
    ...evento, match_hometeam_ft_score: '0', match_awayteam_ft_score: '0'
  }, estado);

  assert.equal(cero.marcador1, 0, 'un 0-0 es un marcador, no la ausencia de uno');
  assert.equal(cero.marcador2, 0);
});

test('⛔ sincronizar una jornada con partidos aún sin jugar no revienta', async () => {
  const q = await quinielaNueva();

  await jornadas.guardar(q.id, 'J1', [
    partido('A', 'B', { apiFixtureId: 'f-jugado' }),
    partido('C', 'D', { apiFixtureId: 'f-porjugar' })
  ]);

  await fixtures.guardar(descriptor('f-jugado'), { evento: eventoDe({ local: 'A', visitante: 'B', m1: 2, m2: 1 }) });
  await fixtures.guardar(descriptor('f-porjugar'), { evento: eventoSinMarcador({ local: 'C', visitante: 'D' }) });

  const r = await sinc.reescribirJornadaDesdeCache(q.id, "J1");

  assert.equal(r.ok, true, 'la jornada entera no puede caerse por un partido sin marcador');

  const doc = await oficiales.deJornada(q.id, 'J1');

  /*
   * ⛔ Lo que de verdad importa: el partido JUGADO se guardó. Antes, el fallo
   * del segundo impedía escribir el primero, y por eso «los resultados no se
   * actualizan».
   */
  const jugado = doc.partidos.find(p => p.equipo1 === 'A');
  assert.equal(jugado.marcador1, 2, 'el partido con resultado tiene que guardarse igual');
  assert.equal(jugado.marcador2, 1);

  const porJugar = doc.partidos.find(p => p.equipo1 === 'C');
  assert.equal(porJugar.marcador1, null, 'y el que no se ha jugado queda en nulo');
});

test('⚠️ escribir informa de los partidos que fallaron, y guarda los demás', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B'), partido('C', 'D')]);

  const r = await db.enQuiniela(q.id, async c => {
    const jornadaId = await pronosticos.jornadaIdDe(c, 'J1');
    const lista = await pronosticos.partidosDe(c, jornadaId);
    const contenedor = await oficiales.asegurarContenedor(c, q.id, jornadaId);

    return oficiales.escribir(c, q.id, contenedor, [
      { partidoId: lista[0].id, marcador1: 3, marcador2: 1, estado: 'TC' },
      // Un partido que no existe: la clave ajena lo rechaza.
      { partidoId: '00000000-0000-0000-0000-000000000000', marcador1: 1, marcador2: 1 },
      { partidoId: lista[1].id, marcador1: 0, marcador2: 0, estado: 'TC' }
    ]);
  });

  /*
   * ⛔ Los dos buenos se guardan aunque el del medio falle. Esto sólo funciona
   * con SAVEPOINT: en PostgreSQL un error aborta la transacción entera, y un
   * `try/catch` a secas dejaría las siguientes fallando por eco del primero.
   */
  assert.equal(r.escritas, 2, 'un partido malo no puede llevarse los buenos');
  assert.equal(r.fallos.length, 1);

  const doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos.find(p => p.equipo1 === 'A').marcador1, 3);
  assert.equal(doc.partidos.find(p => p.equipo1 === 'C').marcador1, 0);
});


/* ============ Quién manda: el proveedor o el administrador ============ */

/*
 * La regla decidida el 25 de agosto, y el motivo: que la historia de la
 * quiniela deje de depender del proveedor en cuanto un partido termina.
 *
 *   - programado o en juego -> manda el proveedor;
 *   - terminado y con resultado del administrador -> manda el administrador;
 *   - y un resultado ya definitivo NO SE VUELVE A TOCAR, venga de donde venga.
 */

/** Carga manual como la haría la pantalla, con su casilla de «ya terminó». */
async function cargarAMano(quinielaId, jornada, resultados) {
  const { normalizarMarcador } = require('../src/validacion');
  return oficiales.guardarManual(quinielaId, jornada, resultados, normalizarMarcador);
}

test('⛔ un partido TERMINADO y cargado a mano gana al proveedor, para siempre', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: 'f1' })]);

  // El administrador lo declara terminado con 3-1.
  await cargarAMano(q.id, 'J1', [{ marcador1: 3, marcador2: 1, final: true }]);

  // Y el proveedor insiste con otra cosa, incluso dándolo por terminado.
  await fixtures.guardar(descriptor('f1'), {
    evento: eventoDe({ local: 'A', visitante: 'B', m1: 2, m2: 2, estado: 'Finished' })
  });

  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  const doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos[0].marcador1, 3, 'lo que escribió el administrador es definitivo');
  assert.equal(doc.partidos[0].marcador2, 1);
  assert.equal(doc.partidos[0].origen, 'manual');
});

test('⚠️ un partido SIN terminar cargado a mano lo sigue actualizando el proveedor', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: 'f1' })]);

  /*
   * Sin marcar la casilla: sirve para adelantarse cuando el proveedor va
   * retrasado, pero no congela nada.
   */
  await cargarAMano(q.id, 'J1', [{ marcador1: 1, marcador2: 0, final: false }]);

  let doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos[0].marcador1, 1, 'se guarda igual');
  assert.equal(doc.partidos[0].bloqueadoFinal, false, 'pero no queda fijado');

  await fixtures.guardar(descriptor('f1'), {
    evento: eventoDe({ local: 'A', visitante: 'B', m1: 2, m2: 0, estado: '70' })
  });

  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos[0].marcador1, 2, 'mientras no termine, manda el proveedor');
});

test('⛔ guardar la jornada NO congela los partidos que aún no se han jugado', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [
    partido('A', 'B', { apiFixtureId: 'f1' }),
    partido('C', 'D', { apiFixtureId: 'f2' })
  ]);

  /*
   * El caso que motivó el cambio: antes, guardar la jornada marcaba TODAS las
   * filas como definitivas y el proveedor dejaba de actualizar el domingo.
   */
  await cargarAMano(q.id, 'J1', [
    { marcador1: 2, marcador2: 1, final: true },   // éste sí terminó
    { marcador1: null, marcador2: null, final: false }  // éste todavía no se juega
  ]);

  await fixtures.guardar(descriptor('f2'), {
    evento: eventoDe({ local: 'C', visitante: 'D', m1: 4, m2: 0, estado: 'Finished' })
  });

  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  const doc = await oficiales.deJornada(q.id, 'J1');

  assert.equal(doc.partidos.find(p => p.equipo1 === 'A').marcador1, 2, 'el fijado no se toca');
  assert.equal(doc.partidos.find(p => p.equipo1 === 'C').marcador1, 4,
    'el que no se había jugado sí se actualiza: guardar la jornada no lo congeló');
});

test('⛔ un evento sin marcador NO borra el que ya había', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: 'f1' })]);

  // El partido va 2-1 en vivo.
  await fixtures.guardar(descriptor('f1'), {
    evento: eventoDe({ local: 'A', visitante: 'B', m1: 2, m2: 1, estado: '70' })
  });
  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  /*
   * Y ahora el proveedor responde 200 con un evento DEGRADADO: el partido está
   * pero sin marcador. Es la respuesta mala que la caché no filtra —la caída sí
   * la cubre, ésta no— y la que borraba el marcador bueno dejándolo en nulo.
   */
  await fixtures.guardar(descriptor('f1'), {
    evento: {
      match_hometeam_name: 'A', match_awayteam_name: 'B',
      match_hometeam_score: '', match_awayteam_score: '',
      match_hometeam_ft_score: '', match_awayteam_ft_score: '',
      match_status: '71', goalscorer: []
    }
  });
  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  const doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos[0].marcador1, 2, 'el sincronizador puede mejorar un dato, no empeorarlo');
  assert.equal(doc.partidos[0].marcador2, 1);
});

test('un partido terminado por el proveedor tampoco se reescribe después', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [partido('A', 'B', { apiFixtureId: 'f1' })]);

  await fixtures.guardar(descriptor('f1'), {
    evento: eventoDe({ local: 'A', visitante: 'B', m1: 3, m2: 0, estado: 'Finished' })
  });
  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  let doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos[0].bloqueadoFinal, true, 'TC deja el resultado fijado');

  // El proveedor se contradice más tarde.
  await fixtures.guardar(descriptor('f1'), {
    evento: eventoDe({ local: 'A', visitante: 'B', m1: 1, m2: 1, estado: 'Finished' })
  });
  await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  doc = await oficiales.deJornada(q.id, 'J1');
  assert.equal(doc.partidos[0].marcador1, 3, 'lo terminado es historia: no se reescribe');
});

/* ==================== El censo no relee el historial ==================== */

/** Deja una fila en `fixtures` con el estado que se pida. */
async function fixtureEnEstado(clave, estado) {
  await db.consulta(
    `INSERT INTO fixtures (clave, api_fixture_id, busqueda, evento, estado, api_date,
                           consultado_en, proxima_consulta, fallos_consecutivos, ultimo_error)
     VALUES ($1, $1, '{}'::jsonb, '{}'::jsonb, $2, '2026-09-01 15:00',
             now(), now(), 0, '')
     ON CONFLICT (clave) DO UPDATE SET estado = EXCLUDED.estado`,
    [clave, estado]);
}

test('⛔ el censo NO lee los partidos ya terminados', async () => {
  /*
   * Es lo que mantiene el ciclo barato para siempre. Sin este filtro, cada
   * minuto se releía el historial entero para acabar descartándolo en
   * `tocaConsultar`: a dos jornadas por semana, el mismo ciclo pasaba de 0,47 a
   * 13 GB al mes en un año sin que nadie hubiera hecho nada.
   */
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [
    partido('A', 'B', { apiFixtureId: '111' }),
    partido('C', 'D', { apiFixtureId: '222' })
  ]);

  await fixtureEnEstado('111', 'TC');            // terminado y bloqueado
  await fixtureEnEstado('222', 'PROGRAMADO');    // todavía vivo

  const { catalogo, partidosSeguidos } = await sinc.censar();

  assert.equal(partidosSeguidos, 1, 'sólo cuenta el que sigue vivo');
  assert.deepEqual([...catalogo.keys()], ['222']);
});

test('⛔ ante la duda, el censo LEE', async () => {
  /*
   * Los tres casos en que no se puede decidir. Dejar fuera un partido vivo lo
   * congelaría: no se volvería a consultar nunca y su marcador se quedaría como
   * estuviera, sin dar ningún error. Por eso el filtro sólo excluye lo que
   * consta terminado, nunca lo desconocido.
   */
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [
    partido('A', 'B', { apiFixtureId: '111' }),   // sin fila en fixtures todavía
    partido('C', 'D', { apiFixtureId: '222' }),   // con fila, pero no terminado
    partido('E', 'F')                             // sin id de proveedor: clave derivada
  ]);

  await fixtureEnEstado('222', 'EN_JUEGO');

  const { partidosSeguidos } = await sinc.censar();

  assert.equal(partidosSeguidos, 3, 'los tres entran: ninguno consta terminado');
});

test('un partido que termina deja de censarse, y el resto sigue', async () => {
  /*
   * ⚠️ Control positivo del filtro. Sin esta prueba, un `WHERE` que excluyera
   * SIEMPRE todo dejaría verdes a las dos de arriba —cero partidos censados
   * también es «no lee los terminados»— y el ciclo habría dejado de sincronizar
   * sin que nada se quejara.
   */
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1', [
    partido('A', 'B', { apiFixtureId: '111' }),
    partido('C', 'D', { apiFixtureId: '222' })
  ]);

  const antes = await sinc.censar();
  assert.equal(antes.partidosSeguidos, 2, 'los dos vivos al principio');

  await fixtureEnEstado('111', 'TC');

  const despues = await sinc.censar();
  assert.equal(despues.partidosSeguidos, 1, 'uno menos al terminar');
  assert.deepEqual([...despues.catalogo.keys()], ['222'], 'y es el otro el que queda');
});

test('⛔ una fixture con la clave vacia no arrastra a los partidos sin id', async () => {
  /*
   * El `LEFT JOIN` exige `p.api_fixture_id <> ''` además de la igualdad, y sin
   * esta prueba esa condición no la respaldaba nada: hoy `claveDeFixture` nunca
   * devuelve cadena vacía, así que quitarla no rompía ningún test.
   *
   * ⚠️ Pero `fixtures.clave` sólo es `NOT NULL`, no «no vacía». Basta UNA fila
   * con la clave en blanco —un arreglo a mano, una importación— para que TODOS
   * los partidos sin id del proveedor se emparejen con ella. Si esa fila está
   * en `TC`, el censo los daría por terminados y dejarían de sincronizarse para
   * siempre, sin un solo error.
   */
  const q = await quinielaNueva();

  /*
   * ⚠️ `apiFixtureId: ''` y NO el `null` que pone el ayudante por defecto. Se
   * guardan distinto —comprobado— y sólo la cadena vacía se empareja con una
   * clave vacía: con `null`, la igualdad da NULL y la fila se salva sola, así
   * que la prueba pasaría sin la guarda y no probaría nada.
   */
  await jornadas.guardar(q.id, 'J1', [partido('E', 'F', { apiFixtureId: '' })]);

  await fixtureEnEstado('', 'TC');

  const { partidosSeguidos } = await sinc.censar();

  assert.equal(partidosSeguidos, 1,
    'el partido sin id NO debe emparejarse con la fixture de clave vacía');
});

/* ==================== La hora que dice el proveedor ==================== */

/*
 * ============================================================================
 * ⛔ SE AVISA, NO SE APLICA
 * ============================================================================
 *
 * Marco, 9 de octubre de 2026, al proponerle que el sincronizador actualizara
 * la fecha cuando el proveedor la mueve: *«imagínate que si dejáramos que él lo
 * actualice con la fecha del API, en un caso como estos él abriría la
 * posibilidad de cambiar resultados en un partido que ya se está jugando»*.
 *
 * Esa noche el proveedor dijo durante unos 70 minutos que Sporting vs
 * Cartaginés era AL DÍA SIGUIENTE, mientras Marco lo veía por televisión.
 * Aplicar esa fecha habría reabierto sus pronósticos en el minuto 71, con el
 * 1-1 en pantalla.
 *
 * La primera de estas pruebas es la que importa: **`api_date` no se toca**.
 */

/** Un evento con hora, que es lo que hace falta para detectar discrepancias. */
const eventoConHora = (dia, hora, extra = {}) => ({
  ...eventoDe({ estado: '' }),
  match_date: dia,
  match_time: hora,
  ...extra
});

async function horaGuardada(quinielaId, jornada) {
  return db.enQuiniela(quinielaId, async c => {
    const { rows } = await c.query(
      `SELECT p.api_date, p.fecha_proveedor, p.fecha_proveedor_desde
         FROM partidos p JOIN jornadas j ON j.id = p.jornada_id
        WHERE j.nombre = $1 ORDER BY p.orden`, [jornada]);
    return rows[0];
  });
}

test('⛔ cuando el proveedor da otra hora se ANOTA, y api_date NO se toca', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2026-09-01 15:00' })]);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2026-09-02', '20:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const fila = await horaGuardada(q.id, 'J1');

  assert.equal(fila.api_date, '2026-09-01 15:00',
    '⛔ LO MÁS IMPORTANTE: nuestra hora sigue intacta');
  assert.equal(fila.fecha_proveedor, '2026-09-02 20:00',
    'y queda anotado qué dice el proveedor');
  assert.ok(fila.fecha_proveedor_desde, 'y desde cuándo lo dice');
});

/*
 * ⛔ EL CONTROL QUE DE VERDAD IMPORTA DEL UMBRAL.
 *
 * Si `fecha_proveedor_desde` se refrescara en cada ciclo, nunca llegaría a
 * «llevar dos horas»: el reloj correría cada minuto y volvería a cero cada
 * minuto, así que el aviso NO SALDRÍA JAMÁS. Y no habría forma de notarlo
 * mirando la pantalla, porque un aviso que falta no se ve.
 */
test('la marca de «desde cuándo» no se reinicia en cada ciclo', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2026-09-01 15:00' })]);

  const ciclo = () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2026-09-02', '20:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await ciclo();
  const primera = (await horaGuardada(q.id, 'J1')).fecha_proveedor_desde;

  /* Se fuerza el segundo ciclo: el fixture no estaría «vencido» tan pronto. */
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await ciclo();
  const segunda = (await horaGuardada(q.id, 'J1')).fecha_proveedor_desde;

  assert.deepEqual(segunda, primera,
    'tiene que conservar el momento en que EMPEZÓ la discrepancia');
});

test('cuando las horas vuelven a coincidir, el aviso se retira solo', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2026-09-01 15:00' })]);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2026-09-02', '20:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });
  assert.ok((await horaGuardada(q.id, 'J1')).fecha_proveedor,
    'el control: primero tiene que haber aviso');

  /* El proveedor se corrige, como pasó de verdad esa noche. */
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2026-09-01', '15:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.fecha_proveedor, null, 'nadie tiene que cerrar el aviso a mano');
  assert.equal(fila.fecha_proveedor_desde, null);
});

/*
 * El umbral, visto desde donde se decide. Dos horas, porque esa noche el
 * proveedor dio dos respuestas contrarias en quince minutos.
 */
test('el aviso no sale hasta que la discrepancia lleva dos horas', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2026-09-01 15:00' })]);

  await sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2026-09-02', '20:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  /* Recién detectada: no se avisa, porque una lectura suelta miente. */
  const recien = await jornadas.porNombre(q.id, 'J1');
  assert.equal(recien.partidos[0].fechaProveedor, null,
    'una discrepancia de hace un segundo no se enseña');

  /*
   * Se envejece la marca tres horas: ya aguantó bastante.
   *
   * ⚠️ DENTRO DE `enQuiniela`, no con `db.consulta` a secas. `partidos` lleva
   * RLS por `app.quiniela_id`, así que sin contexto este UPDATE toca **cero
   * filas en silencio** y la prueba falla como si el umbral no funcionara. Pasó
   * al escribirla. La de arriba sobre `fixtures` sí puede ir suelta: esa tabla
   * es la caché compartida y no lleva RLS.
   */
  await db.enQuiniela(q.id, async c => c.query(
    "UPDATE partidos SET fecha_proveedor_desde = now() - interval '3 hours'"));

  const vieja = await jornadas.porNombre(q.id, 'J1');
  assert.equal(vieja.partidos[0].fechaProveedor, '2026-09-02 20:00',
    'después de dos horas sí se enseña');
  assert.ok(vieja.partidos[0].fechaProveedorDesde);
});


/*
 * ============================================================================
 * ⛔ EL PUNTO DE GUARDADO: QUE UN AVISO NO TUMBE LOS MARCADORES
 * ============================================================================
 *
 * Las migraciones de este proyecto se corren A MANO en el editor de Neon, así
 * que existe una ventana real en la que el código nuevo está desplegado y la
 * migración 016 todavía no. Entonces las dos consultas del aviso fallan con
 * «column does not exist».
 *
 * ⚠️ Y EN POSTGRESQL UN ERROR ABORTA LA TRANSACCIÓN ENTERA. Capturarlo en
 * JavaScript no la resucita: todo lo siguiente responde «current transaction is
 * aborted», que es el eco y no el fallo. Sin punto de guardado, ese error se
 * llevaría por delante la escritura de los marcadores oficiales de todas las
 * jornadas —el producto— por un aviso de ayuda.
 *
 * ⛔ LO QUE ESTA PRUEBA NO PUEDE HACER, y conviene decirlo: no puede quitar la
 * columna para reproducir el caso exacto. El rol con el que corren las pruebas
 * NO es dueño de las tablas, a propósito —un banco con más privilegios que
 * producción da falsos verdes, §C, Entrada 034—, así que un `DROP COLUMN`
 * responde «must be owner of table partidos».
 *
 * Lo que sí comprueba es la pieza de la que dependía todo y que era una
 * suposición mía: que en este montaje un `ROLLBACK TO SAVEPOINT` deja la
 * transacción VIVA después de un error, y que lo escrito antes sobrevive.
 */
test('⛔ tras un error, el punto de guardado deja la transacción viva', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2026-09-01 15:00' })]);

  const resultado = await db.enQuiniela(q.id, async c => {
    /* Algo bueno ANTES del fallo: tiene que sobrevivir. */
    await c.query("UPDATE partidos SET api_status = 'antes'");

    await c.query('SAVEPOINT prueba');
    let fallo = null;
    try {
      /* La misma clase de error que una migración sin correr. */
      await c.query('UPDATE partidos SET columna_que_no_existe = 1');
    } catch (error) {
      fallo = error.message;
      await c.query('ROLLBACK TO SAVEPOINT prueba');
    }

    /*
     * ⭐ LA LÍNEA QUE IMPORTA. Sin el punto de guardado, esto respondería
     * «current transaction is aborted» y la prueba se caería aquí.
     */
    await c.query("UPDATE partidos SET api_status = 'despues'");

    const { rows } = await c.query('SELECT api_status FROM partidos');
    return { fallo, estado: rows[0].api_status };
  });

  assert.match(resultado.fallo, /columna_que_no_existe/,
    'el control: el error tiene que haber ocurrido de verdad');
  assert.equal(resultado.estado, 'despues',
    'la transacción siguió viva y pudo escribir después del fallo');
});

/* ==================== Un partido interrumpido ==================== */

/*
 * ============================================================================
 * ⛔ EMPEZÓ Y ESTÁ DETENIDO
 * ============================================================================
 *
 * Caso real de Marco, 10 de octubre de 2026: Puntarenas vs Alajuelense empezó y
 * lo suspendieron por lluvia con el 0-1. *«ahí está a medias, no se sabe si va a
 * seguir hoy o si lo pasan a mañana o para noviembre»*.
 *
 * El proveedor mandaba `match_status: "Interrupted"` y nosotros lo guardábamos
 * como PROGRAMADO —«todavía no inicia»—, que es falso y de ahí colgaban tres
 * problemas. Ahora tiene su propio estado.
 */
test('⛔ un partido interrumpido no se guarda como «todavía no inicia»', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2026-09-01 15:00' })]);

  await sinc.ejecutarCiclo({
    /* Tal cual lo manda el proveedor: estado «Interrupted» y marcador parcial. */
    consultar: async () => eventoDe({ m1: 0, m2: 1, estado: 'Interrupted' }),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  const doc = await oficiales.deJornada(q.id, 'J1');
  const p = doc.partidos[0];

  assert.equal(p.estado, 'INTERRUMPIDO', 'tiene su propio estado, no PROGRAMADO');
  assert.equal(p.marcador1, 0, 'y el marcador parcial se guarda');
  assert.equal(p.marcador2, 1);
  assert.equal(p.bloqueadoFinal, false,
    '⚠️ NO es definitivo: si se reanuda, el proveedor puede seguir');
  assert.equal(p.esperandoProveedor, false,
    'y ya no dice que el proveedor no lo reporta');
});

test('las tres palabras del proveedor para «detenido» dan el mismo estado', () => {
  for (const palabra of ['Interrupted', 'Suspended', 'Abandoned']) {
    assert.equal(eventos.obtenerEstadoPartido({ match_status: palabra }, null).estado,
      'INTERRUMPIDO', palabra + ' debería ser INTERRUMPIDO');
  }

  /*
   * ⛔ EL CONTROL, y es el que importa: lo que NO empezó sigue siendo
   * PROGRAMADO. `Postponed` y `Cancelled` se dejaron fuera a propósito —ésos no
   * arrancaron, y qué hacer con ellos depende de si se reprograman—. Sin esta
   * comprobación, meterlos en la lista pasaría inadvertido y cerraría el
   * pronóstico de un partido que nunca se jugó.
   */
  for (const palabra of ['Postponed', 'Cancelled', '', 'TBA']) {
    assert.equal(eventos.obtenerEstadoPartido({ match_status: palabra }, null).estado,
      'PROGRAMADO', JSON.stringify(palabra) + ' NO debe cerrar nada');
  }
});

test('un partido interrumpido se consulta cada 15 minutos, no cada uno', () => {
  const ahora = new Date('2026-09-01T22:00:00Z');
  const proxima = fixtures.calcularProximaConsulta('INTERRUMPIDO', '2026-09-01 15:00', ahora);

  assert.equal(proxima.getTime() - ahora.getTime(), fixtures.VENTANAS_MS.inminente,
    'puede tardar horas en reanudarse: cada minuto es cuota tirada');
});

/*
 * ============================================================================
 * ⛔ CUANDO EL PROVEEDOR ADELANTA LA HORA, SE APLICA SOLA
 * ============================================================================
 *
 * EL CASO REAL, 29 de noviembre de 2026. Tres partidos de la Jornada15 estaban
 * guardados para el DOMINGO 15:00 y el proveedor decía desde el viernes de
 * madrugada que eran el SÁBADO. Se jugaron el sábado, el sistema los cerró bien
 * —al empezar, por el estado— y **varias personas se quedaron sin poder llenar
 * su quiniela**, porque la pantalla les decía domingo.
 *
 * ⚠️ El aviso existía y llevaba más de 24 horas puesto, pero vivía en «Armar
 * jornadas» y había que ir a mirarlo.
 *
 * ⭐ LA REGLA DE LA 123 SIGUE VIVA PARA SU DIRECCIÓN. Su motivo fue literal:
 * aplicar la hora *«habría reabierto los pronósticos de un partido en el minuto
 * 71»*. Reabrir es mover HACIA ADELANTE, y eso sigue prohibido. Hacia ATRÁS sólo
 * cierra antes, que es lo que va a pasar igual; lo que cambia es que la pantalla
 * deja de mentir mientras todavía se puede llenar.
 *
 * ⛔ LA PRUEBA QUE MÁS IMPORTA DE ESTE BLOQUE es la del margen: mover hacia
 * atrás es irreversible en la práctica, así que si la hora nueva ya pasó NO se
 * toca nada.
 */

/** Envejece la marca de la discrepancia, DENTRO del contexto de RLS. */
async function envejecerDiscrepancia(quinielaId, horas) {
  await db.enQuiniela(quinielaId, async c => c.query(
    "UPDATE partidos SET fecha_proveedor_desde = now() - ($1 || ' hours')::interval",
    [String(horas)]));
}

/* Un partido lejano, para que la hora adelantada siga teniendo margen. */
const LEJOS = '2099-06-02 15:00';
const LEJOS_ANTES = '2099-06-01 17:00';

test('⭐ el proveedor adelanta la hora y lleva 2 h diciéndolo: se aplica sola', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: LEJOS })]);

  const ciclo = () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2099-06-01', '17:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await ciclo();

  /* Recién detectada: todavía NO se mueve. */
  let fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, LEJOS, 'una lectura suelta no mueve nada');
  assert.equal(fila.fecha_proveedor, LEJOS_ANTES, 'pero queda anotada');

  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await ciclo();

  fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, LEJOS_ANTES, '⭐ la hora nuestra pasa a ser la del proveedor');
  assert.equal(fila.fecha_proveedor, null, 'y la discrepancia se limpia: ya coinciden');
  assert.equal(fila.fecha_proveedor_desde, null, 'el reloj de las dos horas vuelve a cero');
});

test('⛔ LO QUE MÁS IMPORTA: si la hora adelantada YA PASÓ, no se mueve nada', async () => {
  const q = await quinielaNueva();

  /*
   * Nuestra hora es dentro de un rato; la del proveedor, en el pasado. Aplicarla
   * cerraría los pronósticos de todo el mundo al instante y sin vuelta atrás,
   * porque reabrir es lo que prohíben la 123 y el pestillo de la 125.
   *
   * ⭐ Y no ganaría nada: si el partido de verdad empezó, el estado del
   * proveedor ya lo está cerrando por la regla de siempre.
   */
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2020-01-02 15:00' })]);

  const ciclo = () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2020-01-01', '17:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await ciclo();
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await ciclo();

  const fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, '2020-01-02 15:00',
    '⛔ nuestra hora NO se toca cuando la del proveedor ya pasó');
  assert.equal(fila.fecha_proveedor, '2020-01-01 17:00',
    'sigue anotada, para que el administrador la vea y decida');
});

test('con sólo una hora insistiendo, todavía no se mueve', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: LEJOS })]);

  const ciclo = () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2099-06-01', '17:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await ciclo();
  await envejecerDiscrepancia(q.id, 1);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await ciclo();

  const fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, LEJOS, 'una hora no son dos');
  assert.equal(fila.fecha_proveedor, LEJOS_ANTES);
});

test('⭐ y NO OSCILA: después de mover, si el proveedor se desdice no vuelve', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: LEJOS })]);

  const conHora = hora => () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2099-06-01', hora),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await conHora('17:00')();
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await conHora('17:00')();

  assert.equal((await horaGuardada(q.id, 'J1')).api_date, LEJOS_ANTES, 'movido');

  /*
   * El proveedor vuelve a decir la hora original, que ahora es MÁS TARDE que la
   * nuestra. Esa dirección reabriría pronósticos, así que está prohibida.
   */
  const volver = () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2099-06-02', '15:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await volver();
  await envejecerDiscrepancia(q.id, 5);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await volver();

  const fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, LEJOS_ANTES,
    '⭐ se queda donde lo movimos: hacia adelante NUNCA se aplica solo');
  assert.equal(fila.fecha_proveedor, LEJOS,
    'y lo que dice el proveedor queda anotado, para que un humano decida');
});

test('al mover la hora se rearman los avisos, para que no lleguen tarde', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: LEJOS })]);

  /*
   * Se marcan como ya avisados. Sin rearmarlos, la notificación de los quince
   * minutos saldría a la hora VIEJA — en el caso real salió el domingo a las
   * 14:45 para partidos jugados el sábado.
   */
  await db.enQuiniela(q.id, async c => c.query(
    'UPDATE partidos SET avisado_en = now(), notificado_en = now(), compartido_en = now()'));

  const ciclo = () => sinc.ejecutarCiclo({
    consultar: async () => eventoConHora('2099-06-01', '17:00'),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });

  await ciclo();
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await ciclo();

  const fila = await db.enQuiniela(q.id, async c => {
    const { rows } = await c.query(
      "SELECT p.avisado_en, p.notificado_en, p.compartido_en FROM partidos p"
      + " JOIN jornadas j ON j.id = p.jornada_id WHERE j.nombre = 'J1'");
    return rows[0];
  });

  assert.equal(fila.avisado_en, null, 'el aviso previo se rearma');
  assert.equal(fila.notificado_en, null, 'y la notificación de los 15 minutos también');
  assert.equal(fila.compartido_en, null, 'y el aviso de compartir');
});

/*
 * ============================================================================
 * ⛔ LA OTRA DIRECCIÓN: SE AVISA, UNA VEZ, Y NO SE APLICA
 * ============================================================================
 *
 * Cuando el proveedor dice una hora MÁS TARDE no se aplica nunca sola —
 * reabriría los pronósticos de un partido ya cerrado, que es el fallo de la
 * entrada 123. Lo único que se puede hacer es avisar.
 *
 * ⚠️ Y avisar no cambia nada, así que la discrepancia sigue ahí en el ciclo
 * siguiente, y el ciclo corre CADA MINUTO. La marca de la migración 017 es lo
 * único que impide una notificación y un correo por minuto.
 *
 * ⛔ LA PRUEBA QUE MÁS IMPORTA DE ESTE BLOQUE es la segunda: que el segundo
 * ciclo NO vuelva a avisar. Sin ella, el aviso nace roto de una forma que sólo
 * se nota cuando a alguien le llegan mil correos.
 */

/* Recoge los avisos en vez de mandarlos: las pruebas no salen a la red. */
function espia() {
  const push = [];
  const correos = [];
  return {
    push, correos,
    opciones: {
      enviarPush: async ({ mensaje }) => { push.push(mensaje); return { ok: true }; },
      enviarCorreo: async datos => { correos.push(datos); }
    }
  };
}

/* Un ciclo que devuelve lo que diga el proveedor, y deja ver las discrepancias. */
async function cicloConHora(dia, hora) {
  return sinc.ejecutarCiclo({
    consultar: async () => eventoConHora(dia, hora),
    reescribirJornada: sinc.reescribirJornadaDesdeCache
  });
}

test('⭐ el proveedor dice una hora MÁS TARDE: no se aplica, y se marca para avisar', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2099-06-01 10:00' })]);

  await cicloConHora('2099-06-01', '16:00');

  /* Recién detectada: ni se aplica ni se avisa. */
  let fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, '2099-06-01 10:00');

  let marca = await db.enQuiniela(q.id, async c => {
    const { rows } = await c.query(
      'SELECT fecha_proveedor_avisado_en FROM partidos LIMIT 1');
    return rows[0].fecha_proveedor_avisado_en;
  });
  assert.equal(marca, null, 'una lectura suelta no avisa');

  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await cicloConHora('2099-06-01', '16:00');

  fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.api_date, '2099-06-01 10:00',
    '⛔ la hora NUESTRA no se toca: aplicarla reabriría pronósticos');
  assert.equal(fila.fecha_proveedor, '2099-06-01 16:00', 'y sigue anotada');

  marca = await db.enQuiniela(q.id, async c => {
    const { rows } = await c.query(
      'SELECT fecha_proveedor_avisado_en FROM partidos LIMIT 1');
    return rows[0].fecha_proveedor_avisado_en;
  });
  assert.ok(marca, '⭐ y queda marcado que ya se avisó');
});

test('⛔ LO QUE MÁS IMPORTA: el segundo ciclo NO vuelve a avisar', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2099-06-01 10:00' })]);

  await cicloConHora('2099-06-01', '16:00');
  await envejecerDiscrepancia(q.id, 3);

  /*
   * Se cuenta cuántas veces sale el aviso en tres ciclos seguidos. Sin la marca
   * saldría en los tres — y en producción, uno por minuto para siempre.
   */
  const vistos = [];
  for (let i = 0; i < 3; i++) {
    await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
    const r = await sinc.reescribirJornadaDesdeCache(q.id, 'J1');
    vistos.push(r.discrepanciasNuevas?.length || 0);
  }

  assert.deepEqual(vistos, [1, 0, 0],
    '⛔ se avisa UNA vez. [1,1,1] sería un correo por minuto hasta que alguien lo arregle');
});

test('⭐ si las horas vuelven a coincidir, un desacuerdo NUEVO sí vuelve a avisar', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2099-06-01 10:00' })]);

  await cicloConHora('2099-06-01', '16:00');
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  const primero = await sinc.reescribirJornadaDesdeCache(q.id, 'J1');
  assert.equal(primero.discrepanciasNuevas.length, 1, 'avisó la primera vez');

  /* El proveedor se corrige: las horas coinciden y la marca se limpia. */
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await cicloConHora('2099-06-01', '10:00');

  const limpio = await horaGuardada(q.id, 'J1');
  assert.equal(limpio.fecha_proveedor, null, 'el aviso se retira solo');

  /* Y vuelve a discrepar: es un episodio NUEVO. */
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  await cicloConHora('2099-06-01', '18:00');
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  const segundo = await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  assert.equal(segundo.discrepanciasNuevas.length, 1,
    '⭐ un desacuerdo nuevo vuelve a avisar: la marca se limpió al coincidir');
});

test('la dirección hacia ATRÁS no pasa por este aviso: se aplica y punto', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2099-06-02 15:00' })]);

  await cicloConHora('2099-06-01', '17:00');
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  const r = await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  assert.equal(r.movidos.length, 1, 'se movió');
  assert.equal(r.discrepanciasNuevas.length, 0,
    'y NO se avisa de discrepancia: ya no hay ninguna que mirar');
});

test('⭐ el mensaje dice cuándo son 6 horas exactas, que suele ser el huso', () => {
  const m = avisoHora.redactarDiscrepancias('J1', [
    { equipo1: 'A', equipo2: 'B', nuestra: '2026-11-22 10:30', suya: '2026-11-22 16:30' }
  ]);
  assert.match(m.cuerpo, /6 horas exactas/, 'la nota del huso sale');
  assert.match(m.cuerpo, /huso horario/);

  /*
   * ⚠️ Y NO sale cuando no toca: si la nota apareciera siempre, dejaría de
   * informar y pasaría a ser ruido con otra cara.
   */
  const otro = avisoHora.redactarDiscrepancias('J1', [
    { equipo1: 'A', equipo2: 'B', nuestra: '2026-11-01 13:45', suya: '2026-11-01 16:45' }
  ]);
  assert.doesNotMatch(otro.cuerpo, /huso horario/,
    'tres horas no son el fallo de huso, así que no se insinúa');
});

test('el aviso llega a TODOS los que pueden escribir jornadas, no sólo al propietario', async () => {
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2099-06-01 10:00' })]);

  await cicloConHora('2099-06-01', '16:00');
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  const r = await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  const ojo = espia();
  const cuenta = await avisoHora.anunciarDiscrepancias(
    q.id, 'J1', r.discrepanciasNuevas, ojo.opciones);

  assert.equal(cuenta.administradores, 1, 'el propietario de esta quiniela de prueba');
  assert.equal(ojo.correos.length, 1, 'y recibe su correo');
  assert.match(ojo.correos[0].resumen, /el proveedor/, 'con el resumen dentro');

  /*
   * ⭐ El CONTROL de que los roles no están escritos a mano: la lista sale de
   * la capacidad, así que tiene que incluir los tres roles que pueden escribir
   * jornadas. Con una lista a mano se olvidó `admin`, y el centinela lo cazó.
   */
  const permisos = require('../src/permisos');
  assert.deepEqual(
    [...permisos.rolesCon('jornadas.escribir')].sort(),
    ['admin', 'admin_jornadas', 'propietario'],
    'si esto cambia, el aviso cambia con él sin tocar aviso-hora.js');
});

test('⛔ no se avisa de un partido que YA SE JUGÓ, aunque nunca se avisara', async () => {
  /*
   * ESTO SALIÓ DE COMPROBAR LA MIGRACIÓN EN PRODUCCIÓN, el 1 de diciembre de
   * 2026. Había **13 discrepancias viejas** de partidos de noviembre ya
   * terminados, todas con `fecha_proveedor_avisado_en` en NULL. Sin la guarda,
   * el primer despliegue habría mandado trece avisos de golpe sobre partidos que
   * acabaron hacía semanas.
   *
   * ⭐ Y el aviso pide una acción: ir a corregir la hora. En un partido
   * terminado no hay nada que corregir — los pronósticos cerraron hace semanas.
   * Un aviso que no se puede atender es ruido con cara de información.
   */
  const q = await quinielaNueva();
  await jornadas.guardar(q.id, 'J1',
    [partido('A', 'B', { apiFixtureId: '111', apiDate: '2020-01-01 10:00' })]);

  await cicloConHora('2020-01-01', '16:00');
  await envejecerDiscrepancia(q.id, 3);
  await db.consulta('UPDATE fixtures SET proxima_consulta = NULL');
  const r = await sinc.reescribirJornadaDesdeCache(q.id, 'J1');

  assert.equal(r.discrepanciasNuevas.length, 0,
    '⛔ un partido de 2020 no genera aviso: no hay nada que ir a arreglar');

  /* El CONTROL: la discrepancia SÍ se anota, para que se vea en la pantalla. */
  const fila = await horaGuardada(q.id, 'J1');
  assert.equal(fila.fecha_proveedor, '2020-01-01 16:00',
    'pero queda anotada: no avisar no es ocultar');
});
