/*
 * ¿Entendería la bitácora alguien que llega mañana sin recordar nada?
 *
 * Marco lo pregunta cada pocos días —«¿la bitácora está al día?»— y las tres
 * veces que lo preguntó había algo desfasado. Esto convierte esa pregunta en
 * algo que se puede ejecutar:
 *
 *     node scripts/auditar-bitacora.js
 *
 * No comprueba que esté bonita. Comprueba que las PREGUNTAS que haría quien
 * llega tengan respuesta dentro del archivo, y que las CIFRAS que dice —
 * pantallas, scripts, migraciones— coincidan con lo que hay en el disco.
 *
 * ⚠️ Cuando se añada algo importante, se añade aquí su pregunta. Un guion que
 * no crece con el proyecto acaba diciendo que todo está bien mirando nada.
 */
const fs = require('fs');
const { execSync } = require('child_process');

const texto = fs.readFileSync('avance_proyecto.md', 'utf8');
/*
 * TODO el archivo, en minúsculas y con los saltos de línea aplanados: el
 * markdown parte las frases largas en dos, y buscar una frase entera fallaba
 * por eso.
 *
 * ⚠️ Esta línea se escribió primero desde el shell y bash se comió la barra
 * invertida de `\s`, dejando `/s+/g`: el guion borraba todas las ESES del
 * archivo y decía que «axios» no aparecía. Para texto con barras invertidas,
 * la herramienta de edición.
 */
const cabecera = texto.replace(/\s+/g, ' ').toLowerCase();

/*
 * ⛔ LA PARTE VIVA, APARTE DE LA HISTORIA.
 *
 * Todo lo anterior a «## 19. Bitácora de avance» describe cómo está el
 * proyecto HOY, y ahí una cifra vieja es una mentira. Las entradas de la
 * bitácora dicen «39 pantallas» porque entonces eran 39, y eso NO se toca:
 * son el registro de lo que pasó, no una descripción del presente.
 */
const corte = texto.indexOf('## 19. Bitácora de avance');
if (corte < 0) {
  console.error('⛔ No encuentro «## 19. Bitácora de avance»: sin eso no sé');
  console.error('   qué parte del archivo describe el presente. Abortando en');
  console.error('   vez de auditar media cosa.');
  process.exit(2);
}
const viva = texto.slice(0, corte).replace(/\s+/g, ' ').toLowerCase();

const sh = c => execSync(c, { encoding: 'utf8' }).trim();

const PREGUNTAS = [
  /* ⚠️ NO se busca el hash: la bitácora no puede nombrar el commit que la
     escribe, así que buscarlo era medir lo imposible. Lo que tiene que estar
     es la ADVERTENCIA de que hay que mirar git. */
  ['¿Se dice cómo saber el commit de verdad?', 'git log origin/main..main'],
  ['¿Cuántas pantallas hay?',              String(sh('ls public/*.html | wc -l'))],
  ['¿Cuántos scripts de navegador?',       String(sh('ls private/js/*.js | wc -l'))],
  ['¿Cuántas pruebas rápidas?',            '725'],
  ['¿Cuántas de navegador?',               '232'],
  ['¿Cuántas migraciones?',                String(sh('ls db/migraciones/*.sql | wc -l'))],
  ['¿Qué hace `aviso.js`?',                'aviso.js'],
  ['¿Qué hace `liga-con-pais.js`?',        'liga-con-pais.js'],
  ['¿Qué es `compartir-texto`?',           'compartir-texto'],
  ['¿Por qué hay menos pantallas?',        'se borraron seis pantallas'],
  ['¿Dónde viven los iconos?',             'public/iconos/'],
  ['¿Está la auditoría de dependencias?',  'vulnerabilidades'],
  /*
   * ⛔ ESTA PREGUNTA ESTABA MAL, y el 8 de octubre de 2026 lo demostró.
   *
   * Buscaba «Pendiente de jalar». El día que producción se puso al día hubo
   * que borrar esa frase —ya no era verdad— y el guion se puso rojo por un
   * cambio CORRECTO. Una comprobación que exige que un estado concreto siga
   * siendo el mismo se rompe en cuanto el proyecto avanza.
   *
   * Lo que de verdad tiene que estar no es «falta jalar»: es **cómo se supo**.
   * Eso vale igual diga «al día» o «pendiente», porque lo que afirma es que
   * alguien lo comprobó en vez de suponerlo.
   *
   * ⚠️ Y SIN FECHA FIJA, por el mismo motivo: una fecha escrita aquí caduca
   * sola. La expresión busca la fila de Producción de la tabla de estado y
   * exige que diga «comprobado» con una fecha, cualquiera que sea.
   */
  ['¿Se dice cómo se comprobó producción?',
   /\| producción \|[^|]*comprobad[oa] el \d{1,2} de \w+ de \d{4}/],
  ['¿Está la lista de siete?',             'lista de siete'],
  ['¿Está el recorrido como usuario?',     'recorrido'],
  ['¿Está lo del muro de «Validar jugador»?', 'Validar jugador'],
  /* ⚠️ Un trozo corto: el archivo parte las frases largas en dos líneas. */
  ['¿Está el fallo de los pronósticos?',   'cuadros grises'],
  ['¿Está la trampa del CRLF?',            'CRLF'],
  ['¿Está la trampa de «flaky no es verde»?', 'flaky'],
  ['¿Está lo de `npm audit fix --omit=dev`?', 'omit=dev'],
  ['¿Está el punto ciego de axios?',       'axios'],
  ['¿Está lo que falta probar en el mundo real?', 'SIN COMPROBAR EN EL MUNDO REAL'],
  ['¿Está la deuda anotada?',              'Deuda anotada'],
  /*
   * Lo de la entrada 121: el campo para corregir la hora que el proveedor da
   * mal. Es lo último que se puede tocar, así que quien llegue mañana tiene que
   * encontrarlo descrito sin leerse la bitácora entera.
   */
  ['¿Se explica el campo de la hora del partido?', 'Hora del partido', 'viva'],
  /*
   * Y el volcado de la conversación: hay DOS archivos grandes fuera del
   * repositorio, y sin esta línea el de mañana no sabe por qué están ahí ni
   * cuál es el bueno.
   */
  ['¿Se dice qué es `conversacion.md`?',   'conversacion.md', 'viva'],
  /*
   * Lo de las entradas 123-125. Las tres primeras van atadas a la parte viva
   * porque describen lo que la aplicación HACE hoy, y eso es lo que se lee al
   * retomar. Las otras dos son hallazgos: valen contados en su entrada.
   */
  ['¿Se explica el aviso del proveedor?',  'todavía no reporta', 'viva'],
  ['¿Se explica el pestillo?',             'pestillo', 'viva'],
  ['¿Se avisa de que falta probarlo?',     'SIN PROBAR A MANO', 'viva'],
  ['¿Está el 500 que tumbó las pantallas?', 'partidosDe'],
  ['¿Está lo de «Interrupted»?',           'Interrupted'],
  /*
   * ⚠️ Y el aviso de las migraciones a mano: olvidarlo ya costó cuatro
   * pantallas caídas. Quien retome tiene que encontrarlo sin leerse la 124.
   */
  ['¿Se avisa de que las migraciones van a mano?', 'A MANO', 'viva'],
  /*
   * Lo de la entrada 129, la tregua. Tres preguntas y no una, porque son tres
   * cosas distintas que quien llegue mañana NO puede deducir del código:
   *
   *  · que los relojes duermen a propósito —si no, parece que están rotos—;
   *  · que el tope se cambia con una variable de entorno, sin tocar código;
   *  · ⛔ y la obligación de llamar a `invalidar()` al escribir algo que crea
   *    trabajo. Eso es lo único que puede romperse en silencio, y olvidarlo es
   *    un partido que nadie consulta.
   *
   * Las tres atadas a la parte viva: describen lo que la aplicación HACE hoy.
   */
  ['¿Se explica la tregua de los relojes?', 'tregua', 'viva'],
  ['¿Se dice cómo cambiar el tope?',        'TREGUA_TOPE_MS', 'viva'],
  ['¿Se avisa de que hay que invalidar?',   'tregua.invalidar()', 'viva'],
  /*
   * ⚠️ Y la factura. El error de septiembre fue optimizar el TRÁFICO cuando lo
   * que se cobraba era el TIEMPO ENCENDIDO, y la bitácora tiene que dejar claro
   * cuál de las dos líneas duele, o alguien lo repite.
   */
  ['¿Se dice qué línea de Neon cobra?',     'CU-hrs', 'viva'],
  /*
   * ⛔ Lo de la entrada 130. El CI estuvo CINCO CORRIDAS en rojo durante un mes
   * sin que saliera en la conversación, porque ni `git log` ni `npm test` dicen
   * nada de él. La comprobación existe ahora (`scripts/estado-ci.js`), y esta
   * pregunta es lo que impide que desaparezca de la cabecera: si no está
   * escrita ahí, el de mañana no la corre.
   */
  ['¿Se dice cómo mirar el estado del CI?', 'estado-ci.js', 'viva'],
  ['¿Se avisa de que el CI se pone rojo solo?', 'auditoría de dependencias', 'viva'],
  /*
   * Lo de las entradas 131 y 132: la sonda de salud de Render no puede consultar
   * la base, o la tregua no ahorra nada.
   *
   * ⛔⛔ Y ESTA PREGUNTA YA ESTUVO MAL UNA VEZ, EL 28 DE NOVIEMBRE DE 2026.
   *
   * Nacio buscando «Health Check Path» porque entonces era lo que FALTABA hacer.
   * Marco lo hizo, la frase se borro de la cabecera -ya no era verdad- y el
   * guion se puso rojo por un cambio CORRECTO.
   *
   * ⚠️ Es palabra por palabra el fallo que el comentario de «¿Se dice como se
   * comprobo produccion?» avisa mas arriba, escrito el 8 de octubre. Lo volvi a
   * cometer siete semanas despues, en este mismo archivo, con el aviso delante.
   *
   * ⭐ Asi que lo que se exige no es un pendiente ni una ruta concreta -las dos
   * cosas caducan- sino que el TEMA siga explicado: por que la sonda de salud
   * importa. Eso vale igual diga /healthz, /readyz o cualquier otra, y el
   * invariante de verdad lo vigila un centinela de test/architecture.test.js.
   */
  ['¿Se explica lo de la sonda de salud?', 'sonda de salud', 'viva'],
  /*
   * Lo de la entrada 133. Dos cosas que quien llegue manana NO puede deducir
   * leyendo el codigo:
   *
   *  · que la aplicacion en uso real es UNA quiniela de las 39 creadas -sin eso
   *    se dimensiona cualquier decision como si hubiera treinta y nueve-;
   *  · y donde mirar cuando vaya lenta, que esta medido y anotado a proposito
   *    sin tocar nada.
   */
  ['¿Se dice cuantas quinielas tienen datos de verdad?', 'quiniela2026', 'viva'],
  ['¿Se dice donde mirar si la aplicacion va lenta?', 'recorridos de tabla completos', 'viva'],
  /*
   * ⛔ Lo de la entrada 134, y son las dos trampas que casi hacen dano de
   * verdad en produccion:
   *
   *  · el borrado es BLANDO, asi que una consulta que no filtre por
   *    `eliminada_en` cuenta como vivas las borradas -de ahi casi sale el
   *    borrado de quinielas de otras personas-;
   *  · y hay 42 claves ajenas en CASCADE, asi que el `rowCount` de un DELETE
   *    no dice lo que la base acaba de borrar por su cuenta.
   *
   * Las dos van atadas a la parte viva: describen como ES la base hoy.
   */
  ['¿Se avisa de que el borrado es blando?', 'eliminada_en', 'viva'],
  ['¿Se avisa de las claves ajenas en cascada?', 'CASCADE', 'viva'],
  /*
   * Lo de la entrada 135: en que quedo la factura. Dos preguntas porque son dos
   * cosas distintas, y la segunda es la que evita una decision mala:
   *
   *  · cuanto se estima que cuesta ahora;
   *  · y que un dia de eliminatorias deja el computo despierto casi entero, asi
   *    que el plan gratuito -100 CU-hrs, y pasarse SUSPENDE el computo- no es
   *    una decision tan comoda como la media sugiere.
   */
  ['¿Se dice en cuanto quedo el coste de Neon?', 'CU-hrs/mes', 'viva'],
  ['¿Se avisa de que un dia de eliminatorias cuesta?', 'eliminatorias', 'viva'],
  /*
   * Lo de la entrada 136. Marco pregunto si borrar un partido de una jornada en
   * curso descoloca los puntos, y la respuesta medida es que no. Queda atado a
   * la parte viva porque es una de las cosas que un administrador HACE, y la
   * duda vuelve sola cada vez que hay que tocar una jornada empezada.
   */
  ['¿Se dice si se puede borrar un partido empezado?', 'JORNADA EN CURSO ES SEGURO', 'viva'],
  /*
   * ⚠️ Sin acentos a proposito: el guion pasa a minusculas pero NO quita
   * tildes, asi que buscar «ultimo que guarda» fallaba contra «el ultimo que
   * guarda» escrito con tilde. Y este fragmento ademas dice lo que importa: que
   * el riesgo es real porque hay TRES personas que pueden editar.
   */
  ['¿Se avisa del riesgo de dos admins a la vez?', 'tres personas que pueden editar jornadas', 'viva'],
  /*
   * ⛔ Lo de la entrada 137, y es lo mas peligroso que hay anotado sin arreglar:
   * cargar resultados oficiales escribe POR POSICION, asi que con la pantalla
   * desfasada corre los marcadores o borra uno terminado, y encima los deja
   * fijados. Mientras no se arregle, la unica defensa es que quien cargue
   * oficiales lo SEPA, y para eso tiene que estar en la cabecera.
   */
  /*
   * ⚠️ SIN TILDES. El guion pasa a minusculas pero NO quita acentos, y buscar
   * «ESCRIBE POR POSICION» fallaba contra «POSICIÓN» escrito con tilde. Me paso
   * DOS veces el mismo dia, con esta pregunta y con la de los dos admins.
   * Al anadir una pregunta: elegir un fragmento sin acentos, o comprobar que el
   * texto de la cabecera lo lleva igual.
   */
  ['¿Se avisa de lo de cargar oficiales por posicion?', 'TC sin marcador', 'viva'],
  /*
   * Lo de la entrada 141. Dos preguntas, y la segunda es la que importa:
   *
   *  · que la hora adelantada se aplica SOLA -si no esta escrito, el de manana
   *    ve una hora que nadie puso y no sabe de donde salio-;
   *  · y que la direccion contraria sigue prohibida, con su motivo. Esa regla
   *    ya se escribio una vez mas amplia que su motivo y costo que varias
   *    personas no pudieran jugar; sin el porque a la vista, alguien la vuelve
   *    a ampliar.
   *
   * ⚠️ Sin tildes: el guion pasa a minusculas pero NO quita acentos.
   */
  ['¿Se dice que la hora adelantada se aplica sola?', 'SE APLICA SOLA', 'viva'],
  ['¿Se dice por que la contraria no?', 'minuto 71', 'viva'],
  /*
   * ⛔ Lo de la entrada 144. El 1 de septiembre de 2026 ya solo existe dentro
   * de conversacion.md -su transcript se borro-, asi que regenerar el volcado
   * SIN --previo lo perderia para siempre y en silencio: el guion terminaria en
   * verde. Si este aviso desaparece de la cabecera, el de manana no lo sabra.
   */
  ['¿Se avisa de regenerar con --previo?', '--previo conversacion.md', 'viva'],
  /*
   * Lo de la entrada 145. Telegram: como se vincula el grupo, y el freno que
   * impide que el primer minuto publique la temporada entera. Sin ese freno a
   * la vista, alguien vincula a mano un grupo sin fecha y se pregunta por que
   * no sale nada -o lo arregla quitandolo, y sale todo-.
   */
  ['¿Se dice como vincular el grupo de Telegram?', 'telegram-vincular.js', 'viva'],
  ['¿Se dice el freno del alud de Telegram?', 'configuracion.telegram.desde', 'viva']
];

/*
 * ⛔ LO QUE YA NO DEBE ESTAR, que es la mitad que faltaba.
 *
 * Comprobar que la cifra BUENA aparece no basta: el 6 de octubre de 2026 la
 * línea 1953 decía «34 pantallas» y la 1961, ocho líneas más abajo, «39
 * pantallas». Las preguntas de arriba daban 23 de 23 con esa contradicción
 * dentro, porque sólo miraban si el 34 estaba en alguna parte.
 *
 * ⭐ Un número que cambia deja su versión vieja escrita en otros sitios. Así
 * que cuando una cifra de la parte viva cambie, su valor ANTERIOR se añade
 * aquí, y el guion se niega a dar verde mientras siga suelto.
 */
const NO_DEBE_QUEDAR = [
  ['39 pantallas', 'eran 39 antes de borrar seis (117)'],
  ['39 piezas',    'lo mismo, dicho de otra manera'],
  ['38 pantallas', 'cifra intermedia que nunca fue la buena'],
  /*
   * ⚠️ CON LA PALABRA AL LADO, NO EL NÚMERO SUELTO.
   *
   * El 8 de octubre de 2026 las pruebas pasaron de 661+224 a 669+228, y en la
   * parte viva quedaron SEIS menciones viejas repartidas por cuatro apartados
   * distintos. Pero «224» a secas NO se puede prohibir: también es el número de
   * líneas de `quinielas.js`, y ahí es correcto. Prohibir la cifra sola habría
   * puesto el guion en rojo por un dato bueno — el error contrario, y el que
   * acaba con alguien borrando la comprobación.
   */
  ['661 pruebas',  'las rápidas pasaron a 669 y luego a 681'],
  ['224 de navegador', 'las de navegador pasaron a 228 y luego a 232'],
  ['661 + 224',    'la suma de antes de la entrada 121'],
  /*
   * Las de la tanda del 9-10 de octubre. El 22 quedaron SEIS menciones viejas
   * repartidas por cuatro apartados, otra vez, y una de ellas era un número que
   * escribí a ojo —«234»— en vez de leerlo de la corrida. De ahí que el valor
   * viejo Y el inventado estén los dos aquí.
   */
  ['669 pruebas',  'las rápidas pasaron a 681 y luego a 686'],
  ['681 pruebas',  'las rápidas pasaron a 686 (127)'],
  ['681 + 232',    'la suma de antes de la entrada 127'],
  ['228 de navegador', 'las de navegador pasaron a 232 (125)'],
  ['669 + 228',    'la suma de antes de la entrada 125'],
  ['234 de navegador', 'nunca fueron 234: se escribió a ojo antes de leer la corrida'],
  /*
   * La tanda del 14 de noviembre. Otra vez SEIS menciones viejas repartidas por
   * cuatro apartados —la misma cuenta exacta que el 8 de octubre y que el 22—,
   * así que esto ya no es casualidad: cada vez que cambian las pruebas hay que
   * barrer la parte viva entera, no el sitio donde se vio la cifra.
   */
  ['686 pruebas',  'las rápidas pasaron a 706 (129)'],
  ['686 + 232',    'la suma de antes de la entrada 129'],
  ['686/686',      'la corrida de antes de la tregua'],
  /*
   * La guarda de TREGUA_TOPE_MS, el mismo dia: tres pruebas mas, y la cifra de
   * la manana ya era vieja por la tarde.
   */
  ['706 pruebas',  'las rapidas pasaron a 709 al validar TREGUA_TOPE_MS (129)'],
  ['706 + 232',    'la suma de antes de validar la palanca del entorno'],
  ['706/706',      'la corrida de antes de la guarda del entorno'],
  ['710 pruebas',  'las rapidas pasaron a 713 con el guardia de los oficiales (138)'],
  ['710 + 232',    'la suma de antes de la entrada 138'],
  ['710/710',      'la corrida de antes del guardia de los oficiales'],
  ['713 pruebas',  'las rapidas pasaron a 718 con la hora automatica (141)'],
  ['713 + 232',    'la suma de antes de la entrada 141'],
  ['713/713',      'la corrida de antes de la hora automatica'],
  ['718 pruebas',  'las rapidas pasaron a 725 con la fase 2 del aviso (142)'],
  ['718 + 232',    'la suma de antes de la entrada 142'],
  ['718/718',      'la corrida de antes de la fase 2'],
  /* El volcado de la conversacion de octubre, superado el 4 de diciembre (144). */
  ['248 mensajes de Marco', 'el volcado paso a 298 mensajes al regenerarlo (144)'],
  /* El centinela de la sonda de salud (131). */
  ['709 pruebas',  'las rapidas pasaron a 710 con el centinela de la sonda (131)'],
  ['709 + 232',    'la suma de antes de la entrada 131'],
  ['709/709',      'la corrida de antes del centinela de la sonda'],
  /* Telegram (145): las rapidas pasaron de 725 a 742. */
  ['725/725',      'las rapidas pasaron a 742 con Telegram (145)'],
  ['725 pruebas',  'las rapidas pasaron a 742 con Telegram (145)'],
  ['**725**',      'las rapidas pasaron a 742 con Telegram (145)']
];

let fallos = 0;

for (const [pregunta, buscado, ambito] of PREGUNTAS) {
  /*
   * ⚠️ TERCER ELEMENTO `'viva'`: buscar SÓLO en la parte que describe el
   * presente.
   *
   * Por defecto se busca en todo el archivo, y para la mayoría está bien: una
   * trampa o un hallazgo valen igual contados en su entrada. Pero una pregunta
   * del tipo «¿se explica X?» pasa en cuanto X se nombre en CUALQUIER entrada
   * de la bitácora, aunque la descripción haya desaparecido de la cabecera,
   * que es lo que se lee al retomar. Eso es un falso verde, y las dos
   * preguntas añadidas el 8 de octubre de 2026 lo tenían al nacer.
   */
  const donde = ambito === 'viva' ? viva : cabecera;

  /*
   * Un texto se busca tal cual; una expresión se prueba. Las expresiones
   * existen para lo que NO puede escribirse fijo —una fecha, una cifra que
   * cambia—, porque un dato fijo aquí caduca solo y pone el guion rojo por un
   * cambio correcto. Pasó el 8 de octubre de 2026 con «Pendiente de jalar».
   */
  const hay = buscado instanceof RegExp
    ? buscado.test(donde)
    : donde.includes(String(buscado).toLowerCase());

  if (!hay) fallos++;
  const marca = ambito === 'viva' ? ' (parte viva)' : '';
  console.log(`  ${hay ? '✔' : '⛔'} ${(pregunta + marca).padEnd(46)} ${hay ? '' : '(falta: ' + buscado + ')'}`);
}

console.log('');

for (const [viejo, porque] of NO_DEBE_QUEDAR) {
  const sigue = viva.includes(viejo.toLowerCase());
  if (sigue) fallos++;
  console.log(`  ${sigue ? '⛔' : '✔'} ya no se dice «${viejo}»`.padEnd(48)
    + (sigue ? `SIGUE EN LA PARTE VIVA — ${porque}` : ''));
}

const total = PREGUNTAS.length + NO_DEBE_QUEDAR.length;
console.log(`\n${total - fallos} de ${total}: ${PREGUNTAS.length} preguntas respondidas`
  + ` y ${NO_DEBE_QUEDAR.length} cifras viejas fuera de la parte viva`);
process.exit(fallos ? 1 : 0);
