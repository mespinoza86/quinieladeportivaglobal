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

/**
 * Manda el aviso. Nunca lanza: un fallo aquí no puede deshacer una hora que ya
 * está aplicada ni unos marcadores ya escritos.
 *
 * @returns {{notificaciones:number, correos:number, administradores:number}}
 */
async function anunciarMovimientos(quinielaId, jornadaNombre, movidos, {
  enviarPush = null,
  enviarCorreo = null
} = {}) {
  const cuenta = { notificaciones: 0, correos: 0, administradores: 0 };
  if (!movidos?.length) return cuenta;

  const admins = await administradoresDe(quinielaId);
  cuenta.administradores = admins.length;

  if (!admins.length) {
    /*
     * ⚠️ No es un caso imposible: una quiniela puede quedarse sin propietario
     * activo. Se grita, porque si nadie recibe el aviso de que una hora se
     * movió sola, el movimiento es invisible — y eso es peor que no moverla.
     */
    console.error(
      '  ⚠️ se movió la hora de ' + movidos.length + ' partido(s) en "'
      + jornadaNombre + '" y la quiniela NO TIENE administradores activos a'
      + ' quien avisar.');
    return cuenta;
  }

  const quiniela = await nombreDe(quinielaId);
  const mensaje = redactar(jornadaNombre, movidos);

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
      console.error('  · falló la notificación del cambio de hora:', error.message);
    }
  }

  /* ---------- El correo ---------- */

  const correo = enviarCorreo || cargarCorreo();
  if (correo) {
    for (const admin of admins) {
      if (!admin.correo) continue;
      try {
        await correo({
          para: admin.correo,
          nombre: admin.nombre || '',
          quiniela,
          jornada: jornadaNombre,
          movidos,
          resumen: mensaje.lista
        });
        cuenta.correos += 1;
      } catch (error) {
        /* Uno que falle no puede impedir que los demás reciban el suyo. */
        console.error('  · no se pudo mandar el correo del cambio de hora:', error.message);
      }
    }
  }

  return cuenta;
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

function cargarCorreo() {
  try {
    return require('./correo').enviarCambioDeHora;
  } catch { return null; }
}

module.exports = {
  CAPACIDAD_QUE_ARREGLA_HORAS,
  administradoresDe, redactar, anunciarMovimientos
};
