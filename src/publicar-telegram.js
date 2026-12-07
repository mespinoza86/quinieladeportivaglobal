/*
 * ============================================================================
 * QUÉ SE PUBLICA EN EL GRUPO DE TELEGRAM, Y CUÁNDO
 * ============================================================================
 *
 * Marco, 6 de diciembre de 2026: «quiero las tres: resultado final, tablas
 * después de cada partido —pero tabla de jornada—, y al cerrar jornada tabla de
 * jornada y tabla general». Empezamos con un GRUPO CERRADO (sólo escriben los
 * administradores y el bot); quizá luego un canal, que para el bot es igual.
 *
 * Cada pasada del planificador mira tres cosas, EN ESTE ORDEN:
 *
 *   1. PRONÓSTICOS: partidos que ya empezaron y no se publicaron. Un mensaje
 *      por hora de arranque: los partidos simultáneos van juntos.
 *   2. FINALES: partidos terminados sin publicar. Marcador y la tabla
 *      PROVISIONAL de su jornada.
 *   3. CIERRE: jornadas terminadas sin publicar. Tabla de la jornada y tabla
 *      general, y ese mensaje se fija arriba.
 *
 * El orden importa: si un partido empieza y termina entre dos pasadas (Render
 * dormido, Telegram caído), el grupo recibe igualmente los pronósticos ANTES
 * que el resultado, y el resultado antes que el cierre.
 *
 * ============================================================================
 * ⛔ SE MARCA DESPUÉS DE ENVIAR
 * ============================================================================
 *
 * Mismo criterio que el aviso por correo de `compartir.js`: si se marcara antes
 * y Telegram fallara, ese resultado no saldría nunca y nadie lo notaría. Al
 * revés, lo peor que pasa es un mensaje repetido si la base falla justo entre
 * el envío y la marca. Un repetido se ve y se borra; un hueco no se ve.
 *
 * ============================================================================
 * ⛔ SÓLO LO QUE EMPEZÓ DESPUÉS DE VINCULAR EL GRUPO
 * ============================================================================
 *
 * `configuracion.telegram.desde` es cuándo se vinculó. Todo lo anterior tiene
 * las marcas en NULL —la migración 018 las creó vacías para tres meses de
 * jornadas— y sin este corte el primer minuto publicaría la temporada entera.
 *
 * ⚠️ Una corrección de marcador DESPUÉS de publicar no se re-publica (v1). El
 * grupo se queda con lo que se publicó; la tabla de la aplicación sí cambia.
 */
'use strict';

const db = require('./db');
const telegram = require('./telegram');
const compartir = require('./compartir');
const ranking = require('./ranking');
const quinielasMod = require('./quinielas');
const { repartirPuestos } = require('./puntuacion');
const { comoApiDate } = require('./fechas');

/*
 * La regla de cómo se pinta un marcador —raya si no hay, candado si está
 * oculto— es la MISMA que en la pantalla de compartir. Se carga el mismo
 * archivo en vez de copiarla: dos copias de una regla acaban diciendo cosas
 * distintas.
 */
require('../private/js/marcador-visible');
const { marcadorVisible } = globalThis;

const { escaparHtml: h } = telegram;

/** Nombres largos se recortan: en un teléfono la tabla no puede pasar de ~28 columnas. */
const ANCHO_MAXIMO_NOMBRE = 14;

/* ==================== La configuración ==================== */

/**
 * El grupo vinculado a una quiniela, o null.
 *
 * ⚠️ Sin `desde` válido NO se publica nada: es el freno del alud (ver arriba),
 * y un grupo vinculado a mano sin fecha es justo el caso en que se olvidaría.
 */
function grupoDe(configuracion) {
  const t = configuracion?.telegram;
  if (!t?.chatId) return null;
  const desde = new Date(t.desde);
  if (Number.isNaN(desde.getTime())) return null;
  return { chatId: String(t.chatId), desde };
}

/* ==================== El formato ==================== */

function recortar(nombre) {
  const s = String(nombre ?? '');
  return s.length > ANCHO_MAXIMO_NOMBRE ? `${s.slice(0, ANCHO_MAXIMO_NOMBRE - 1)}…` : s;
}

/** Ancho de columna para una lista de nombres, ya recortados. */
function anchoDe(nombres) {
  return Math.max(1, ...nombres.map(n => recortar(n).length));
}

function hora(apiDate) {
  return String(apiDate ?? '').split(' ')[1] || '';
}

/**
 * Los pronósticos de un partido, alineados.
 *
 * ⛔ Respeta `oculto`: aquí siempre llega en `false`, porque `paraCompartir`
 * sólo devuelve partidos que ya empezaron. Pero si un día eso se afloja, este
 * es el último sitio que impide publicar un pronóstico antes de tiempo.
 */
function bloquePronosticos(partido) {
  const ancho = anchoDe(partido.pronosticos.map(p => p.jugador));
  const lineas = partido.pronosticos.map(p => {
    const nombre = recortar(p.jugador).padEnd(ancho);
    const sinNada = !p.oculto && (p.marcador1 === null || p.marcador1 === undefined)
      && (p.marcador2 === null || p.marcador2 === undefined);
    const marcador = sinNada
      ? 'sin pronóstico'
      : `${marcadorVisible(p.marcador1, p.oculto)} - ${marcadorVisible(p.marcador2, p.oculto)}`;
    return `${h(nombre)}  ${h(marcador)}`;
  });
  return `<b>${h(partido.equipo1)} vs ${h(partido.equipo2)}</b>\n<pre>${lineas.join('\n')}</pre>`;
}

/**
 * Una tabla de posiciones: puesto, nombre, puntos.
 *
 * Tres columnas y no más: lo que cabe en la pantalla de un teléfono sin que
 * Telegram parta las líneas. El desglose está en la aplicación.
 */
function tabla(titulo, filas) {
  if (!filas.length) return `<b>${h(titulo)}</b>\n<i>sin jugadores</i>`;
  const ancho = anchoDe(filas.map(f => f.jugador));
  const anchoPts = Math.max(...filas.map(f => String(f.puntos).length));
  const lineas = filas.map(f =>
    `${String(f.puesto).padStart(2)}. ${recortar(f.jugador).padEnd(ancho)}  ${String(f.puntos).padStart(anchoPts)}`);
  return `<b>${h(titulo)}</b>\n<pre>${h(lineas.join('\n'))}</pre>`;
}

function lineaFinal(p) {
  const anulado = p.marcador1 === null || p.marcador1 === undefined
    || p.marcador2 === null || p.marcador2 === undefined;
  return anulado
    ? `${h(p.equipo1)} vs ${h(p.equipo2)}: <i>sin marcador (no se jugó o se anuló)</i>`
    : `${h(p.equipo1)} <b>${p.marcador1} - ${p.marcador2}</b> ${h(p.equipo2)}`;
}

/** La general ordenada como la pinta la aplicación: total, y a igualdad, nombre. */
function filasGenerales(tablaGeneral) {
  const filas = Object.entries(tablaGeneral || {}).map(([jugador, fila]) => ({
    jugador, puntos: Number(fila?.total) || 0
  }));
  filas.sort((a, b) => b.puntos - a.puntos || a.jugador.localeCompare(b.jugador));
  return repartirPuestos(filas);
}

/* ==================== El envío ==================== */

/**
 * Manda una lista de bloques al grupo, en tantos mensajes como hagan falta.
 *
 * Devuelve el identificador del ÚLTIMO mensaje (el que se fija) o null si algo
 * falló. Si Telegram dice que el grupo cambió de identificador —pasa al
 * cerrarlo, ver `telegram.enviar`—, se guarda el nuevo y se reintenta una vez.
 */
async function mandar(ctx, bloques, { enviar }) {
  let ultimo = null;
  for (const html of telegram.partirEnMensajes(bloques)) {
    let r = await enviar(ctx.chatId, html);
    if (!r.ok && r.migrarA) {
      await guardarChatId(ctx.quinielaId, r.migrarA);
      console.log(`[telegram] el grupo de "${ctx.nombre}" cambió de identificador; actualizado.`);
      ctx.chatId = r.migrarA;
      r = await enviar(ctx.chatId, html);
    }
    if (!r.ok) {
      console.error(`[telegram] no salió el mensaje de "${ctx.nombre}": ${telegram.ocultarToken(r.motivo)}`);
      return null;
    }
    ultimo = r.messageId ?? ultimo;
  }
  return ultimo ?? true;
}

async function guardarChatId(quinielaId, chatId) {
  await db.consulta(
    `UPDATE quinielas
        SET configuracion = jsonb_set(configuracion, '{telegram,chatId}', to_jsonb($2::text))
      WHERE id = $1`,
    [quinielaId, String(chatId)]);
}

async function marcarPartidos(quinielaId, columna, ids, ahora) {
  /* La columna no viene de fuera: es una de estas dos, y se comprueba. */
  if (!['telegram_pronosticos_en', 'telegram_final_en'].includes(columna)) {
    throw new Error(`columna de marca desconocida: ${columna}`);
  }
  return db.enQuiniela(quinielaId, c => c.query(
    `UPDATE partidos SET ${columna} = $2 WHERE id = ANY($1::uuid[]) AND ${columna} IS NULL`,
    [ids, ahora]));
}

/* ==================== 1. Pronósticos al empezar ==================== */

async function publicarPronosticos(ctx, { ahora, enviar }) {
  const { grupos } = await compartir.paraCompartir(ctx.quinielaId, { ahora });
  if (!grupos.length) return 0;

  const ids = grupos.flatMap(g => g.partidoIds);
  const pendientes = await db.enQuiniela(ctx.quinielaId, async c => {
    const { rows } = await c.query(
      `SELECT id FROM partidos
        WHERE id = ANY($1::uuid[]) AND telegram_pronosticos_en IS NULL AND api_date >= $2`,
      [ids, ctx.desdeTexto]);
    return new Set(rows.map(f => f.id));
  });

  let publicados = 0;

  /* `paraCompartir` da lo más reciente primero; al grupo le llega en orden. */
  for (const grupo of [...grupos].reverse()) {
    const partidos = grupo.partidos.filter(p => pendientes.has(p.id));
    if (!partidos.length) continue;

    const cabecera = `⚽ <b>${h(grupo.jornada)}</b> · empezó a las ${h(hora(grupo.apiDate))}\n<i>Los pronósticos de todos:</i>`;
    const ok = await mandar(ctx, [cabecera, ...partidos.map(bloquePronosticos)], { enviar });
    if (!ok) return publicados;

    await marcarPartidos(ctx.quinielaId, 'telegram_pronosticos_en', partidos.map(p => p.id), ahora);
    publicados += partidos.length;
  }

  return publicados;
}

/* ==================== 2. Finales, con la tabla provisional ==================== */

async function publicarFinales(ctx, { ahora, enviar }) {
  const terminados = await db.enQuiniela(ctx.quinielaId, async c => {
    const { rows } = await c.query(`
      SELECT p.id, p.equipo1, p.equipo2, p.api_date, p.orden,
             jor.id AS jornada_id, jor.nombre AS jornada, jor.secuencia,
             jor.telegram_cierre_en,
             rop.marcador1, rop.marcador2
        FROM partidos p
        JOIN jornadas jor ON jor.id = p.jornada_id
        JOIN resultados_oficiales_partidos rop ON rop.partido_id = p.id
       WHERE (rop.estado = 'TC' OR rop.bloqueado_final = true)
         AND p.telegram_final_en IS NULL
         AND p.api_date >= $1
       ORDER BY jor.secuencia, p.api_date, p.orden`,
      [ctx.desdeTexto]);
    return rows;
  });
  if (!terminados.length) return 0;

  const porJornada = new Map();
  for (const f of terminados) {
    if (!porJornada.has(f.jornada_id)) porJornada.set(f.jornada_id, { nombre: f.jornada, cierrePublicado: Boolean(f.telegram_cierre_en), partidos: [] });
    porJornada.get(f.jornada_id).partidos.push(f);
  }

  let publicados = 0;

  for (const jornada of porJornada.values()) {
    const clasificacion = await ranking.clasificacionDeJornada(ctx.quinielaId, jornada.nombre, ctx.opcionesRanking);
    if (!clasificacion) continue;

    const plural = jornada.partidos.length > 1;
    const bloques = [`🏁 <b>${plural ? 'Finales' : 'Final'}</b> · ${h(jornada.nombre)}\n${jornada.partidos.map(lineaFinal).join('\n')}`];

    /*
     * ⚠️ Si con este partido TERMINA la jornada, la tabla no va aquí: va en el
     * cierre, que sale en esta misma pasada justo después. Ponerla en los dos
     * sería la misma tabla dos veces seguidas, una llamada «provisional» siendo
     * ya definitiva.
     */
    if (clasificacion.estado === 'confirmada' && !jornada.cierrePublicado) {
      bloques.push('<i>Con esto termina la jornada. Las tablas, en el siguiente mensaje.</i>');
    } else {
      bloques.push(tabla(`Tabla de ${jornada.nombre} (provisional)`, clasificacion.clasificacion));
    }

    const ok = await mandar(ctx, bloques, { enviar });
    if (!ok) return publicados;

    await marcarPartidos(ctx.quinielaId, 'telegram_final_en', jornada.partidos.map(p => p.id), ahora);
    publicados += jornada.partidos.length;
  }

  return publicados;
}

/* ==================== 3. El cierre de la jornada ==================== */

async function publicarCierres(ctx, { ahora, enviar, fijar }) {
  /*
   * ⚠️ El corte por `desde` mira el ÚLTIMO partido de la jornada. Una jornada
   * que empezó antes de vincular el grupo y termina después sí se cierra en el
   * grupo: su final es nuevo, y la tabla general también.
   */
  const candidatas = await db.enQuiniela(ctx.quinielaId, async c => {
    const { rows } = await c.query(`
      SELECT jor.id, jor.nombre
        FROM jornadas jor
       WHERE jor.telegram_cierre_en IS NULL
         AND (SELECT max(p.api_date) FROM partidos p WHERE p.jornada_id = jor.id) >= $1
       ORDER BY jor.secuencia`,
      [ctx.desdeTexto]);
    return rows;
  });

  let publicados = 0;

  for (const jornada of candidatas) {
    const clasificacion = await ranking.clasificacionDeJornada(ctx.quinielaId, jornada.nombre, ctx.opcionesRanking);
    if (!clasificacion || clasificacion.estado !== 'confirmada') continue;

    const general = await ranking.tablaGeneral(ctx.quinielaId, ctx.opcionesRanking);

    const bloques = [
      `🏆 <b>Cierre de ${h(jornada.nombre)}</b>`,
      tabla(`Tabla de ${jornada.nombre}`, clasificacion.clasificacion),
      tabla('Tabla general', filasGenerales(general.tabla))
    ];

    const ultimo = await mandar(ctx, bloques, { enviar });
    if (!ultimo) return publicados;

    await db.enQuiniela(ctx.quinielaId, c => c.query(
      'UPDATE jornadas SET telegram_cierre_en = $2 WHERE id = $1 AND telegram_cierre_en IS NULL',
      [jornada.id, ahora]));
    publicados += 1;

    /*
     * Fijar es un extra: si falla —el bot no tiene ese permiso— el cierre ya
     * salió y ya está marcado. Reintentarlo sería volver a publicarlo.
     */
    if (typeof ultimo === 'number') {
      const f = await fijar(ctx.chatId, ultimo);
      if (!f.ok) console.error(`[telegram] no se pudo fijar el cierre de "${ctx.nombre}": ${telegram.ocultarToken(f.motivo)}`);
    }
  }

  return publicados;
}

/* ==================== Todas las quinielas ==================== */

/**
 * Una pasada por todas las quinielas activas con grupo vinculado.
 *
 * Cada quiniela va en su propio try: un grupo borrado o un bot expulsado de
 * una quiniela no puede dejar sin resultados a las demás.
 */
async function publicarDeTodas({ ahora = new Date(), enviar = telegram.enviar, fijar = telegram.fijar } = {}) {
  const { rows: quinielas } = await db.consulta(
    `SELECT id, nombre, configuracion FROM quinielas WHERE estado = 'activa'`);

  const total = { quinielas: 0, pronosticos: 0, finales: 0, cierres: 0 };

  for (const q of quinielas) {
    const grupo = grupoDe(q.configuracion);
    if (!grupo) continue;
    total.quinielas += 1;

    const ctx = {
      quinielaId: q.id,
      nombre: q.nombre,
      chatId: grupo.chatId,
      desdeTexto: comoApiDate(grupo.desde),
      opcionesRanking: {
        puntuacionActual: q.configuracion?.puntuacion || quinielasMod.PUNTUACION_POR_DEFECTO,
        incluirExpulsados: q.configuracion?.incluirExpulsadosEnRanking !== false
      }
    };

    try {
      total.pronosticos += await publicarPronosticos(ctx, { ahora, enviar });
      total.finales += await publicarFinales(ctx, { ahora, enviar });
      total.cierres += await publicarCierres(ctx, { ahora, enviar, fijar });
    } catch (error) {
      console.error(`[telegram] error publicando "${q.nombre}": ${telegram.ocultarToken(error.message)}`);
    }
  }

  return total;
}

module.exports = {
  publicarDeTodas,
  grupoDe, bloquePronosticos, tabla, lineaFinal, filasGenerales
};
