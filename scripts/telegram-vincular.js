/*
 * ============================================================================
 * VINCULAR UNA QUINIELA CON SU GRUPO DE TELEGRAM (Entrada 145)
 * ============================================================================
 *
 * Tres usos:
 *
 *   node scripts/telegram-vincular.js
 *       Lista los grupos donde está el bot y las quinielas activas. No escribe.
 *
 *   node scripts/telegram-vincular.js <quiniela> <chatId>
 *       Manda un mensaje de prueba al grupo y, SÓLO si llega, guarda en la
 *       quiniela `configuracion.telegram = { chatId, desde: ahora }`.
 *
 *   node scripts/telegram-vincular.js --desvincular <quiniela>
 *       Quita el grupo. La quiniela deja de publicar en el siguiente minuto.
 *
 * <quiniela> es el nombre exacto o el identificador.
 *
 * ⚠️ Necesita en el entorno (o en .env, que NO se sube) TELEGRAM_BOT_TOKEN y
 * DATABASE_URL. Escribe en la base de PRODUCCIÓN si DATABASE_URL apunta ahí.
 *
 * ⛔ `desde` = ahora: sólo se publica lo que empiece DESPUÉS de vincular. Es lo
 * que impide que el primer minuto publique la temporada entera.
 */
'use strict';

require('dotenv').config();

const db = require('../src/db');
const telegram = require('../src/telegram');

async function buscarQuiniela(clave) {
  const { rows } = await db.consulta(
    `SELECT id, nombre, estado, configuracion FROM quinielas
      WHERE id::text = $1 OR nombre = $1`,
    [clave]);
  if (rows.length !== 1) {
    throw new Error(rows.length
      ? `«${clave}» coincide con ${rows.length} quinielas; usa el identificador.`
      : `No hay ninguna quiniela «${clave}».`);
  }
  return rows[0];
}

async function listar() {
  const r = await telegram.chatsRecientes();
  if (!r.ok) {
    console.log(`No se pudo preguntar a Telegram: ${r.motivo}`);
  } else if (!r.chats.length) {
    console.log('El bot no ha visto ningún grupo en las últimas 24 horas.');
    console.log('Quítalo del grupo y vuelve a añadirlo, y corre esto otra vez.');
  } else {
    console.log('Grupos donde está el bot:');
    for (const c of r.chats) {
      console.log(`  ${c.chatId}  «${c.titulo}»  (${c.tipo}${c.estadoDelBot ? `, bot: ${c.estadoDelBot}` : ''})`);
    }
  }

  const { rows } = await db.consulta(
    `SELECT id, nombre, configuracion->'telegram' AS telegram
       FROM quinielas WHERE estado = 'activa' ORDER BY nombre`);
  console.log('\nQuinielas activas:');
  for (const q of rows) {
    const t = q.telegram ? `→ grupo ${q.telegram.chatId} desde ${q.telegram.desde}` : '(sin grupo)';
    console.log(`  ${q.id}  «${q.nombre}»  ${t}`);
  }
}

async function vincular(clave, chatId) {
  const q = await buscarQuiniela(clave);
  if (q.estado !== 'activa') throw new Error(`«${q.nombre}» no está activa (${q.estado}).`);

  /* Primero la prueba: si el bot no puede escribir, no se guarda nada. */
  const prueba = await telegram.enviar(chatId,
    `✅ Este grupo queda vinculado a la quiniela <b>${telegram.escaparHtml(q.nombre)}</b>.\n`
    + 'Aquí saldrán los pronósticos al empezar cada partido, los resultados con la tabla de la jornada, '
    + 'y al cerrar cada jornada su tabla y la general.',
    { silencioso: true });

  let destino = String(chatId);
  if (!prueba.ok && prueba.migrarA) {
    destino = prueba.migrarA;
    const otra = await telegram.enviar(destino, '✅ Vinculado (el grupo cambió de identificador).', { silencioso: true });
    if (!otra.ok) throw new Error(`Telegram no aceptó el mensaje: ${otra.motivo}`);
  } else if (!prueba.ok) {
    throw new Error(`Telegram no aceptó el mensaje de prueba: ${prueba.motivo}. `
      + '¿Está el bot en el grupo y es administrador?');
  }

  const desde = new Date().toISOString();
  await db.consulta(
    `UPDATE quinielas
        SET configuracion = configuracion || jsonb_build_object('telegram', jsonb_build_object('chatId', $2::text, 'desde', $3::text))
      WHERE id = $1`,
    [q.id, destino, desde]);

  console.log(`Vinculada «${q.nombre}» al grupo ${destino}, desde ${desde}.`);
}

async function desvincular(clave) {
  const q = await buscarQuiniela(clave);
  await db.consulta(`UPDATE quinielas SET configuracion = configuracion - 'telegram' WHERE id = $1`, [q.id]);
  console.log(`«${q.nombre}» ya no publica en Telegram.`);
}

async function principal() {
  if (!telegram.hayToken()) throw new Error('Falta TELEGRAM_BOT_TOKEN en el entorno.');
  db.iniciar();

  const args = process.argv.slice(2);
  if (args[0] === '--desvincular' && args[1]) return desvincular(args[1]);
  if (args.length === 2) return vincular(args[0], args[1]);
  if (args.length === 0) return listar();
  throw new Error('Uso: telegram-vincular.js [<quiniela> <chatId> | --desvincular <quiniela>]');
}

principal()
  .catch(error => {
    console.error(telegram.ocultarToken(error.message));
    process.exitCode = 1;
  })
  .finally(() => db.cerrar().catch(() => {}));
