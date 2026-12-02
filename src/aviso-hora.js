/*
 * ============================================================================
 * AVISAR A LOS ADMINISTRADORES DE QUE SE MOVIÓ LA HORA DE UN PARTIDO
 * ============================================================================
 *
 * EL CASO QUE LO PIDIÓ, 29 de noviembre de 2026. Tres partidos guardados para
 * el domingo que el proveedor daba el sábado desde el viernes de madrugada. El
 * aviso existía —y llevaba más de 24 horas puesto— pero vivía en la pantalla de
 * «Armar jornadas»: **para verlo había que ir a mirar**, y varias personas se
 * quedaron sin poder llenar su quiniela.
 *
 * Así que ahora el sincronizador mueve la hora solo cuando el proveedor la
 * adelanta (ver el bloque largo en `src/sincronizador.js`), y esto es lo que lo
 * CUENTA. ⚠️ No pide permiso: informa de lo que ya hizo, con el antes y el
 * después, para que un administrador pueda revertirlo si sabe algo que el
 * proveedor no sabe.
 *
 * ----------------------------------------------------------------------------
 * POR QUÉ POR NOTIFICACIÓN **Y** POR CORREO
 * ----------------------------------------------------------------------------
 *
 * ⛔ El correo solo no basta, y hay prueba en este proyecto: el CI estuvo
 * **cinco corridas en rojo durante un mes** mandando correos que llegaban y que
 * nadie leyó como lo que eran (Entrada 130). La notificación es la que se ve; el
 * correo es el respaldo y el que queda para buscarlo después.
 *
 * ⚠️ Los dos envíos se INYECTAN para que las pruebas no salgan a la red. Es el
 * mismo criterio que `notificaciones.notificarDeTodas`.
 */
'use strict';

const db = require('./db');
const notificaciones = require('./notificaciones');
const permisos = require('./permisos');
const { parseFechaPartidoCostaRica } = require('./fechas');

/*
 * ⭐ QUIÉN RECIBE EL AVISO SE DEDUCE DEL PERMISO, NO SE ESCRIBE A MANO.
 *
 * Esto nació como `['propietario', 'admin_jornadas']` escrito aquí, y el
 * centinela de `test/architecture.test.js` lo rechazó — con razón: `rolesCon`
 * devuelve **tres** roles, porque `admin` también puede escribir jornadas. Un
 * administrador se habría quedado sin el aviso y nadie lo habría notado.
 *
 * Preguntarlo por la capacidad en vez de por el nombre significa que el día que
 * se añada un rol que pueda arreglar horas, este aviso le llega solo.
 */
const CAPACIDAD_QUE_ARREGLA_HORAS = 'jornadas.escribir';

/**
 * Quiénes son los administradores de una quiniela, con su correo y su nombre.
 *
 * ⚠️ `membresias` NO lleva RLS —se consulta por `quiniela_id` a secas— y
 * `usuarios` tampoco. Por eso esto puede ser una consulta directa sin contexto
 * de quiniela; si alguna de las dos pasara a llevarlo, aquí empezarían a salir
 * cero filas EN SILENCIO y el aviso no se mandaría nunca.
 */
async function administradoresDe(quinielaId) {
  const { rows } = await db.consulta(
    `SELECT u.id, u.username AS nombre, u.email AS correo
       FROM membresias m
       JOIN usuarios u ON u.id = m.usuario_id
      WHERE m.quiniela_id = $1
        AND m.estado = 'activo'
        AND m.rol = ANY($2::text[])`,
    [quinielaId, permisos.rolesCon(CAPACIDAD_QUE_ARREGLA_HORAS)]);

  return rows;
}

/** El nombre de la quiniela, para que el aviso diga de cuál habla. */
async function nombreDe(quinielaId) {
  const { rows: [q] } = await db.consulta(
    'SELECT nombre FROM quinielas WHERE id = $1', [quinielaId]);
  return q?.nombre || '';
}

/**
 * El texto, en una sola función porque la notificación y el correo tienen que
 * decir lo MISMO. Dos redacciones del mismo hecho acaban divergiendo.
 */
function redactar(jornadaNombre, movidos) {
  const uno = movidos.length === 1;

  const lista = movidos
    .map(m => `${m.equipo1} vs ${m.equipo2}: de ${m.vieja} a ${m.nueva}`)
    .join(' · ');

  return {
    titulo: uno
      ? 'Un partido cambió de hora'
      : `${movidos.length} partidos cambiaron de hora`,
    /*
     * ⭐ El cuerpo dice QUÉ se hizo y POR QUÉ, no «revisa la jornada». Un aviso
     * que obliga a abrir la aplicación para saber si importa es el aviso que
     * acabas ignorando — que es exactamente cómo nació este problema.
     */
    cuerpo: `En ${jornadaNombre}, ${uno ? 'el partido' : 'los partidos'} se `
      + `adelantó según el proveedor y ya ${uno ? 'quedó movido' : 'quedaron movidos'}: `
      + `${lista}. Si no es correcto, puedes cambiarlo en Armar jornadas.`,
    lista
  };
}

/*
 * ============================================================================
 * ⚠️ «ESO SON SEIS HORAS, QUE SUELE SER SU FALLO DE HUSO»
 * ============================================================================
 *
 * De las 16 discrepancias registradas entre septiembre y diciembre de 2026,
 * **13 eran de +6 o +7 horas exactas**. Costa Rica es UTC−6 todo el año, así que
 * eso es el proveedor devolviendo UTC pese a que la llamada le pide
 * `timezone=America/Costa_Rica` — se midió en directo el 29 de noviembre.
 *
 * ⛔ NO SE SILENCIAN, y es una decisión, no una omisión. Un reajuste real de
 * seis horas es posible —un partido que pasa de la tarde a la noche— y
 * esconderlo sería esconder justo lo que este aviso existe para contar.
 *
 * ⭐ Lo que se hace es DECIRLO en el mensaje. Marco decide en dos segundos en
 * vez de en dos minutos, y no se pierde nada. Es la opción que eligió él
 * teniendo los números delante.
 *
 * ⚠️ Y es una SOSPECHA, no un diagnóstico: el texto dice «suele ser», no «es».
 */
const HORAS_SOSPECHOSAS_DE_HUSO = [6, 7];

/** Diferencia en horas entre dos `api_date`, o null si no se puede calcular. */
function diferenciaEnHoras(nuestra, suya) {
  const a = parseFechaPartidoCostaRica(nuestra);
  const b = parseFechaPartidoCostaRica(suya);
  if (!a || !b) return null;
  return (b.getTime() - a.getTime()) / 3600000;
}

/**
 * El texto del aviso de «el proveedor dice otra hora y NO se aplica sola».
 *
 * ⭐ Dice qué hay que hacer —mirarlo— porque esta dirección no se arregla sola.
 * Y dice cuánta diferencia hay, que es el dato con el que se decide.
 */
function redactarDiscrepancias(jornadaNombre, discrepancias) {
  const uno = discrepancias.length === 1;

  const lineas = discrepancias.map(d => {
    const horas = diferenciaEnHoras(d.nuestra, d.suya);
    const sospechosa = horas !== null
      && Number.isInteger(horas)
      && HORAS_SOSPECHOSAS_DE_HUSO.includes(horas);

    return `${d.equipo1} vs ${d.equipo2}: nosotros ${d.nuestra}, el proveedor `
      + `${d.suya}`
      + (sospechosa
        ? ` (son ${horas} horas exactas, que suele ser su fallo de huso horario)`
        : '');
  });

  return {
    titulo: uno
      ? 'El proveedor dice otra hora'
      : `El proveedor dice otra hora en ${discrepancias.length} partidos`,
    cuerpo: `En ${jornadaNombre}: ${lineas.join(' · ')}. `
      /*
       * ⚠️ Hay que explicar por qué NO se aplicó solo, o la pregunta obvia es
       * «¿y por qué no lo arreglaste tú?» — y la respuesta importa: aplicarla
       * reabriría los pronósticos de un partido que ya cerró.
       */
      + 'Esta hora es MÁS TARDE que la nuestra, así que no se aplica sola: '
      + 'hacerlo reabriría los pronósticos de un partido ya cerrado. '
      + 'Revísalo en Armar jornadas y corrígelo si el proveedor tiene razón.',
    lista: lineas.join(' · ')
  };
}

/**
 * Manda el aviso. Nunca lanza: un fallo aquí no puede deshacer una hora que ya
 * está aplicada ni unos marcadores ya escritos.
 *
 * @returns {{notificaciones:number, correos:number, administradores:number}}
 */
async function anunciar(quinielaId, jornadaNombre, items, {
  redactor,
  correoDisponible,
  clave,
  queEs,
  enviarPush = null,
  enviarCorreo = null
} = {}) {
  const cuenta = { notificaciones: 0, correos: 0, administradores: 0 };
  if (!items?.length) return cuenta;

  const admins = await administradoresDe(quinielaId);
  cuenta.administradores = admins.length;

  if (!admins.length) {
    /*
     * ⚠️ No es un caso imposible: una quiniela puede quedarse sin propietario
     * activo. Se grita, porque si nadie recibe el aviso, el hecho es invisible
     * — y en el caso del movimiento automático eso es peor que no moverlo.
     */
    console.error(
      '  ⚠️ ' + queEs + ' en ' + items.length + ' partido(s) de "'
      + jornadaNombre + '" y la quiniela NO TIENE administradores activos a'
      + ' quien avisar.');
    return cuenta;
  }

  const quiniela = await nombreDe(quinielaId);
  const mensaje = redactor(jornadaNombre, items);

  /* ---------- La notificación ---------- */

  const push = enviarPush || cargarPush();
  if (push) {
    try {
      const contador = { notificaciones: 0, muertas: 0 };
      await notificaciones.repartir({
        quinielaId,
        usuarios: admins.map(a => a.id),
        mensaje: { titulo: mensaje.titulo, cuerpo: mensaje.cuerpo, url: '/jornadas.html' },
        enviar: push,
        quiniela,
        contador
      });
      cuenta.notificaciones = contador.notificaciones;
    } catch (error) {
      console.error('  · falló la notificación de la hora:', error.message);
    }
  }

  /* ---------- El correo ---------- */

  const correo = enviarCorreo || cargarCorreo(correoDisponible);
  if (correo) {
    for (const admin of admins) {
      if (!admin.correo) continue;
      try {
        await correo({
          para: admin.correo,
          nombre: admin.nombre || '',
          quiniela,
          jornada: jornadaNombre,
          [clave]: items,
          resumen: mensaje.lista
        });
        cuenta.correos += 1;
      } catch (error) {
        /* Uno que falle no puede impedir que los demás reciban el suyo. */
        console.error('  · no se pudo mandar el correo de la hora:', error.message);
      }
    }
  }

  return cuenta;
}

/**
 * «Moví la hora de este partido». Informa de algo YA HECHO.
 */
async function anunciarMovimientos(quinielaId, jornadaNombre, movidos, opciones = {}) {
  return anunciar(quinielaId, jornadaNombre, movidos, {
    redactor: redactar,
    correoDisponible: 'enviarCambioDeHora',
    clave: 'movidos',
    queEs: 'se movió la hora',
    ...opciones
  });
}

/**
 * «El proveedor dice otra hora y NO la apliqué». Pide una acción.
 *
 * ⚠️ Es un aviso distinto del de arriba, no una variante: aquel cuenta algo
 * hecho y éste pide que alguien mire. Mandarlos en el mismo mensaje haría que
 * el segundo pareciera informativo.
 */
async function anunciarDiscrepancias(quinielaId, jornadaNombre, discrepancias, opciones = {}) {
  return anunciar(quinielaId, jornadaNombre, discrepancias, {
    redactor: redactarDiscrepancias,
    correoDisponible: 'enviarDiscrepanciaDeHora',
    clave: 'discrepancias',
    queEs: 'el proveedor dice otra hora',
    ...opciones
  });
}

/*
 * ⚠️ Los dos cargadores van PEREZOSOS y entre `try`: en pruebas y en un entorno
 * sin claves VAPID ni correo configurado, exigirlos al cargar el módulo
 * convertiría «no hay avisos» en «no arranca».
 */
function cargarPush() {
  try {
    const push = require('./push');
    return push.hayClaves() ? push.enviar : null;
  } catch { return null; }
}

function cargarCorreo(cual) {
  try {
    return require('./correo')[cual] || null;
  } catch { return null; }
}

module.exports = {
  CAPACIDAD_QUE_ARREGLA_HORAS,
  HORAS_SOSPECHOSAS_DE_HUSO,
  administradoresDe, redactar, redactarDiscrepancias,
  anunciarMovimientos, anunciarDiscrepancias
};
