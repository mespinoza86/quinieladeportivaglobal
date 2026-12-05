'use strict';
/*
 * Vuelca la conversación entera a Markdown, desde el transcript real.
 *
 * ⚠️ NO reconstruye nada de memoria. Lo que no esté en el transcript no entra.
 *
 * ⛔ LO IMPORTANTE DE ESTE GUION ES LO QUE SEPARA, no lo que copia. Dentro del
 * transcript, cuatro clases de cosa llegan con `role: "user"` y **no las
 * escribió Marco**:
 *
 *   1. los resúmenes automáticos de compactación (`isCompactSummary`), que van
 *      en inglés y son larguísimos;
 *   2. las notificaciones de tareas de fondo (`promptSource: "system"`);
 *   3. los marcadores de imagen pegada y de interrupción;
 *   4. las envolturas del editor (`<ide_opened_file>`, `<ide_selection>`).
 *
 * La versión de septiembre de este volcado publicó las del grupo 1 **bajo el
 * nombre de Marco** antes de que él mismo lo notara. De ahí que aquí se
 * clasifique por `promptSource` y por `isCompactSummary`, que son datos del
 * transcript, y no por lo que parezca el texto.
 *
 * Lo que de verdad escribió Marco es `promptSource === 'sdk'`, y nada más.
 */
const fs = require('fs');
const readline = require('readline');

/*
 * ============================================================================
 * ⛔ `--previo`: LO QUE YA NO TIENE TRANSCRIPT NO SE PUEDE REGENERAR
 * ============================================================================
 *
 * El volcado del 22 de octubre de 2026 salió de DOS transcripts. El 4 de
 * diciembre sólo quedaba uno: el otro se había borrado, y con él la única copia
 * de la conversación del **1 de septiembre**, salvo la que vivía dentro del
 * propio `conversacion.md`.
 *
 * Regenerar a ciegas habría sobrescrito ese archivo con uno que empieza el 3 de
 * septiembre, y el día 1 se habría perdido para siempre sin que nada fallara.
 *
 * ⭐ Así que `--previo conversacion.md` copia del volcado anterior **los días
 * enteros anteriores al primer evento de los transcripts**, tal cual estaban, y
 * los marca como conservados. Como el archivo nuevo vuelve a llevarlos dentro,
 * la próxima regeneración con `--previo` los vuelve a conservar: se arrastran
 * solos, sin que nadie tenga que acordarse.
 *
 * ⚠️ Sólo días ENTEROS y estrictamente anteriores. Un día a medias —partido
 * entre un transcript perdido y uno vivo— se regenera desde el vivo, y lo que
 * tuviera del perdido se pierde: mezclar trozos de dos fuentes en un mismo día
 * podría duplicar o desordenar mensajes, y eso es peor que avisar.
 */
const argumentos = process.argv.slice(2);
let previo = null;
const iPrevio = argumentos.indexOf('--previo');
if (iPrevio >= 0) {
  previo = argumentos[iPrevio + 1];
  argumentos.splice(iPrevio, 2);
}

const [salida, ...archivos] = argumentos;
if (!salida || !archivos.length) {
  console.error('uso: node volcar-conversacion.js <salida.md> [--previo <volcado-anterior.md>] <transcript.jsonl...>');
  process.exit(2);
}

/* «1 de septiembre de 2026» -> 20260901, para comparar días sin zonas horarias. */
function diaComoNumero(texto) {
  const m = String(texto).match(/(\d{1,2}) de ([a-záéíóú]+) de (\d{4})/i);
  if (!m) return null;
  const mes = MESES.indexOf(m[2].toLowerCase());
  if (mes < 0) return null;
  return Number(m[3]) * 10000 + (mes + 1) * 100 + Number(m[1]);
}

/**
 * Los días del volcado anterior que son anteriores a `primerDia`, con su texto
 * tal cual y cuántos mensajes de cada uno traen.
 */
function diasConservados(rutaPrevio, primerDia) {
  if (!rutaPrevio) return [];
  const texto = fs.readFileSync(rutaPrevio, 'utf8');

  /*
   * Se corta en cada «## 📅 » y se descarta lo que hay antes del primero, que
   * es la cabecera del volcado viejo y NO se conserva: sus cifras eran suyas.
   * El final del último trozo se recorta en el pie («---» y «*Generado…*»).
   */
  const trozos = texto.split(/^## 📅 /m).slice(1);
  const conservados = [];
  for (const trozo of trozos) {
    const cabecera = trozo.split('\n')[0];
    const dia = diaComoNumero(cabecera);
    if (dia === null || dia >= primerDia) continue;
    const cuerpo = trozo.replace(/\n---\n\n\*Generado desde[\s\S]*$/, '').trimEnd();
    conservados.push({
      cabecera,
      cuerpo: '## 📅 ' + cuerpo,
      marco: (cuerpo.match(/^### 👤 Marco/gm) || []).length,
      claude: (cuerpo.match(/^### 🤖 Claude/gm) || []).length
    });
  }
  return conservados;
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
  'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

/*
 * ⚠️ Hora de Costa Rica (UTC−6, sin horario de verano), no la del servidor ni
 * la del lector. Es el mismo cuidado que §C exige en el resto del proyecto:
 * dar formato en la zona de quien corre el guion haría que el mismo transcript
 * produjera horas distintas en cada máquina.
 */
function enCostaRica(iso) {
  const d = new Date(new Date(iso).getTime() - 6 * 60 * 60 * 1000);
  return {
    dia: `${d.getUTCDate()} de ${MESES[d.getUTCMonth()]} de ${d.getUTCFullYear()}`,
    hora: `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
  };
}

const textoDe = contenido => {
  if (typeof contenido === 'string') return contenido;
  if (!Array.isArray(contenido)) return '';
  return contenido.filter(b => b.type === 'text').map(b => b.text || '').join('\n');
};

/*
 * Las envolturas de máquina se quitan: son del entorno, no de Marco.
 *
 * ⛔ Y LA DE `task-notification` ESTÁ AQUÍ POR UN MOTIVO QUE COSTÓ ENCONTRAR.
 *
 * Clasificar por `promptSource` parecía suficiente: 32 notificaciones llegaban
 * como `system` y se apartaban bien. Pero hay **37** en total, y **5 vienen
 * marcadas como `sdk`**, o sea indistinguibles de un mensaje escrito por Marco
 * si sólo se mira ese campo. Las cinco acabaron publicadas bajo su nombre en el
 * primer intento de este volcado, que es EXACTAMENTE el fallo que tuvo la
 * versión de septiembre.
 *
 * ⚠️ De ahí la regla: `promptSource` dice de dónde dice venir el mensaje, y el
 * CONTENIDO dice lo que es. Hacen falta los dos. Y se enumeraron todas las
 * envolturas presentes entre sus mensajes antes de filtrar, en vez de parchear
 * la que se vio primero: son estas tres y ninguna más.
 *
 * Se quita el envoltorio en vez de descartar el mensaje entero: si además
 * llevara texto suyo, ese texto se conserva.
 */
/*
 * ⭐ LO QUE MARCO PEGA SE CONSERVA, PERO SIN SU ENVOLTORIO.
 *
 * Desde noviembre de 2026 el entorno envuelve el texto pegado en
 * `<pasted_content id="…">`. Lo de dentro ES de Marco —el 14 de noviembre pegó
 * así dos pantallas de uso de Neon, y sin ellas no se entiende el diagnóstico
 * de la factura—, así que no se puede descartar. Pero la etiqueta y su id son
 * del entorno, y el id no significa nada para quien lee.
 *
 * Se presenta como un bloque de texto con una nota de que es pegado y no
 * escrito: no es lo mismo «Marco dijo esto» que «Marco enseñó esto».
 */
/*
 * ⚠️ La etiqueta de CIERRE también lleva el atributo —`</pasted_content id=…>`,
 * no `</pasted_content>`—. La primera versión exigía el cierre limpio, no
 * desenvolvió nada, y lo cazó `comprobar-volcado.js` con sus dos marcas. Por eso
 * el comprobador tiene esa envoltura en su lista.
 */
const desenvolverPegado = t => t.replace(
  /<pasted_content[^>]*>([\s\S]*?)<\/pasted_content[^>]*>/g,
  (_, dentro) => '\n*(texto que Marco pegó:)*\n\n```text\n'
    + dentro.trim().replace(/```/g, "'''") + '\n```\n');

const limpiar = t => desenvolverPegado(t)
  .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, '')
  .replace(/<ide_selection>[\s\S]*?<\/ide_selection>/g, '')
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
  .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '')
  .replace(/\[SYSTEM NOTIFICATION[\s\S]*?(?=\n\n|$)/g, '')
  .trim();

const TRAE_NOTIFICACION = /<task-notification>/;

const eventos = [];

/*
 * ⛔ LAS CIFRAS SALEN DE LA MISMA PASADA QUE ESCRIBE EL ARCHIVO, y eso importa.
 *
 * Contar con una sonda aparte daba números distintos cada vez: 1620, 1625,
 * 1626, 1627 para lo mismo. No era un fallo de las sondas — **el transcript
 * crece mientras se lee**, porque la sesión que lo analiza se va escribiendo
 * dentro de él. Creció de 63,4 a 63,6 MB en unos minutos.
 *
 * Así que una cifra medida en una pasada y un documento escrito en otra NO
 * concuerdan nunca. Se cuenta y se escribe a la vez, y lo que sale es un
 * retrato coherente de un instante.
 */
const cuenta = { marco: 0, claude: 0, herramientas: 0,
  marcadoresDeImagen: 0, imagenesIncrustadas: 0,
  interrupciones: 0, notificaciones: 0, resumenes: 0,
  /* Las que llegan con `promptSource: "sdk"`, o sea disfrazadas de Marco. */
  notificacionesDisfrazadas: 0,
  comandos: 0, pegados: 0, conservadosMarco: 0, conservadosClaude: 0 };

/*
 * ⭐ LOS COMANDOS QUE MARCO EJECUTA SON ACCIONES SUYAS, no ruido del entorno.
 *
 * `/model opus`, por ejemplo, llega sin `promptSource` y envuelto en
 * `<command-name>` y compañía. No son palabras de Marco —no van bajo su
 * nombre— pero SÍ son algo que hizo, y explica cosas: un cambio de modelo a
 * mitad de sesión cambia quién responde. Se dice qué comando fue.
 */
function comandoDe(texto) {
  const nombre = (texto.match(/<command-name>([^<]*)<\/command-name>/) || [])[1];
  if (!nombre) return null;
  const args = (texto.match(/<command-args>([^<]*)<\/command-args>/) || [])[1] || '';
  return (nombre.trim() + ' ' + args.trim()).trim();
}

(async () => {
  for (const archivo of archivos) {
    const rl = readline.createInterface({ input: fs.createReadStream(archivo), crlfDelay: Infinity });

    for await (const linea of rl) {
      if (!linea.trim()) continue;
      let j;
      try { j = JSON.parse(linea); } catch { continue; }
      if (!j.message || !j.timestamp) continue;
      if (j.isSidechain) continue;           // conversación de un subagente, no con Marco

      const m = j.message;
      const bloques = Array.isArray(m.content) ? m.content : [];

      if (j.type === 'user') {
        /*
         * ⚠️ Las imágenes se cuentan ANTES de descartar nada, y por separado de
         * los marcadores: son dos cosas distintas y confundirlas daba «6» o
         * «21» según cuál se mirara. Un bloque `image` es la imagen dentro del
         * transcript; un marcador `[Image: …]` es la nota de texto que la
         * acompaña. Ni uno ni otro es «cuántas veces pegó algo», así que se
         * dicen los dos y no se inventa un total.
         */
        if (bloques.some(b => b.type === 'image')) cuenta.imagenesIncrustadas++;

        // Un resultado de herramienta no es un mensaje.
        if (bloques.some(b => b.type === 'tool_result') || j.toolUseResult) continue;

        const bruto = textoDe(m.content).trim();
        if (!bruto) continue;

        if (j.isCompactSummary) {
          cuenta.resumenes++;
          eventos.push({ ts: j.timestamp, clase: 'resumen', texto: bruto });
          continue;
        }

        if (j.promptSource === 'system') {
          cuenta.notificaciones++;
          eventos.push({ ts: j.timestamp, clase: 'notificacion', texto: bruto });
          continue;
        }

        if (j.promptSource !== 'sdk') {
          /* Un comando que Marco ejecutó: acción suya, no palabras suyas. */
          const comando = comandoDe(bruto);
          if (comando) {
            cuenta.comandos++;
            eventos.push({ ts: j.timestamp, clase: 'comando', texto: comando });
            continue;
          }
          /* Imagen pegada, interrupción, u otra cosa del entorno. */
          if (/^\[Image/.test(bruto)) { cuenta.marcadoresDeImagen++; eventos.push({ ts: j.timestamp, clase: 'imagen' }); }
          else if (/interrupted/i.test(bruto)) { cuenta.interrupciones++; eventos.push({ ts: j.timestamp, clase: 'interrupcion' }); }
          else eventos.push({ ts: j.timestamp, clase: 'entorno', texto: bruto });
          continue;
        }

        /*
         * Una notificación disfrazada de `sdk` deja su nota de aviso, no un
         * mensaje de Marco. Si además traía texto suyo, el texto sigue abajo.
         */
        if (TRAE_NOTIFICACION.test(bruto)) {
          cuenta.notificaciones++;
          cuenta.notificacionesDisfrazadas++;
          eventos.push({ ts: j.timestamp, clase: 'notificacion' });
        }

        if (/<pasted_content/.test(bruto)) cuenta.pegados++;

        const texto = limpiar(bruto);
        if (!texto) continue;
        cuenta.marco++;
        eventos.push({ ts: j.timestamp, clase: 'marco', texto });
        continue;
      }

      if (j.type === 'assistant') {
        const herramientas = bloques.filter(b => b.type === 'tool_use').length;
        if (herramientas) {
          cuenta.herramientas += herramientas;
          eventos.push({ ts: j.timestamp, clase: 'herramientas', n: herramientas });
        }
        const texto = textoDe(m.content).trim();
        if (texto) {
          cuenta.claude++;
          eventos.push({ ts: j.timestamp, clase: 'claude', texto });
        }
      }
    }
  }

  eventos.sort((a, b) => new Date(a.ts) - new Date(b.ts));

  /* Las tandas de herramientas seguidas se juntan en una sola línea. */
  const juntados = [];
  for (const e of eventos) {
    const ultimo = juntados[juntados.length - 1];
    if (e.clase === 'herramientas' && ultimo && ultimo.clase === 'herramientas') {
      ultimo.n += e.n;
    } else {
      juntados.push({ ...e });
    }
  }

  const primera = enCostaRica(eventos[0].ts);
  const ultima = enCostaRica(eventos[eventos.length - 1].ts);

  /* Los días que sólo existen ya en el volcado anterior (ver `--previo`). */
  const conservados = diasConservados(previo, diaComoNumero(primera.dia));
  for (const d of conservados) {
    cuenta.conservadosMarco += d.marco;
    cuenta.conservadosClaude += d.claude;
  }
  const totalMarco = cuenta.marco + cuenta.conservadosMarco;
  const totalClaude = cuenta.claude + cuenta.conservadosClaude;
  const desde = conservados.length ? conservados[0].cabecera : primera.dia;

  const megas = archivos.reduce((s, a) => s + fs.statSync(a).size, 0) / 1024 / 1024;

  const out = [];
  out.push('# Conversación completa — Quiniela Deportiva Global');
  out.push('');
  out.push('> Volcado del diálogo de trabajo, extraído del transcript real y **no');
  out.push('> reconstruido de memoria**. Regenerado entero, no pegado por trozos.');
  out.push('');
  out.push(`**Periodo:** del ${desde} al ${ultima.dia}, hora de Costa Rica.`);
  out.push('');
  out.push(`**Qué contiene:** los **${totalMarco} mensajes de Marco** y las`);
  out.push(`**${totalClaude} respuestas escritas de Claude**, en orden, con su hora.`);
  if (conservados.length) {
    out.push('');
    out.push(`⚠️ De ellos, **${cuenta.conservadosMarco} de Marco y ${cuenta.conservadosClaude} de Claude** vienen del`);
    out.push(`volcado anterior y no del transcript: son ${conservados.length === 1 ? 'el día' : 'los días'}`);
    out.push(`**${conservados.map(d => d.cabecera).join(', ')}**, cuyo transcript ya no existe. Van marcados`);
    out.push('donde empiezan. Ver «Cómo se hizo este archivo» al final de la cabecera.');
  }
  out.push('');

  /*
   * ============================================================================
   * ⭐ CÓMO LEER ESTO, que es para lo que existe
   * ============================================================================
   *
   * Marco, 4 de diciembre de 2026: *«la idea es que si yo cierro todo y lo abro
   * de nuevo, leyendo conversacion.md y la bitácora, entiendas todo,
   * absolutamente todo»*. Así que la cabecera dice por dónde empezar y qué hay
   * en cada sitio, en vez de dejar que quien llegue lo deduzca de 1 MB.
   */
  out.push('## 🧭 Cómo leer esto junto con la bitácora');
  out.push('');
  out.push('Son dos archivos y cada uno contesta una cosa distinta:');
  out.push('');
  out.push('| Archivo | Qué contesta | Por dónde empezar |');
  out.push('|---|---|---|');
  out.push('| `avance_proyecto.md` | **Qué se hizo, por qué, y en qué estado quedó.** Es el registro del trabajo, con cada decisión razonada | El **PUNTO DE PARTIDA** de arriba, y sobre todo la tabla «📍 Dónde quedó todo». Luego la última entrada de la bitácora (§19) |');
  out.push('| `conversacion.md` (éste) | **Qué se habló**: lo que pidió Marco con sus palabras, lo que se le propuso, lo que decidió y lo que corrigió | El **índice por días** de abajo, para ir al tramo que interese |');
  out.push('');
  out.push('⭐ **Las decisiones de Marco están aquí con sus palabras**, y eso la bitácora sólo');
  out.push('lo cita. Cuando algo del código parezca raro —«¿por qué la hora del proveedor');
  out.push('se aplica sola en una dirección y no en la otra?»—, la respuesta suele estar en');
  out.push('cómo lo pidió él.');
  out.push('');
  out.push('⚠️ **Los resúmenes automáticos del sistema** (plegados, en inglés) son los');
  out.push('trozos más densos del archivo: cada uno resume lo que pasó antes de que la');
  out.push('sesión se quedara sin memoria. Si hay prisa, leerlos de corrido da el hilo.');
  out.push('');
  out.push('## 📋 Qué hay dentro y qué no');
  out.push('');
  out.push('**Qué NO contiene, y conviene saberlo antes de leerlo:**');
  out.push('');
  out.push(`- Las **llamadas a herramientas y sus salidas** —leer archivos, buscar,`);
  /* Punto de millar escrito a mano: `toLocaleString` mete un espacio fino. */
  const conMillar = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  out.push(`  editar, correr pruebas—. Son **${conMillar(cuenta.herramientas)}** y ocupan casi todos los ${Math.round(megas)} MB`);
  out.push('  del transcript; meterlas haría el documento ilegible. En su lugar queda una');
  out.push('  línea con cuántas hubo entre un mensaje y el siguiente, para que no parezca');
  out.push('  que ahí no pasó nada.');
  out.push('- Los bloques de razonamiento interno.');
  out.push('');
  out.push('**⛔ Y lo que se separa a propósito, porque NO lo escribió Marco** aunque');
  out.push('viaje en el transcript como si fuera suyo:');
  out.push('');
  out.push(`- Los **${cuenta.resumenes} resúmenes automáticos** que el sistema insertó al quedarse sin`);
  out.push('  memoria. Van marcados y plegados, y están en inglés.');
  out.push(`- Las **${cuenta.notificaciones} notificaciones de tareas de fondo** (una corrida de pruebas que`);
  out.push('  termina, por ejemplo).');
  out.push(`- Las imágenes que Marco pegó: **${cuenta.marcadoresDeImagen} marcadores** de imagen en el`);
  out.push(`  diálogo, de los cuales **${cuenta.imagenesIncrustadas}** traen la imagen dentro del transcript —son dos`);
  out.push('  cosas distintas y por eso se dicen las dos en vez de inventar un total—. Y');
  const interrup = cuenta.interrupciones === 1
    ? '**1 interrupción**' : `**${cuenta.interrupciones} interrupciones**`;
  out.push(`  ${interrup}. Queda la nota de que las hubo, porque son acciones`);
  out.push('  suyas, pero no son palabras suyas.');
  out.push(`- Los **${cuenta.comandos} comandos** que Marco ejecutó en la herramienta (cambiar de modelo,`);
  out.push('  por ejemplo). Son acciones suyas y se dice cuál fue, pero no van bajo su');
  out.push('  nombre como si fueran un mensaje.');
  out.push('');
  out.push(`**En este volcado:** de las **${cuenta.notificaciones}** notificaciones de tareas, **${cuenta.notificacionesDisfrazadas}** venían`);
  out.push('marcadas en el transcript como si las hubiera escrito Marco (`promptSource:');
  out.push('"sdk"`, igual que sus mensajes de verdad). Clasificar por ese campo NO basta:');
  out.push('se mira **el campo y el contenido**.');
  if (cuenta.pegados) {
    out.push('');
    out.push(`Y **${cuenta.pegados} mensajes** suyos traen texto que **pegó** —no que escribió—, presentado`);
    out.push('como bloque aparte con la nota *(texto que Marco pegó:)*.');
  }
  out.push('');
  out.push('⚠️ Esto es **la conversación**, no el registro del trabajo. Qué se cambió, por');
  out.push('qué, qué falló y qué quedó pendiente está en `avance_proyecto.md`.');
  out.push('');
  out.push('⚠️ Y acaba donde acababa el transcript al generarlo: los últimos mensajes,');
  out.push('incluido el que pidió este archivo, pueden no estar dentro.');
  out.push('');
  out.push('⛔ **Este archivo NO va al repositorio**, que es público: contiene correos de');
  out.push('usuarios y datos de la conversación que no son para publicar. Se excluye a mano');
  out.push("en cada commit (`git add -A -- . ':!conversacion.md' ':!conversion.md'`).");
  out.push('');

  /* ---------- El índice por días ---------- */
  out.push('## 🗂️ Índice por días');
  out.push('');
  out.push('Cuántos mensajes de Marco hubo cada día, y cómo empezó el primero. Sirve para');
  out.push('encontrar un tramo sin leer el archivo entero.');
  out.push('');
  const porDia = new Map();
  for (const d of conservados) {
    porDia.set(d.cabecera, { n: d.marco, primero: '(conservado del volcado anterior)' });
  }
  for (const e of juntados) {
    if (e.clase !== 'marco') continue;
    const { dia } = enCostaRica(e.ts);
    if (!porDia.has(dia)) {
      const corto = e.texto.replace(/\s+/g, ' ').trim();
      porDia.set(dia, { n: 0, primero: corto.length > 90 ? corto.slice(0, 90) + '…' : corto });
    }
    porDia.get(dia).n += 1;
  }
  out.push('| Día | Mensajes de Marco | Cómo empezó |');
  out.push('|---|---|---|');
  for (const [dia, info] of porDia) {
    /* Las barras rompen la tabla de Markdown. */
    out.push(`| ${dia} | ${info.n} | ${info.primero.replace(/\|/g, '/')} |`);
  }
  out.push('');

  /* ---------- Cómo se hizo, al final de la cabecera ---------- */
  out.push('## ⚙️ Cómo se hizo este archivo');
  out.push('');
  out.push(`Con \`scripts/volcar-conversacion.js\`, desde ${archivos.length} transcript(s) que suman`);
  out.push(`${Math.round(megas)} MB${previo ? ', más los días del volcado anterior que ya no tienen transcript' : ''}.`);
  out.push('Y se comprueba con `scripts/comprobar-volcado.js`, que tiene controles en los');
  out.push('dos sentidos: un texto limpio que NO debe marcar y uno sucio que SÍ.');
  out.push('');
  out.push('Historia de los fallos que este guion ya tuvo, para no repetirlos:');
  out.push('');
  out.push('- **Septiembre de 2026**: la primera versión publicó los resúmenes automáticos');
  out.push('  **bajo el nombre de Marco** hasta que él lo notó.');
  out.push('- **Octubre de 2026**: al rehacerlo, **5 de 37** notificaciones de tareas venían');
  out.push('  marcadas como si fueran suyas y volvieron a colarse. De ahí la regla de mirar');
  out.push('  el campo y el contenido, y de **enumerar todas las envolturas antes de filtrar**.');
  out.push('  En esa misma vuelta el transcript creció de 63,4 a 63,6 MB mientras se leía,');
  out.push('  y por eso las cifras salen de la misma pasada que escribe el archivo.');
  out.push('- **4 de diciembre de 2026**: el volcado de octubre salía de DOS transcripts y');
  out.push('  sólo quedaba uno. Regenerar a ciegas habría borrado el **1 de septiembre**,');
  out.push('  que ya sólo existía dentro de este archivo. De ahí `--previo`. Y aparecieron');
  out.push('  dos envolturas nuevas, enumeradas antes de tocar nada: el texto pegado');
  out.push('  (`<pasted_content>`) y los comandos (`/model`).');
  out.push('');
  out.push('---');
  out.push('');

  /* ---------- Los días conservados, tal cual estaban ---------- */
  for (const d of conservados) {
    out.push('');
    out.push(`> 📦 **Día conservado del volcado anterior.** El transcript de donde salió`);
    out.push('> ya no existe, así que esto es una copia de lo que había en `conversacion.md`');
    out.push('> y no se puede regenerar ni volver a comprobar contra el original.');
    out.push('');
    out.push(d.cuerpo);
    out.push('');
  }

  let diaActual = '';

  for (const e of juntados) {
    const { dia, hora } = enCostaRica(e.ts);
    if (dia !== diaActual) {
      diaActual = dia;
      out.push('');
      out.push(`## 📅 ${dia}`);
      out.push('');
    }

    if (e.clase === 'marco') {
      out.push(`### 👤 Marco *(${hora})*`);
      out.push('');
      out.push(e.texto);
      out.push('');
    } else if (e.clase === 'claude') {
      out.push('### 🤖 Claude');
      out.push('');
      out.push(e.texto);
      out.push('');
    } else if (e.clase === 'herramientas') {
      const plural = e.n === 1 ? 'acción' : 'acciones';
      out.push(`> *— ${e.n} ${plural} con herramientas (leer, buscar, editar, ejecutar pruebas…) —*`);
      out.push('');
    } else if (e.clase === 'imagen') {
      out.push(`> 🖼️ *— Marco pegó una imagen aquí (${hora}). No se puede incluir en un archivo de texto. —*`);
      out.push('');
    } else if (e.clase === 'interrupcion') {
      out.push(`> ✋ *— Marco interrumpió aquí (${hora}). —*`);
      out.push('');
    } else if (e.clase === 'notificacion') {
      out.push(`> 🔔 *— Aviso automático: una tarea de fondo terminó (${hora}). NO lo escribió Marco. —*`);
      out.push('');
    } else if (e.clase === 'resumen') {
      out.push('<details>');
      out.push(`<summary>⚙️ <strong>RESUMEN AUTOMÁTICO DEL SISTEMA</strong> (${hora}) — no lo escribió Marco, y va en inglés. Pulsa para desplegarlo.</summary>`);
      out.push('');
      out.push('```text');
      /* Las vallas de dentro se neutralizan para no romper el bloque. */
      out.push(e.texto.replace(/```/g, "'''"));
      out.push('```');
      out.push('');
      out.push('</details>');
      out.push('');
    } else if (e.clase === 'comando') {
      const nota = /^\/model\b/.test(e.texto)
        ? ' Cambia el modelo de Claude con el que se trabaja desde aquí.' : '';
      out.push(`> ⌨️ *— Marco ejecutó el comando \`${e.texto}\` (${hora}).${nota} —*`);
      out.push('');
    } else if (e.clase === 'entorno') {
      out.push(`> ⚙️ *— Mensaje del entorno (${hora}), no de Marco. —*`);
      out.push('');
    }
  }

  out.push('');
  out.push('---');
  out.push('');
  out.push(`*Generado desde ${archivos.length} transcript(s) el ${enCostaRica(new Date().toISOString()).dia}.*`);
  out.push('');

  fs.writeFileSync(salida, out.join('\n'), 'utf8');

  console.log('escrito: ' + salida);
  console.log(JSON.stringify(cuenta, null, 2));
})();
