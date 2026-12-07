-- ===========================================================================
-- 018 · Marcas de «ya publicado en Telegram»
-- ===========================================================================
--
-- Marco, 6 de diciembre de 2026: quería mandar los resultados al grupo de la
-- quiniela de forma automática. Por WhatsApp no se puede gratis y sin riesgo
-- —su API de grupos exige insignia oficial y grupos de ocho como mucho, y las
-- librerías no oficiales arriesgan el bloqueo del número—, así que el grupo de
-- resultados va en Telegram, cuya API de bots publica en grupos gratis y sin
-- condiciones. Primero un grupo cerrado (sólo escriben administradores y el
-- bot); quizá después un canal.
--
-- Se publican tres cosas, cada una con su marca:
--
--   · al EMPEZAR un partido, los pronósticos de todos   -> partidos.telegram_pronosticos_en
--   · al TERMINAR un partido, el marcador y la tabla
--     provisional de su jornada                         -> partidos.telegram_final_en
--   · al CERRAR la jornada, la tabla de la jornada y
--     la general, fijada arriba                         -> jornadas.telegram_cierre_en
--
-- ===========================================================================
-- ⛔ POR QUÉ UNA MARCA POR COSA, Y NO UNA SOLA
-- ===========================================================================
--
-- El trabajo que publica corre cada minuto y es idempotente por estas marcas:
-- busca lo que pasó y no tiene marca, lo publica, y lo marca. Sin ellas, cada
-- reinicio de Render volvería a publicar la jornada entera. Y son tres porque
-- son tres hechos distintos que ocurren en momentos distintos: un partido que
-- ya publicó sus pronósticos todavía no ha terminado.
--
-- ⚠️ Las marcas nacen en NULL para TODO lo que ya existe, incluidas las
-- jornadas de agosto. Lo que impide que el primer día sea un alud de tres meses
-- de resultados NO está aquí: está en `configuracion.telegram.desde`, la fecha
-- en que se vinculó el grupo. Sólo se publica lo que empezó después.
--
-- ===========================================================================
-- ⛔ SE CORRE A MANO, Y EL CÓDIGO NO DEPENDE DE ELLA PARA LO DEMÁS
-- ===========================================================================
--
-- Las migraciones de este proyecto se pegan en el editor SQL de Neon con el rol
-- dueño. Si el código llega antes que la columna, falla SÓLO el trabajo de
-- Telegram —que corre aparte, con su propio try en el latido—, nunca la entrada
-- de los marcadores. Y estas columnas sólo se nombran en las consultas del
-- propio módulo de Telegram, nunca en un SELECT compartido: eso tumbó media
-- aplicación con la 016.

ALTER TABLE partidos
  ADD COLUMN IF NOT EXISTS telegram_pronosticos_en timestamptz,
  ADD COLUMN IF NOT EXISTS telegram_final_en       timestamptz;

ALTER TABLE jornadas
  ADD COLUMN IF NOT EXISTS telegram_cierre_en timestamptz;

COMMENT ON COLUMN partidos.telegram_pronosticos_en IS
  'Cuándo se publicaron en Telegram los pronósticos de todos para este partido, al empezar. NULL = sin publicar (migración 018).';

COMMENT ON COLUMN partidos.telegram_final_en IS
  'Cuándo se publicó en Telegram el marcador final de este partido con la tabla provisional de su jornada. NULL = sin publicar (migración 018).';

COMMENT ON COLUMN jornadas.telegram_cierre_en IS
  'Cuándo se publicó en Telegram el cierre de esta jornada: su tabla y la general. NULL = sin publicar (migración 018).';
