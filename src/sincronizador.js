/*
 * El ciclo de sincronización: UNO para todas las quinielas.
 *
 * ============================================================================
 * POR QUÉ UNO SOLO (C-01 y C-05)
 * ============================================================================
 *
 * Antes cada quiniela llamaba al proveedor por su cuenta, y el disparador era
 * el tráfico de los usuarios. Dos consecuencias, las dos malas:
 *
 *   - La cuota se multiplicaba por el número de quinielas, aunque siguieran los
 *     mismos partidos.
 *   - El ritmo dependía de quién estuviera mirando la pantalla, así que el
 *     domingo por la tarde —cuando más importa— era cuando más se repetía.
 *
 * Ahora hay un planificador propio, un cerrojo distribuido que impide que dos
 * instancias coincidan, y un catálogo que **colapsa los partidos repetidos
 * entre quinielas antes de preguntar**. Ésa es la métrica que hay que vigilar
 * cuando haya tráfico: `consultasAhorradasPorDeduplicacion`.
 *
 * ============================================================================
 * EL CENSO SE HACE QUINIELA POR QUINIELA, Y NO ES POR GUSTO
 * ============================================================================
 *
 * ⚠️ Podría leerse todo de una vez —sería más corto— pero ésa es justo la forma
 * del hallazgo C-02: una consulta global sobre una tabla de dominio que parece
 * inocente hasta que dos quinielas coinciden en el nombre de una jornada. Aquí
 * cada quiniela se recorre dentro de su propio `enQuiniela`, y es la base la
 * que impone el aislamiento.
 */
'use strict';

const db = require('./db');
const cerrojos = require('./cerrojos');
const fixturesMod = require('./fixtures');
const eventos = require('./eventos');
const oficialesMod = require('./oficiales');
const pronosticosMod = require('./pronosticos');
const rankingMod = require('./ranking');
/*
 * ⚠️ Sólo por `horaDelEvento`: la regla de cómo se arma la hora desde un evento
 * del proveedor vive en un sitio. Copiarla aquí daría dos horas distintas para
 * el mismo evento, y la comparación avisaría de discrepancias inventadas.
 */
const { horaDelEvento } = require('./proveedor');
const { comoApiDate, MS_PARA_AVISAR_FECHA } = require('./fechas');
/*
 * Sólo para `pedirPasada`: cuando un partido termina hay que resolver sus
 * trivias, y el horizonte de la tregua no puede verlo solo.
 */
const tregua = require('./tregua');

/*
 * Cuánto se espera, tras ver terminar un partido, para resolver sus trivias.
 *
 * ⚠️ No es cero: el proveedor puede tardar en dar el marcador definitivo, y
 * resolver con un resultado a medias sería peor que esperar un minuto. Pero
 * tampoco los cinco del reloj de trivias, porque entre medias la tregua podría
 * haberse dormido seis horas.
 */
const MARGEN_TRIVIAS_MS = 60 * 1000;

const CERROJO_SYNC = 'sincronizacion-global';
const TTL_CERROJO_SYNC_MS = 5 * 60 * 1000;

/*
 * Menor que el TTL del cerrojo a propósito: cuando el siguiente ciclo llegue a
 * pedirlo, el del ciclo abandonado ya estará caducado o a punto.
 */
const TIMEOUT_CICLO_SYNC_MS = Number(process.env.SYNC_TIMEOUT_CICLO_MS || 4 * 60 * 1000);
const CONCURRENCIA_MAXIMA_API = Number(process.env.SYNC_CONCURRENCIA || 4);

const metricas = {
  ciclos: 0,
  ciclosOmitidosPorCerrojo: 0,
  ciclosAbandonadosPorTiempo: 0,
  llamadasApi: 0,
  erroresApi: 0,
  partidosSeguidos: 0,
  fixturesUnicos: 0,
  consultasEvitadasPorVentana: 0,
  consultasAhorradasPorDeduplicacion: 0,
  jornadasReescritas: 0,
  syncsSinCambioDePuntos: 0,
  ultimoCiclo: null,
  duracionUltimoCicloMs: null,
  ultimoError: ''
};

function reiniciarMetricas() {
  Object.assign(metricas, {
    ciclos: 0, ciclosOmitidosPorCerrojo: 0, ciclosAbandonadosPorTiempo: 0,
    llamadasApi: 0, erroresApi: 0, partidosSeguidos: 0, fixturesUnicos: 0,
    consultasEvitadasPorVentana: 0, consultasAhorradasPorDeduplicacion: 0,
    jornadasReescritas: 0, syncsSinCambioDePuntos: 0,
    ultimoCiclo: null, duracionUltimoCicloMs: null, ultimoError: ''
  });
}

/* ==================== Dos ayudantes que no dependen de nada ==================== */

/**
 * Deja de esperar una promesa pasado un plazo.
 *
 * No la cancela —en JavaScript no se puede— y no hace falta: lo que importa es
 * que quien esperaba recupere el control. La promesa original sigue teniendo un
 * manejador puesto por `Promise.race`, así que un fallo tardío no se convierte
 * en un rechazo sin gestionar.
 */
function conVigilante(promesa, ms, mensaje) {
  let temporizador;

  const vigilante = new Promise((_, rechazar) => {
    temporizador = setTimeout(() => {
      const error = new Error(mensaje);
      error.esTiempoAgotado = true;
      rechazar(error);
    }, ms);

    // Un temporizador pendiente no debe impedir que el proceso termine.
    temporizador.unref?.();
  });

  return Promise.race([promesa, vigilante]).finally(() => clearTimeout(temporizador));
}

/**
 * Recorre `items` con un tope de tareas simultáneas.
 *
 * Es un limitador mínimo para no añadir una dependencia por diez líneas: sin
 * él, un ciclo con doscientos partidos abriría doscientas peticiones a la vez
 * contra el proveedor, que responde con limitación de tasa.
 */
async function conLimiteDeConcurrencia(items, limite, tarea) {
  const pendientes = [...items];
  const trabajadores = [];

  for (let i = 0; i < Math.max(1, limite); i += 1) {
    trabajadores.push((async () => {
      while (pendientes.length) await tarea(pendientes.shift());
    })());
  }

  await Promise.all(trabajadores);
}

/* ==================== El censo ==================== */

/**
 * Recorre las quinielas activas y devuelve el catálogo deduplicado de partidos
 * más la lista de qué jornada de qué quiniela usa qué claves.
 *
 * `consultasAhorradasPorDeduplicacion` es la diferencia entre los partidos
 * seguidos y las claves únicas: cada unidad es una llamada al proveedor que no
 * hizo falta hacer.
 */
async function censar() {
  const { rows: quinielas } = await db.consulta(
    `SELECT id, nombre FROM quinielas WHERE estado = 'activa'`);

  const catalogo = new Map();
  const trabajo = [];
  let partidosSeguidos = 0;

  for (const quiniela of quinielas) {
    await db.enQuiniela(quiniela.id, async c => {
      /*
       * ⛔ NO se leen los partidos ya terminados, y esto es lo que mantiene el
       * ciclo barato para siempre.
       *
       * Antes no había filtro: cada minuto se leía TODO el historial de la
       * quiniela para acabar descartándolo en `tocaConsultar`, que devuelve
       * `false` para cualquier fixture en estado `TC` —terminado y bloqueado—.
       * Con 54 partidos eran 8,8 KB por ciclo; a dos jornadas por semana el
       * mismo ciclo costaba 13 GB al mes al cabo de un año, sin que hubiera
       * cambiado nada más. El límite no lo ponía la gente, lo ponía el
       * calendario.
       *
       * ⭐ El corte NO es por fecha sino por `TC`, que es exactamente el criterio
       * que ya usaba `tocaConsultar`. Una ventana de días habría sido una
       * segunda regla que mantener de acuerdo con la primera; así no hay dos
       * verdades que puedan separarse.
       *
       * Lo que sigue entrando, por si el LEFT JOIN no salta a la vista:
       *   · los que aún no tienen fila en `fixtures` (partido recién creado),
       *   · los que no tienen id del proveedor —clave derivada, que SQL no
       *     sabe calcular—, porque no se puede decidir sobre ellos,
       *   · y todo lo que no esté en `TC`.
       * Ante la duda se lee: dejar fuera un partido vivo lo congelaría sin dar
       * ningún error.
       *
       * ⚠️ Esto NO afecta al botón de «sincronizar esta jornada ahora»: esa ruta
       * arma su propio catálogo desde los partidos de la jornada y pasa
       * `forzar: true`, así que sigue pudiendo revivir un partido viejo.
       */
      const { rows: partidos } = await c.query(
        `SELECT j.nombre AS jornada, p.equipo1, p.equipo2,
                p.api_fixture_id, p.api_league_id, p.api_date
           FROM partidos p
           JOIN jornadas j ON j.id = p.jornada_id
           LEFT JOIN fixtures f
                  ON p.api_fixture_id <> '' AND f.clave = p.api_fixture_id
          WHERE f.estado IS DISTINCT FROM 'TC'
          ORDER BY j.secuencia, p.orden`);

      const porJornada = new Map();

      for (const partido of partidos) {
        const clave = fixturesMod.claveDeFixture(partido);
        if (!clave) continue;

        partidosSeguidos += 1;
        if (!porJornada.has(partido.jornada)) porJornada.set(partido.jornada, []);
        porJornada.get(partido.jornada).push(clave);

        if (!catalogo.has(clave)) {
          catalogo.set(clave, fixturesMod.descriptorDeFixture(clave, partido));
        }
      }

      for (const [jornada, claves] of porJornada) {
        trabajo.push({ quinielaId: quiniela.id, nombreQuiniela: quiniela.nombre, jornada, claves });
      }
    });
  }

  return { quinielas, catalogo, trabajo, partidosSeguidos };
}

/* ==================== El refresco ==================== */

/**
 * Refresca sólo los partidos a los que ya les toca, **una vez cada uno**.
 *
 * Devuelve el conjunto de claves que trajeron datos nuevos: sin datos nuevos no
 * hay nada que reescribir, porque el resultado sería idéntico.
 */
async function refrescarPendientes(catalogo, { consultar, ahora = new Date(), forzar = false } = {}) {
  const claves = [...catalogo.keys()];
  if (!claves.length) return new Set();

  /*
   * ⛔ `paraDecidirConsulta` y NO `porClaves`, que hace `SELECT *`.
   *
   * Esto corre cada 60 segundos, y `SELECT *` aquí se traía los JSON crudos del
   * proveedor —539 KB por ciclo, 22 GB al mes— para mirar dos campos. Agotó la
   * cuota de transferencia de Neon. El detalle está en la cabecera de esa
   * función y en la Entrada 090.
   */
  const previos = await fixturesMod.paraDecidirConsulta(claves);
  const pendientes = [];

  for (const clave of claves) {
    const previo = previos.get(clave) || null;

    if (!fixturesMod.tocaConsultar(previo, ahora, forzar)) {
      metricas.consultasEvitadasPorVentana += 1;
      continue;
    }

    pendientes.push({ ...catalogo.get(clave), previo });
  }

  const refrescadas = new Set();

  await conLimiteDeConcurrencia(pendientes, CONCURRENCIA_MAXIMA_API, async descriptor => {
    let evento = null;
    let error = null;

    try {
      metricas.llamadasApi += 1;
      evento = await consultar(descriptor);
    } catch (err) {
      error = err?.message || String(err);
      metricas.erroresApi += 1;
    }

    try {
      const huboDatos = await fixturesMod.guardar(descriptor, {
        evento, error, previo: descriptor.previo, ahora
      });
      if (huboDatos) refrescadas.add(descriptor.clave);
    } catch (err) {
      console.error(`Error guardando el partido ${descriptor.clave}:`, err.message);
    }
  });

  return refrescadas;
}

/* ==================== El ciclo ==================== */

let contadorDeCiclos = 0;
let cicloEnCurso = false;

/**
 * Un ciclo completo.
 *
 * `consultar` habla con el proveedor y `reescribirJornada` vuelca la caché en
 * los resultados oficiales de una quiniela. Los dos llegan de fuera: es la
 * costura por la que las pruebas ejercitan el ciclo entero **sin red y sin
 * cuota**. Sin ella, en la práctica no se probaría.
 */
async function ejecutarCiclo({ consultar, reescribirJornada, ahora = new Date() }) {
  const arranque = Date.now();

  /*
   * Testigo propio de este ciclo. Ver `cerrojos.soltar()`: sin él, un ciclo que
   * el vigilante dio por perdido podría soltar, al terminar tarde, el cerrojo
   * que ya tiene el ciclo siguiente.
   */
  const titular = `${cerrojos.ID_INSTANCIA}#${++contadorDeCiclos}`;

  if (!(await cerrojos.tomar(CERROJO_SYNC, TTL_CERROJO_SYNC_MS, ahora, titular))) {
    metricas.ciclosOmitidosPorCerrojo += 1;
    return { omitido: true, motivo: 'cerrojo en poder de otra instancia' };
  }

  try {
    const { quinielas, catalogo, trabajo, partidosSeguidos } = await censar();

    metricas.consultasAhorradasPorDeduplicacion += Math.max(0, partidosSeguidos - catalogo.size);

    const refrescadas = await refrescarPendientes(catalogo, { consultar, ahora });

    let jornadasReescritas = 0;

    for (const item of trabajo) {
      // Sin datos nuevos no hay nada que reescribir.
      if (!item.claves.some(clave => refrescadas.has(clave))) continue;

      try {
        await reescribirJornada(item.quinielaId, item.jornada);
        jornadasReescritas += 1;
      } catch (error) {
        console.error(
          `Error sincronizando "${item.jornada}" de "${item.nombreQuiniela}":`, error.message);
      }
    }

    metricas.ciclos += 1;
    metricas.partidosSeguidos = partidosSeguidos;
    metricas.fixturesUnicos = catalogo.size;
    metricas.jornadasReescritas += jornadasReescritas;
    metricas.ultimoCiclo = new Date().toISOString();
    metricas.duracionUltimoCicloMs = Date.now() - arranque;

    return {
      omitido: false,
      quinielas: quinielas.length,
      partidosSeguidos,
      fixturesUnicos: catalogo.size,
      fixturesRefrescados: refrescadas.size,
      jornadasReescritas,
      duracionMs: metricas.duracionUltimoCicloMs
    };
  } finally {
    await cerrojos.soltar(CERROJO_SYNC, titular).catch(error => {
      console.error('Error soltando el cerrojo de sincronización:', error.message);
    });
  }
}

/**
 * Lo que llama el planificador.
 *
 * ⚠️ Guarda local **además** del cerrojo distribuido, y hacen cosas distintas:
 * el cerrojo evita que dos procesos coincidan; `cicloEnCurso` evita que un
 * ciclo lento se solape consigo mismo dentro del mismo proceso.
 */
async function tick(opciones) {
  if (cicloEnCurso) return { omitido: true, motivo: 'ya hay un ciclo en curso' };

  cicloEnCurso = true;

  try {
    return await conVigilante(
      ejecutarCiclo(opciones),
      TIMEOUT_CICLO_SYNC_MS,
      `El ciclo de sincronización superó ${TIMEOUT_CICLO_SYNC_MS} ms y se abandonó.`);
  } catch (error) {
    if (error?.esTiempoAgotado) metricas.ciclosAbandonadosPorTiempo += 1;
    metricas.ultimoError = error.message;
    console.error('Error en el ciclo de sincronización:', error.message);
    return { omitido: true, motivo: error.message };
  } finally {
    cicloEnCurso = false;
  }
}

/* ==================== De la caché a una quiniela ==================== */

/**
 * Vuelca la caché compartida en los resultados oficiales de UNA jornada de UNA
 * quiniela, y de ahí dispara los puntos y las trivias.
 *
 * Es la única pieza del sincronizador que entra en el contexto de una quiniela:
 * todo lo de arriba trabaja sobre datos compartidos.
 *
 * ⚠️ **El comodín ya no se copia aquí.** En Mongo, cada resultado oficial se
 * escribía con una copia del comodín del partido, y como un partido terminado
 * deja de consultarse, esa copia se quedaba vieja para siempre (Entrada 044).
 * Ahora el comodín vive sólo en `partidos` y el motor lo lee de ahí.
 *
 * ⚠️ **Y el marcador se voltea si el proveedor da local y visitante al revés.**
 * Pasa de verdad, y ahí los marcadores sí cambian de significado: un 2-0 a
 * favor se convertiría en un 0-2 en contra.
 */
async function reescribirJornadaDesdeCache(quinielaId, jornadaNombre, { ahora = new Date() } = {}) {
  const resultado = await db.enQuiniela(quinielaId, async c => {
    const jornadaId = await pronosticosMod.jornadaIdDe(c, jornadaNombre);
    if (!jornadaId) return { ok: false, motivo: 'jornada_no_encontrada' };

    const partidos = await pronosticosMod.partidosDe(c, jornadaId);
    if (!partidos.length) return { ok: true, escritos: 0, cambiaronPuntos: false };

    const claves = new Map();
    for (const partido of partidos) {
      const clave = fixturesMod.claveDeFixture(partido);
      if (clave) claves.set(partido.id, clave);
    }

    const cache = await fixturesMod.porClaves([...new Set(claves.values())]);
    const anteriores = await oficialesMod.mapaDe(c, jornadaId);
    const contenedor = await oficialesMod.asegurarContenedor(c, quinielaId, jornadaId);

    const filas = [];

    /*
     * ============================================================
     * ⛔ LA HORA DEL PROVEEDOR SE ANOTA, NO SE APLICA
     * ============================================================
     *
     * Decisión de Marco, 9 de octubre de 2026, y la razón es suya: *«imagínate
     * que si dejáramos que él lo actualice con la fecha del API, en un caso
     * como estos él abriría la posibilidad de cambiar resultados en un partido
     * que ya se está jugando»*.
     *
     * Esa noche el proveedor afirmó durante unos 70 minutos que Sporting vs
     * Cartaginés era AL DÍA SIGUIENTE, mientras Marco lo veía por televisión.
     * Aplicar esa fecha habría **reabierto los pronósticos en el minuto 71**,
     * con el 1-1 en pantalla.
     *
     * ⭐ Así que esto no toca `api_date` jamás. Guarda lo que dice el proveedor
     * y desde cuándo lo dice, para que el administrador lo vea y decida.
     *
     * ⚠️ Y se marca sólo cuando hay EVENTO del proveedor. Sin noticias no hay
     * discrepancia: hay silencio, que es otra cosa.
     */
    const discrepancias = [];
    const sinDiscrepancia = [];

    /*
     * Los partidos a los que ESTE ciclo le mueve la hora. Se avisa de ellos
     * FUERA de la transacción: avisar dentro contaría un cambio que todavía
     * puede deshacerse.
     */
    const movidos = [];

    /*
     * Las discrepancias «hacia adelante» de las que todavía NO se ha avisado.
     * Como esa dirección no cambia nada, hace falta la marca de la migración 017
     * para no avisar cada minuto.
     */
    const discrepanciasNuevas = [];

    for (const partido of partidos) {
      const evento = cache.get(claves.get(partido.id))?.evento || null;
      const previo = anteriores.get(partido.id);

      if (evento) {
        const suya = horaDelEvento(evento);
        const nuestra = partido.api_date || '';

        if (suya && nuestra && suya !== nuestra) {
          discrepancias.push({ id: partido.id, suya });
        } else {
          /*
           * Vuelven a coincidir —o el proveedor dejó de decir una hora—: el
           * aviso se retira solo. Nadie tiene que cerrarlo a mano.
           *
           * ⚠️ Antes esto se decidía leyendo `partido.fecha_proveedor`, y para
           * eso hubo que pedir esa columna en `partidosDe`… que es el camino de
           * lectura de media aplicación. Sin la migración corrida, todo lo que
           * lee partidos respondió 500. Ahora la pregunta «¿había aviso?» va en
           * el `WHERE` del UPDATE, que sí está protegido.
           */
          sinDiscrepancia.push(partido.id);
        }
      }

      if (!evento) {
        // Sin noticias del proveedor: lo que hubiera se queda. Si no había
        // nada, se deja la fila vacía para que la pantalla pinte el partido.
        if (previo) continue;
        filas.push({
          partidoId: partido.id, marcador1: null, marcador2: null,
          estado: 'PROGRAMADO', minuto: null, fecha: partido.api_date || '',
          origen: 'api', bloqueadoFinal: false
        });
        continue;
      }

      /*
       * ============================================================
       * ⛔ UN RESULTADO DEFINITIVO NO SE VUELVE A TOCAR. NUNCA.
       * ============================================================
       *
       * Da igual de dónde viniera: si el partido terminó y su resultado quedó
       * fijado, esa fila es historia de la quiniela y deja de depender del
       * proveedor para siempre.
       *
       * Antes la condición era `bloqueadoFinal && origen === 'manual'`, así que
       * **un partido terminado con resultado del API se seguía reescribiendo en
       * cada ciclo**. No aportaba nada —ya no se consulta a un partido TC— y
       * abría el agujero de verdad: si el proveedor respondía 200 con un evento
       * degradado, el marcador bueno se machacaba con nulos. La caída del API
       * estaba cubierta por la caché; **la respuesta MALA no**.
       *
       * Ahora lo pasado está a salvo, y una caída o un error del proveedor sólo
       * pueden afectar a lo que está por jugarse o jugándose.
       */
      if (previo?.bloqueadoFinal) continue;

      const invertido =
        eventos.normalizarEquipo(evento.match_hometeam_name) === eventos.normalizarEquipo(partido.equipo2) &&
        eventos.normalizarEquipo(evento.match_awayteam_name) === eventos.normalizarEquipo(partido.equipo1);

      const estadoPartido = eventos.obtenerEstadoPartido(evento, { apiStatus: partido.api_status });
      const marcador = eventos.obtenerMarcador90Minutos(evento, estadoPartido);

      const nuevo1 = invertido ? marcador.marcador2 : marcador.marcador1;
      const nuevo2 = invertido ? marcador.marcador1 : marcador.marcador2;

      /*
       * ⛔ EL SINCRONIZADOR PUEDE MEJORAR UN DATO, NUNCA EMPEORARLO.
       *
       * El proveedor a veces responde 200 con un evento degradado: el partido
       * está ahí pero sin marcador. Escribirlo tal cual **borraba un marcador
       * bueno y lo dejaba en nulo**, y con él los puntos de esa jornada.
       *
       * Si lo que llega no trae marcador y lo que hay sí, se conserva lo que
       * hay. El estado y el minuto sí se actualizan: eso siempre es
       * información nueva.
       */
      const sinMarcadorNuevo = nuevo1 === null || nuevo2 === null;
      const previoTeniaMarcador = previo && previo.marcador1 !== null && previo.marcador2 !== null;
      const conservar = sinMarcadorNuevo && previoTeniaMarcador;

      filas.push({
        partidoId: partido.id,
        marcador1: conservar ? previo.marcador1 : nuevo1,
        marcador2: conservar ? previo.marcador2 : nuevo2,
        estado: estadoPartido.estado,
        minuto: estadoPartido.minuto,
        fecha: partido.api_date || '',
        origen: 'api',
        bloqueadoFinal: estadoPartido.estado === 'TC'
      });
    }

    /*
     * Las discrepancias de hora, de una vez y antes de los marcadores.
     *
     * ⛔ `fecha_proveedor_desde` SÓLO se pone si estaba vacío —el `COALESCE`—,
     * así que conserva el momento en que la discrepancia EMPEZÓ. Si se
     * refrescara en cada ciclo nunca llegaría a «llevar dos horas» y el aviso
     * no saldría jamás: el guion correría cada minuto y el reloj volvería a
     * cero cada minuto.
     *
     * ⚠️ Y NO se toca `api_date`. Es lo único que esta función tiene prohibido
     * hacer con esta información; el comentario de arriba explica por qué.
     */
    /*
     * ⛔ Y ESTO NO PUEDE TUMBAR LA SINCRONIZACIÓN DE MARCADORES.
     *
     * Las migraciones de este proyecto se corren A MANO en el editor de Neon:
     * no hay ejecutor automático. Así que existe una ventana real en la que el
     * código nuevo está desplegado y la migración 016 todavía no se ha corrido,
     * y entonces estas dos consultas fallan con «column does not exist».
     *
     * Sin este `try`, ese fallo tumbaría la transacción entera y **dejarían de
     * entrar los marcadores oficiales de todas las jornadas** por un aviso
     * decorativo. El orden de importancia es claro: los marcadores son el
     * producto; el aviso de la hora es una ayuda.
     *
     * ⚠️ Pero se GRITA en el registro, no se traga en silencio: un aviso que
     * nunca aparece no se nota, y la causa —una migración sin correr— no se
     * adivina. Es el mismo criterio que los fallos por partido de abajo, que se
     * registran con nombre y motivo y no tumban la jornada.
     */
    /*
     * ⛔ SAVEPOINT, Y UN `try` A SECAS NO HABRÍA SERVIDO.
     *
     * En PostgreSQL un error ABORTA LA TRANSACCIÓN ENTERA: capturarlo en
     * JavaScript no la resucita, y todas las consultas siguientes responden
     * «current transaction is aborted», que es el eco del fallo de verdad y no
     * un fallo nuevo. Está escrito en §C de la bitácora desde la Entrada 035,
     * donde costó dos vueltas enteras.
     *
     * Con un punto de guardado, el fallo deshace SÓLO estas dos consultas y la
     * transacción sigue viva para escribir los marcadores, que es lo que no se
     * puede perder.
     */
    try {
      await c.query('SAVEPOINT marca_hora_proveedor');

      for (const d of discrepancias) {
        await c.query(
          `UPDATE partidos
              SET fecha_proveedor = $2,
                  fecha_proveedor_desde = COALESCE(fecha_proveedor_desde, $3)
            WHERE id = $1`,
          [d.id, d.suya, ahora]);
      }

      /*
       * Los que coinciden, en UNA consulta y sólo si había algo que retirar.
       *
       * ⚠️ El `AND fecha_proveedor IS NOT NULL` es lo que sustituye a leer la
       * columna antes: sin él habría que saber de fuera si había aviso, y para
       * eso hacía falta pedirla en la consulta de lectura que comparte media
       * aplicación. Aquí no escribe nada cuando no hay nada que borrar.
       */
      if (sinDiscrepancia.length) {
        await c.query(
          /*
           * ⭐ `fecha_proveedor_avisado_en` TAMBIÉN se limpia aquí, y es lo que
           * hace que un desacuerdo NUEVO vuelva a avisar. Sin esta línea, el
           * primer aviso de un partido sería el único de su vida: si el
           * proveedor se corrige y mañana vuelve a discrepar, la marca seguiría
           * puesta y nadie se enteraría. Un aviso que sólo funciona una vez es
           * peor que ninguno, porque se cuenta como si funcionara.
           */
          `UPDATE partidos
              SET fecha_proveedor = NULL,
                  fecha_proveedor_desde = NULL,
                  fecha_proveedor_avisado_en = NULL
            WHERE id = ANY($1::uuid[]) AND fecha_proveedor IS NOT NULL`,
          [sinDiscrepancia]);
      }

      await c.query('RELEASE SAVEPOINT marca_hora_proveedor');
    } catch (error) {
      await c.query('ROLLBACK TO SAVEPOINT marca_hora_proveedor').catch(() => {});
      console.error(
        '  · no se pudo anotar la hora del proveedor en "' + jornadaNombre + '": '
        + error.message
        + '\n    ⚠️ Si dice «column ... does not exist», falta correr'
        + ' db/migraciones/016-fecha-del-proveedor.sql en Neon.'
        + '\n    Los marcadores siguen entrando; lo que no sale es el aviso de la hora.');
    }

    /*
     * ============================================================================
     * ⛔⛔ CUANDO EL PROVEEDOR MUEVE UN PARTIDO HACIA ATRÁS, SE APLICA SOLO
     * ============================================================================
     *
     * EL CASO REAL, 29 de noviembre de 2026. Tres partidos de la Jornada15
     * estaban guardados para el DOMINGO 15:00 y el proveedor decía desde el
     * **viernes 27 a la 01:20** que eran el SÁBADO. Se jugaron el sábado, el
     * sistema los cerró bien —al empezar, por el estado— y **varias personas se
     * quedaron sin poder llenar su quiniela**: la pantalla les decía domingo.
     *
     * ⚠️ El aviso existía y llevaba más de 24 horas puesto. Pero vivía en la
     * pantalla de «Armar jornadas», y para verlo había que ir a mirar.
     *
     * ----------------------------------------------------------------------------
     * POR QUÉ ESTO NO CONTRADICE LA DECISIÓN DE LA ENTRADA 123
     * ----------------------------------------------------------------------------
     *
     * La 123 dejó escrito que «la hora del proveedor NO se aplica nunca sola», y
     * esa regla sigue viva **para la dirección que la motivó**. Su razón fue
     * literal: aplicarla *«habría reabierto los pronósticos de un partido en el
     * minuto 71»*, con Marco viéndolo por televisión.
     *
     * ⭐ REABRIR ES MOVER LA HORA HACIA ADELANTE. La regla se escribió más amplia
     * que su propio motivo, y las dos direcciones no son simétricas:
     *
     *   · hacia ADELANTE → reabre pronósticos de algo ya cerrado. Prohibido,
     *     igual que antes. Sólo se anota y se avisa.
     *   · hacia ATRÁS    → cierra antes, que es lo que va a pasar igual cuando
     *     el proveedor dé el partido por empezado. Lo único que cambia es que
     *     la pantalla deja de mentir **mientras todavía se puede llenar**.
     *
     * ----------------------------------------------------------------------------
     * LAS TRES CONDICIONES, Y LA TERCERA ES LA QUE PROTEGE
     * ----------------------------------------------------------------------------
     *
     * 1. El proveedor dice una hora MÁS TEMPRANA que la nuestra.
     * 2. Lleva `HORAS_PARA_AVISAR_FECHA` diciéndolo (el mismo umbral del aviso:
     *    deja fuera el ruido de una lectura suelta).
     * 3. ⛔ La hora nueva **sigue estando por delante con margen**.
     *
     * La tercera existe porque **mover hacia atrás es irreversible en la
     * práctica**: en cuanto los pronósticos se cierran y se hacen visibles,
     * reabrir es justo lo que prohíben la 123 y el pestillo de la 125. Si el
     * proveedor se equivoca y decimos «era hace una hora», cerramos a TODO el
     * mundo al instante y sin vuelta atrás — peor que el problema que esto
     * arregla, que sólo afectó a quien esperó.
     *
     * ⭐ Y en esa ventana aplicarlo no gana nada: si el partido de verdad
     * empezó, el estado del proveedor ya lo está cerrando por la regla de
     * siempre.
     *
     * ⭐ Con margen, en cambio, SIEMPRE QUEDA TIEMPO DE DESHACERLO, y deshacerlo
     * es mover la hora hacia adelante — lo que dispara el pestillo y pide
     * confirmación. El diseño se cierra sobre sí mismo.
     *
     * ----------------------------------------------------------------------------
     * ⭐ Y NO PUEDE OSCILAR
     * ----------------------------------------------------------------------------
     *
     * Al aplicar la hora, las dos coinciden, así que `fecha_proveedor` y
     * `fecha_proveedor_desde` se limpian aquí mismo y el reloj de las dos horas
     * vuelve a cero. Si el proveedor se desdice, su hora pasa a ser MÁS TARDE
     * que la nuestra → dirección prohibida → sólo aviso. Cada afirmación del
     * proveedor puede mover un partido hacia atrás **una sola vez**.
     *
     * ⚠️ Limpiar `avisado_en` y `notificado_en` no es un detalle: es lo que hace
     * que la notificación de los 15 minutos salga a la hora BUENA. En el caso
     * del 29 de noviembre salió el domingo a las 14:45, para partidos jugados el
     * sábado — avisó un día tarde y con la hora equivocada.
     *
     * ⚠️ Con SAVEPOINT por lo mismo que el bloque de arriba: las migraciones de
     * este proyecto se corren a mano, y un «column does not exist» aquí no puede
     * tumbar la entrada de los marcadores, que son el producto.
     */
    try {
      await c.query('SAVEPOINT aplicar_hora_proveedor');

      /*
       * Se eligen primero y se mueven después, en vez de un UPDATE con
       * RETURNING, porque el aviso necesita la hora VIEJA y después del UPDATE
       * ya no existe en ninguna parte.
       *
       * ⚠️ `api_date` es TEXTO en hora de Costa Rica (`YYYY-MM-DD HH:MM`), así
       * que estas comparaciones son alfabéticas — y funcionan **sólo** porque el
       * formato lleva ceros a la izquierda. El límite del margen se construye
       * con `comoApiDate`, que es la única función que sabe pasar un `Date` a
       * ese formato: calcularlo a mano aquí serían las 6 horas de desfase de la
       * Entrada 086 esperando a que alguien las reintroduzca.
       */
      const limite = comoApiDate(new Date(ahora.getTime() + MS_PARA_AVISAR_FECHA));
      const desdeMaximo = new Date(ahora.getTime() - MS_PARA_AVISAR_FECHA);

      const { rows: candidatos } = await c.query(
        /*
         * ⛔ `SELECT *` Y NO LA LISTA DE COLUMNAS, y no es pereza.
         *
         * Nombrar `fecha_proveedor` en un SELECT explícito es lo que tumbó
         * media aplicación el 10 de octubre de 2026 en una base sin migrar
         * (Entrada 124), y hay un centinela que lo prohíbe — me lo rechazó al
         * escribir esto. La regla del proyecto: esas columnas se leen con
         * `SELECT *`, que no falla si no están, o no se leen.
         *
         * ⚠️ El `WHERE` sí puede nombrarlas: va dentro de este punto de
         * guardado, así que una columna que falte se queda en un aviso en el
         * registro y no se lleva por delante los marcadores.
         */
        `SELECT *
           FROM partidos
          WHERE jornada_id = $1
            AND fecha_proveedor IS NOT NULL
            AND fecha_proveedor < api_date
            AND fecha_proveedor_desde <= $2
            AND fecha_proveedor > $3`,
        [jornadaId, desdeMaximo, limite]);

      if (candidatos.length) {
        await c.query(
          `UPDATE partidos
              SET api_date = fecha_proveedor,
                  fecha_proveedor = NULL,
                  fecha_proveedor_desde = NULL,
                  fecha_proveedor_avisado_en = NULL,
                  compartido_en = NULL,
                  avisado_en = NULL,
                  notificado_en = NULL
            WHERE id = ANY($1::uuid[])`,
          [candidatos.map(c => c.id)]);

        /* El aviso previo de la jornada también se rearma, como en `guardar`. */
        await c.query('UPDATE jornadas SET avisado_2h_en = NULL WHERE id = $1', [jornadaId]);

        /*
         * La hora VIEJA sale de `api_date` leído ANTES del UPDATE, y la nueva
         * de `fecha_proveedor`. Después del UPDATE la vieja no existe en
         * ninguna parte, y el aviso la necesita para decir «de X a Y».
         */
        movidos.push(...candidatos.map(c => ({
          equipo1: c.equipo1, equipo2: c.equipo2,
          vieja: c.api_date, nueva: c.fecha_proveedor
        })));
      }

      /*
       * ==========================================================================
       * ⛔ Y LA OTRA MITAD: CUANDO EL PROVEEDOR LA ATRASA, SÓLO SE AVISA
       * ==========================================================================
       *
       * Esta dirección NO se aplica nunca sola, y el motivo sigue siendo el de
       * la entrada 123: reabriría los pronósticos de un partido ya cerrado. Lo
       * único que se puede hacer es decírselo a quien pueda arreglarlo.
       *
       * ⚠️ PERO AVISAR NO CAMBIA NADA, así que la discrepancia sigue aquí en el
       * ciclo siguiente — y el ciclo corre cada minuto. Sin la marca de la
       * migración 017, esto mandaría una notificación y un correo POR MINUTO
       * hasta que alguien tocara la hora. Un aviso así se silencia el primer
       * día, y con él se pierden los que importan.
       *
       * ⭐ Se avisa UNA VEZ POR EPISODIO. Si el proveedor cambia de una hora
       * equivocada a otra, no se repite: es el mismo desacuerdo y el
       * administrador ya sabe que tiene que mirarlo. Lo que reinicia la cuenta
       * es que las horas vuelvan a coincidir, y entonces la marca se limpia con
       * las otras dos.
       */
      const { rows: porAvisar } = await c.query(
        /*
         * `SELECT *` por lo mismo que arriba: nombrar columnas de las
         * migraciones 016 y 017 en un SELECT explícito es lo que tumbó media
         * aplicación en octubre, y hay un centinela que lo prohíbe.
         */
        `SELECT *
           FROM partidos
          WHERE jornada_id = $1
            AND fecha_proveedor IS NOT NULL
            AND fecha_proveedor > api_date
            AND fecha_proveedor_desde <= $2
            AND fecha_proveedor_avisado_en IS NULL
            /*
             * ⛔ Y EL PARTIDO TIENE QUE ESTAR TODAVÍA POR JUGARSE.
             *
             * Esto se descubrió comprobando la migración en producción, el 1 de
             * diciembre de 2026: había **13 discrepancias viejas acumuladas**,
             * de partidos de noviembre ya terminados, todas sin avisar. Sin esta
             * línea, el primer despliegue habría mandado una ráfaga de trece
             * avisos sobre partidos que acabaron hacía semanas — justo el ruido
             * que este aviso existe para no ser, el día uno.
             *
             * ⭐ Y además no tendría sentido: el aviso pide una acción —ir a
             * corregir la hora— y en un partido terminado no hay nada que
             * corregir, porque los pronósticos cerraron hace semanas. Un aviso
             * que no se puede atender es ruido con cara de información.
             *
             * ⚠️ Se compara con NUESTRA hora, no con la del proveedor: es la que
             * decide el cierre, y por tanto la que dice si un administrador
             * todavía puede hacer algo.
             */
            AND api_date > $3`,
        [jornadaId, desdeMaximo, comoApiDate(ahora)]);

      if (porAvisar.length) {
        await c.query(
          `UPDATE partidos SET fecha_proveedor_avisado_en = $2
            WHERE id = ANY($1::uuid[])`,
          [porAvisar.map(p => p.id), ahora]);

        discrepanciasNuevas.push(...porAvisar.map(p => ({
          equipo1: p.equipo1, equipo2: p.equipo2,
          nuestra: p.api_date, suya: p.fecha_proveedor
        })));
      }

      await c.query('RELEASE SAVEPOINT aplicar_hora_proveedor');
    } catch (error) {
      await c.query('ROLLBACK TO SAVEPOINT aplicar_hora_proveedor').catch(() => {});
      console.error(
        '  · no se pudo aplicar la hora del proveedor en "' + jornadaNombre + '": '
        + error.message
        + '\n    ⚠️ Si dice «column ... does not exist», falta correr'
        + ' db/migraciones/016-fecha-del-proveedor.sql en Neon.'
        + '\n    Los marcadores siguen entrando; lo que no pasa es el movimiento de hora.');
    }

    /*
     * ⚠️ Los fallos por partido se registran aquí, con nombre y motivo, y NO
     * tumban la jornada. Antes un solo valor que la base rechazara dejaba sin
     * actualizar todos los partidos —también los correctos— y el registro sólo
     * decía «Error sincronizando "Jornada1"», sin decir cuál ni por qué.
     */
    const escritura = await oficialesMod.escribir(c, quinielaId, contenedor, filas);

    for (const fallo of escritura.fallos) {
      const partido = partidos.find(p => p.id === fallo.partidoId);
      console.error(
        `  · no se pudo guardar "${partido?.equipo1 ?? '?'} vs ${partido?.equipo2 ?? '?'}" `
        + `de "${jornadaNombre}": ${fallo.motivo}`);
    }

    const nuevos = await oficialesMod.mapaDe(c, jornadaId);
    const cambiaronPuntos = oficialesMod.puntosPuedenHaberCambiado(anteriores, nuevos);

    /*
     * ⛔ ¿HA TERMINADO ALGÚN PARTIDO EN ESTA PASADA? LAS TRIVIAS LO NECESITAN.
     *
     * Una trivia se resuelve cuando su partido termina. Pero en cuanto termina,
     * su fixture deja de pedir consultas —`proxima_consulta` pasa a nulo— así
     * que si era lo último vivo, el horizonte de la tregua salta al tope y las
     * trivias se resolverían **hasta seis horas tarde**.
     *
     * ⚠️ La tregua no puede verlo por su cuenta: la tabla de trivias lleva RLS
     * y consultarla obligaría a recorrer las quinielas activas una por una,
     * justo el coste que ese módulo existe para evitar. Así que lo avisa quien
     * sí lo sabe, que es este ciclo.
     */
    const algoTermino = [...nuevos.entries()].some(([id, o]) =>
      o.estado === 'TC' && anteriores.get(id)?.estado !== 'TC');

    return {
      ok: true, escritos: filas.length, cambiaronPuntos, algoTermino,
      movidos, discrepanciasNuevas
    };
  });

  /*
   * Fuera de la transacción: pedirlo dentro no aportaría nada —es una variable
   * en memoria— y un fallo aquí no debe deshacer unos marcadores ya escritos.
   */
  if (resultado.ok && resultado.algoTermino) {
    tregua.pedirPasada(Date.now() + MARGEN_TRIVIAS_MS);
  }

  /*
   * ⛔ EL AVISO DE QUE SE MOVIÓ UNA HORA, FUERA DE LA TRANSACCIÓN.
   *
   * Dentro contaría un cambio que todavía puede deshacerse, y un correo no se
   * puede «rollbackear». Mismo criterio que la pasada de las trivias de arriba.
   *
   * ⚠️ `require` AQUÍ DENTRO, no arriba. `aviso-hora` necesita `notificaciones`
   * y `correo`, y este módulo ya está en el centro del grafo de requires: un
   * ciclo al cargar dejaría medio `module.exports` en `undefined` sin fallar de
   * forma reconocible. Cargarlo cuando se usa evita la pregunta entera, y hay
   * precedente en `src/rutas/admin.js`.
   *
   * ⭐ Y un fallo al avisar NO puede tumbar la sincronización: la hora ya está
   * aplicada y los marcadores escritos. Si el correo falla, se grita y se sigue.
   */
  if (resultado.ok && resultado.movidos?.length) {
    require('./aviso-hora')
      .anunciarMovimientos(quinielaId, jornadaNombre, resultado.movidos)
      .catch(error => {
        console.error(
          '  · no se pudo avisar del cambio de hora en "' + jornadaNombre + '": '
          + error.message
          + '\n    ⚠️ La hora SÍ se movió; lo que falló es el aviso.');
      });
  }

  /*
   * ⚠️ Y el aviso de la dirección que NO se aplica. Va aparte del de arriba a
   * propósito: son dos hechos distintos —«moví esto» y «esto no cuadra y lo
   * tienes que mirar tú»— y juntarlos en un mensaje haría que el segundo
   * pareciera informativo cuando pide una acción.
   *
   * ⛔ Si esto falla, la marca de «ya avisé» YA ESTÁ PUESTA, así que no se
   * reintentará: el aviso de ese episodio se pierde. Se grita fuerte por eso.
   * Ponerla después del envío tendría el problema simétrico y peor —avisar en
   * bucle si el envío va lento— y entre perder un aviso y mandar mil, se
   * prefiere perderlo.
   */
  if (resultado.ok && resultado.discrepanciasNuevas?.length) {
    require('./aviso-hora')
      .anunciarDiscrepancias(quinielaId, jornadaNombre, resultado.discrepanciasNuevas)
      .catch(error => {
        console.error(
          '  · no se pudo avisar de la hora que no cuadra en "' + jornadaNombre + '": '
          + error.message
          + '\n    ⚠️ Y la marca de «ya avisé» quedó puesta, así que ESTE aviso'
          + ' no se reintenta. La discrepancia sigue visible en Armar jornadas.');
      });
  }

  if (!resultado.ok || !resultado.cambiaronPuntos) {
    /*
     * El documento se reescribe siempre —el minuto en vivo tiene que llegar a
     * las pantallas— pero recalcular la tabla no. Un 0-0 que sigue 0-0 llamaba
     * noventa veces seguidas a rehacer una clasificación idéntica, y eso pasa
     * en el rato de más tráfico de la semana.
     */
    if (resultado.ok) metricas.syncsSinCambioDePuntos += 1;
    return resultado;
  }

  const { rows: [q] } = await db.consulta(
    'SELECT configuracion FROM quinielas WHERE id = $1', [quinielaId]);

  await rankingMod.actualizar(quinielaId, jornadaNombre, q?.configuracion?.puntuacion);

  return resultado;
}

module.exports = {
  CERROJO_SYNC, TTL_CERROJO_SYNC_MS, TIMEOUT_CICLO_SYNC_MS, CONCURRENCIA_MAXIMA_API,
  metricas, reiniciarMetricas,
  conVigilante, conLimiteDeConcurrencia,
  censar, refrescarPendientes, ejecutarCiclo, tick,
  reescribirJornadaDesdeCache
};
