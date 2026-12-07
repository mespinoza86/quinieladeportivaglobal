/*
 * ============================================================================
 * EL TRANSPORTE A TELEGRAM: lo único de la aplicación que habla con su API
 * ============================================================================
 *
 * Marco, 6 de diciembre de 2026: quería los resultados en el grupo de forma
 * automática. WhatsApp no lo permite gratis ni sin riesgo —su API de grupos pide
 * insignia oficial y grupos de ocho, y las librerías no oficiales arriesgan el
 * bloqueo del número—. La API de bots de Telegram sí: un bot añadido a un grupo
 * publica cuando quiere, sin coste, sin plantillas y sin número de teléfono.
 *
 * Aquí sólo se ENVÍA. Qué publicar y cuándo lo decide `publicar-telegram.js`.
 *
 * ============================================================================
 * ⛔ EL TOKEN VA DENTRO DE LA DIRECCIÓN, Y ESO LO HACE FÁCIL DE FILTRAR
 * ============================================================================
 *
 * La API de Telegram autentica con `https://api.telegram.org/bot<TOKEN>/…`. Con
 * el token, cualquiera puede publicar en el grupo como si fuera la quiniela.
 * Y el token está en la URL, que es justo lo que muchos errores de red incluyen
 * en su mensaje. Un `console.error(error.message)` descuidado lo dejaría en el
 * registro de Render.
 *
 * Por eso TODO lo que sale de aquí hacia un registro pasa por `ocultarToken`, y
 * hay una prueba que lo exige.
 *
 * ⚠️ El token vive en la variable de entorno `TELEGRAM_BOT_TOKEN` de Render.
 * Nunca en el repositorio, que es público.
 *
 * ============================================================================
 * LO QUE TELEGRAM LIMITA
 * ============================================================================
 *
 * · 20 mensajes por minuto en un mismo grupo (su FAQ oficial). Aquí salen unos
 *   pocos al día, y los partidos simultáneos van agrupados en uno.
 * · 4.096 caracteres por mensaje. `partirEnMensajes` reparte por bloques
 *   completos, sin cortar nunca una tabla por la mitad.
 */
'use strict';

const API = 'https://api.telegram.org';

/** Por debajo de los 4.096 de Telegram, con margen para el HTML de formato. */
const MAXIMO_CARACTERES = 3800;

/** Cuánto se espera a Telegram antes de darlo por caído. */
const TIEMPO_MAXIMO_MS = 15000;

function token() {
  return process.env.TELEGRAM_BOT_TOKEN || '';
}

/** Sin token no hay nada que hacer, y quien llama sale antes de tocar nada. */
function hayToken() {
  return Boolean(token());
}

/**
 * Quita el token de cualquier texto que vaya a un registro o a una respuesta.
 *
 * Se aplica a TODO mensaje de error, no sólo a los que «podrían» llevarlo:
 * adivinar cuáles lo llevan es la forma de olvidarse de uno.
 */
function ocultarToken(texto) {
  const t = token();
  const s = String(texto ?? '');
  return t ? s.split(t).join('‹token›') : s;
}

/*
 * ⚠️ La fuente se puede sustituir, igual que la del proveedor de partidos
 * (`proveedor.usarFuente`): las pruebas NO salen a la red. Recibe el método de
 * la API y el cuerpo, y devuelve lo que devolvería Telegram.
 */
let fuente = null;

function usarFuente(nueva) {
  fuente = nueva;
}

async function llamar(metodo, cuerpo) {
  if (fuente) return fuente(metodo, cuerpo);

  let respuesta;
  try {
    respuesta = await fetch(`${API}/bot${token()}/${metodo}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(TIEMPO_MAXIMO_MS)
    });
  } catch (error) {
    /* La red, no Telegram: se devuelve como un «no» y se reintenta luego. */
    return { ok: false, description: ocultarToken(error.message), error_code: 0 };
  }

  try {
    return await respuesta.json();
  } catch {
    return { ok: false, description: `Telegram respondió ${respuesta.status} sin JSON`, error_code: respuesta.status };
  }
}

/**
 * Publica un mensaje en HTML.
 *
 * Devuelve `{ ok: true, messageId }` o `{ ok: false, motivo, migrarA? }`. Nunca
 * lanza: quien llama decide si reintenta, y un fallo aquí no puede tumbar el
 * latido del planificador.
 *
 * ============================================================================
 * ⚠️ `migrarA`: CUANDO EL GRUPO CAMBIA DE IDENTIFICADOR
 * ============================================================================
 *
 * Un grupo básico de Telegram se convierte en «supergrupo» al tocar ciertos
 * ajustes —entre ellos, justamente, quitar a los miembros el permiso de
 * escribir—, y al hacerlo CAMBIA DE IDENTIFICADOR. Telegram contesta entonces
 * con `migrate_to_chat_id`. Se devuelve para que quien llama guarde el nuevo y
 * reintente: sin eso, el grupo dejaría de recibir resultados para siempre justo
 * el día que Marco lo cerró.
 */
async function enviar(chatId, html, { silencioso = false } = {}) {
  const r = await llamar('sendMessage', {
    chat_id: chatId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    disable_notification: silencioso
  });

  if (r?.ok) return { ok: true, messageId: r.result?.message_id ?? null };

  const migrarA = r?.parameters?.migrate_to_chat_id;
  return {
    ok: false,
    motivo: ocultarToken(`${r?.error_code ?? '?'} ${r?.description ?? 'sin descripción'}`),
    ...(migrarA ? { migrarA: String(migrarA) } : {})
  };
}

/**
 * Fija un mensaje arriba del grupo.
 *
 * ⚠️ Sin avisar a nadie (`disable_notification`): el mensaje que se fija ya
 * sonó al publicarse, y que suene dos veces es justo el ruido que hace que la
 * gente silencie el grupo.
 */
async function fijar(chatId, messageId) {
  if (!messageId) return { ok: false, motivo: 'sin identificador de mensaje' };
  const r = await llamar('pinChatMessage', {
    chat_id: chatId, message_id: messageId, disable_notification: true
  });
  return r?.ok ? { ok: true } : { ok: false, motivo: ocultarToken(`${r?.error_code ?? '?'} ${r?.description ?? ''}`) };
}

/**
 * Los grupos y canales donde está el bot, según las últimas novedades.
 *
 * Sirve para VINCULAR: cuando Marco añade el bot a un grupo, Telegram manda un
 * aviso `my_chat_member` con el identificador del grupo, y es la forma de
 * saberlo sin que nadie tenga que copiar números raros.
 *
 * ⚠️ Telegram guarda esas novedades unas 24 horas, así que hay que vincular
 * pronto después de añadir el bot. Si no aparece, basta con quitarlo y volver a
 * añadirlo.
 */
async function chatsRecientes() {
  const r = await llamar('getUpdates', { allowed_updates: ['my_chat_member', 'message'] });
  if (!r?.ok) return { ok: false, motivo: ocultarToken(r?.description ?? 'sin respuesta') };

  const vistos = new Map();
  for (const u of r.result || []) {
    const chat = u.my_chat_member?.chat || u.message?.chat;
    if (!chat || chat.type === 'private') continue;
    vistos.set(String(chat.id), {
      chatId: String(chat.id),
      titulo: chat.title || '(sin título)',
      tipo: chat.type,
      /* Si se puede saber, si el bot es administrador: sin eso no puede publicar en un grupo cerrado. */
      estadoDelBot: u.my_chat_member?.new_chat_member?.status || null
    });
  }
  return { ok: true, chats: [...vistos.values()] };
}

/* ==================== El formato ==================== */

/**
 * Escapa lo que va dentro del HTML de Telegram.
 *
 * ⛔ Los nombres de jugadores y de equipos vienen de fuera. Un jugador que se
 * llame «A<b>» rompería el mensaje entero —Telegram lo rechaza con un 400 si el
 * HTML no cuadra— y ese partido no se publicaría nunca. Sólo hacen falta estos
 * tres: Telegram no reconoce más entidades.
 */
function escaparHtml(texto) {
  return String(texto ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Reparte bloques en mensajes que quepan, sin cortar nunca un bloque.
 *
 * ⚠️ Un bloque es una unidad que no se puede partir —una tabla entera, los
 * pronósticos de un partido— porque cortar a mitad de un `<pre>` deja HTML roto
 * y Telegram rechaza el mensaje. Si un bloque solo ya no cabe, se manda solo y
 * que Telegram decida: es preferible un error visible a un trozo de tabla.
 */
function partirEnMensajes(bloques, maximo = MAXIMO_CARACTERES) {
  const mensajes = [];
  let actual = '';
  for (const bloque of bloques.filter(Boolean)) {
    const candidato = actual ? `${actual}\n\n${bloque}` : bloque;
    if (candidato.length <= maximo || !actual) {
      actual = candidato;
    } else {
      mensajes.push(actual);
      actual = bloque;
    }
  }
  if (actual) mensajes.push(actual);
  return mensajes;
}

module.exports = {
  MAXIMO_CARACTERES,
  hayToken, ocultarToken, usarFuente,
  enviar, fijar, chatsRecientes,
  escaparHtml, partirEnMensajes
};
