# FoodOS 1.0 estable — informe de cierre (01/12/2026)

Versión candidata: Nutrition **V3.1**; V4 y el rediseño general quedan **aplazados, no descartados**. Base: `main` = `a252a59`. Este informe resume el estado real, no promete lo no comprobado. Nada aquí autoriza fusionar, migrar ni publicar.

## 1. Infraestructura
| Elemento | Estado |
|---|---|
| Supabase `rwxysqzurjsrevdhbejy` | Estaba **INACTIVE** (pausado). Restaurado con la recuperación gratuita; ahora `ACTIVE_HEALTHY`. Plan de la organización: `free`; **cero gasto** (no se contrató ningún plan, no se creó rama ni proyecto, no se introdujo ningún medio de pago). Auth `/health` 200 y PostgREST responde (la lectura anónima de tablas privadas da 42501, como se espera). No se montó ningún mecanismo para evitar futuras pausas: si vuelve a pausarse por inactividad, hay que restaurarlo de nuevo desde el panel mientras Supabase lo permita. |
| Datos | Solo lectura: 6 usuarios, 6 perfiles, 39 objetivos, 3 comidas, 3 alimentos, 2 gastos, 11 registros de agua, 2 pesos, 35 registros de Lite, 0 recetas, 0 propuestas de ajuste, 0 objetos de Storage. Esquema: 27 tablas public, todas con RLS; 24 migraciones aplicadas (4 de «foodos_lite_*» **no están en el repositorio**). |
| Despliegue (Vercel) | `https://food-os-web.vercel.app` responde 200 (comprobado por HTTP). La conexión de Vercel no tiene permiso para el equipo, así que no se pudo consultar el historial de despliegues. |
| Avisos de seguridad de Supabase | 2 tipos, nivel WARN: (a) 3 funciones `SECURITY DEFINER` ejecutables por `authenticated` (`fn_accept_nutrition_adjustment`, `fn_water_increment`, `is_almacen_member`): **intencionado**, son RPC de la app; (b) «protección contra contraseñas filtradas» desactivada: es una opción de pago, no se activa. Además existe una Edge Function `foodos-lite-api` con `verify_jwt=false` que **no pertenece a este repositorio**: revisar por separado. |

## 2. Copia de seguridad (fuera del repositorio)
Carpeta: `E:\espaciSeguroClaude\FoodOS-backups\supabase-rwxysqzurjsrevdhbejy-2026-12-01\` (**contiene correos y hashes de contraseña; no compartir**). Volcado lógico con `SELECT` de solo lectura (no hay `pg_dump`, Docker ni CLI en este equipo; el plan gratuito no tiene copias gestionadas ni PITR). Incluye filas de `auth.users`/`auth.identities` y de las 12 tablas con datos, y el catálogo del esquema. **Excluye**: archivos de Storage (0 objetos), configuración de Auth, claves y secretos, Edge Functions, otros esquemas internos.
**Verificada por restauración** en un Postgres aislado (PGlite): 20/20 migraciones, 276/276 columnas idénticas, 14/14 tablas con filas idénticas, 0 huérfanas en 34 claves foráneas. Límites: Auth restaurado como filas en un esquema simulado (no GoTrue), no se probó iniciar sesión, PGlite es PostgreSQL 18 y el remoto 17. Detalle y huellas en su `LEEME_COPIA.md`. No se aplicaron migraciones ni se usaron datos reales como fixtures.

## 3. PR y ramas (todas publicadas; ninguna fusionada)
| Rama | Qué | Verificación local |
|---|---|---|
| `fix/planner-footer-eyebrow-contrast` (`78bd361`) | Contraste del título de la sugerencia de cena en tema claro (2,92:1, solo de tarde-noche) y fondo del pie del selector. **Hace falta para que el `e2e` de `main` pase de tarde-noche.** | 98/98 e2e; las 3 pruebas nuevas fallan sin el arreglo |
| `chore/next-15-5-29-security` (`7299758`) | `next` 15.5.25 → 15.5.29: cierra 1 crítico, 1 alto y 5 moderados. | tsc, 1323 web, 833 engine, build, bundle, e2e 94/95 (el fallo es el del contraste) |
| `fix/import-validation` (`090b83c`) | E17-02: la importación valida el archivo antes de aplicarlo. | tsc, 1330 web (7 nuevas), 3 e2e nuevas, e2e 97/98 (mismo fallo de contraste) |
| `test/offline-recovery` (`5c6bdc4`) | e2e de recuperación sin red en modo local. | 2/2 |
| `chore/planner-css-cleanup` (`6cb15b1`) | −585 líneas de CSS sin uso. | capturas 16/18 byte a byte iguales; resto en su descripción |
| `feature/plan-state-protection-c0` (#153, borrador) | C0 + runbook. Sin aplicar. | ver §6 |
| `design/coherencia-visual-propuesta` | Propuesta visual (solo documento y capturas). | — |
Orden recomendado de fusión: contraste → Next → importación → prueba sin red → limpieza CSS. Cada fusión despliega producción automáticamente (Vercel).

## 4. Triaje de las tareas P0 del backlog (75)
Leyenda: **C** corregida (con evidencia) · **D** defecto confirmado · **P** pendiente de comprobar · **A** mejora aplazada · **X** decisión de producto. La ausencia de una referencia en el código no se tomó como prueba de que falte. Evidencia «por código» = lectura de código/pruebas, sin ejecutarla de nuevo.

| Ids | Estado | Evidencia / nota |
|---|---|---|
| E00-01, E00-02, E00-03 | C | `docs/DECISIONES_PRODUCTO.md`; tablas del Feed eliminadas (`20260820…_drop_feed_tables`) |
| E01-01, E01-03 | C | Rutas `/dashboard/<vista>`; la recarga mantiene la vista (e2e usa URL por vista) |
| E01-02 | P | Atrás/Adelante no probado explícitamente |
| E02-01, E02-02, E02-03 | C (por código) | esqueleto de sesión, estados de hidratación (carga/error) y temporizador límite en `state.tsx`/`DashboardShell.tsx` |
| E03-01, E03-03 | C | `docs/AUDITORIA_COLORES.md`; tarjetas claras en tema claro (capturas) |
| E03-02, E03-04 | P | no revisados en esta ronda |
| E04-01, E04-02 | C | navegación agrupada (Comida / Finanzas / Progreso / Asistente); `aria-current` |
| E05-01, E05-02 | C | panel v2 (#151) |
| E06-01, E06-02 | C | nombres del Registro son botones; estado vacío sin referencia admin |
| E07-01, E07-02 | C | kcal/proteína/precio empiezan en 0 en el formulario |
| E07-03 | C (formulario) / P | la caducidad es obligatoria y sin valor por defecto; «Mover a despensa» del Carrito aplica una por defecto (documentado en #152) |
| E07-04 | P | validación numérica parcial por atributos; no auditada campo a campo |
| E08-01 | C | `eur()` usa `Intl.NumberFormat("es-ES")` |
| E09-01 | P | mensajes que remiten al botón de IA no revisados |
| E10-01 | P | el formulario exige cantidad ≥ 0,1; la lógica no se auditó |
| E10-02 | C (por código) | diálogo persistente de presupuesto (comentario E10-02 en `CartView`) |
| E11-01 | C | e2e E21-08 (déficit agresivo exige confirmación) |
| E11-02 | P | UX del modelo de actividad no revisada |
| E11-03 | C (por código/documento) | transición de versión sin reinterpretar en silencio (`docs/NUTRITION_V3_DECISIONES.md`) |
| E12-01 | **D** (bajo riesgo) | `confirm()` nativo en eliminar rutina (`ExercisesView`), receta (`RecipesView`) y borrado local (`SettingsView`); mejora de UX, no pierde datos sin confirmar |
| E12-02 | P | tamaño de botones de series no medido |
| E13-01 | C | no hay consejo de fondo indexado en el código |
| E13-02, E13-03, E13-04, E14-01, E14-02 | P | coherencia de periodos/cálculos financieros y semántica del peso: no verificados |
| E15-01, E15-02 | C | texto de privacidad en `AIConfigModal`; `docs/SEGURIDAD_CLAVES_IA.md` |
| E15-03, E20-03 | **P (parcial)** | la CSP existe (nonce + `strict-dynamic`) pero se envía como **Report-Only**: no bloquea nada. Pasarla a enforcing exige comprobar login, realtime e IA con sesión real |
| E15-04 | P | las respuestas de IA se sanean de forma ad hoc (`Array.isArray`, `map(String)`…) en 5 puntos; sin esquema formal; no auditado entero |
| E16-01, E16-02, E16-03 | C | Feed eliminado; Cocinar unificado (#152) |
| E17-01, E17-03, E17-04 | C | zonas de borrado local/cuenta con palabra de confirmación; exportación versionada; copia previa a importar (en `localStorage`) |
| **E17-02** | **D → corregida en rama** | `Object.assign(draft, imported)` aplicaba cualquier campo (y `__proto__`); corregido en `fix/import-validation` (sin fusionar) |
| E18-01, E18-04, E18-05 | C | axe (WCAG A/AA) sin violaciones en las vistas probadas, incl. contraste en ambos temas; el fallo de contraste nocturno está en su rama |
| E18-02, E18-03 | P | token `hint` y auditoría de elementos no semánticos no revisados aparte |
| E19-01 | C | `SyncStatusBadge` (guardado/sincronizando/error) |
| E19-02 | A (límite documentado) | solo el estado de plan (C0) tiene protección frente a escrituras obsoletas; el resto es «último escritor gana» |
| E19-03 | P | las pruebas de dos dispositivos están en #153 (stack local), no en `main` |
| E20-01 | C | `pnpm audit --prod` ejecutado hoy (resultado en §5) |
| E20-02 | C parcial | Next corregido en su rama; quedan `sharp` y `source-map-js` (ver §5) |
| E20-04 | C (por búsqueda) | ningún `console.*` imprime la clave; búsqueda no exhaustiva |
| E20-05 | P | RLS activada en 27/27 tablas, sin avisos de nivel error; prueba de aislamiento entre cuentas solo para las tablas de C0 |
| E20-06 | P | la Edge Function `delete-account` está `ACTIVE` (verify_jwt); no se probó un borrado completo (ni Storage) |
| E21-01 … E21-06, E21-08 | C | Playwright en CI; pruebas con referencia E21-0x en `e2e/` |
| E21-07 | C (unitaria) | límite de 800 kcal en `nutrition.test.ts`; sin e2e propio |
| E22-01 | C | edad, altura y peso del onboarding vacíos y obligatorios |
| E23-01, E23-02, E23-03 | P | auditorías de afirmaciones de salud/financieras/«estimado vs verificado» no hechas |

Resumen (recuento de la tabla): de 75 tareas P0, **48 corregidas** (varias comprobadas solo por código), **24 pendientes de comprobar**, **1 defecto confirmado sin corregir** (E12-01, bajo riesgo), **1 defecto corregido en rama sin fusionar** (E17-02) y **1 mejora aplazada con límite** (E19-02). Ninguna de las pendientes se ha visto fallar; tampoco se ha demostrado que funcionen.

## 5. Seguridad de dependencias (`pnpm audit --prod`)
`main`: 1 crítico, 3 altos, 5 moderados. Tras `chore/next-15-5-29-security`: 0 críticos, 2 altos, 0 moderados. Residual: `sharp` 0.35.4 (alto, fijado por `overrides`; FoodOS no procesa SVG de usuarios en servidor) y `source-map-js` 1.2.1 (alto, solo en construcción). Actualizarlos con un `npm install` completo reescribe ~1200 líneas del lockfile porque otra versión de npm lo generó; se deja para una ronda propia.

## 6. C0 (#153) y su relación con 1.0
- Rama actualizada con `main` (`a252a59`); documentación y runbook al día (`docs/NUTRITION_V4_C0_RUNBOOK.md`). Local: tsc, 1375 web, 833 engine, 42 SQL, build y bundle OK. Remoto sobre `3304761`: concurrencia K1–K7, stack local desechable (Auth/PostgREST/Chromium) y `ci` verdes; **`e2e` rojo solo por el defecto de contraste de `main`** (se resuelve fusionando antes la corrección de contraste y actualizando la rama).
- Estado previo del servicio alojado (solo lectura): ningún objeto de C0 existe, migración sin aplicar, 0 propuestas, función de aceptación idéntica a la del repositorio.
- **Límites que no desaparecen con C0:** modo `allow_unsealed` (un cliente antiguo y obsoleto puede escribir un día sin sellar) hasta fijar y verificar `reject`; no protege las columnas decisionales del perfil (C0b/C1); la aceptación no es idempotente ante respuesta perdida (C2).
- **¿Impide llamar estable a la 1.0?** Mi valoración (a revisar): **no**. El defecto que C0 corrige afecta a ajustes adaptativos de V3.1 con varios dispositivos; hoy hay 0 propuestas de ajuste en la base. Se puede etiquetar 1.0 sin aplicar C0, documentando el límite (un dispositivo con estado anterior puede deshacer un ajuste ya aceptado). Aplicar C0 es una decisión de riesgo aparte, con su runbook.

## 7. Lista de comprobación de release (`CHECKLIST_RELEASE.md`, 34 puntos)
| Sección | Automatizado / hecho | Pendiente |
|---|---|---|
| 1 Autenticación (6) | «sin sesión funciona» (e2e en modo local) | registro, login, OAuth, cierre, recuperación: **servicio alojado con cuenta QA** |
| 2 Sincronización (5) | stack local desechable de #153 cubre dos sesiones y recarga | los 5 contra el servicio alojado |
| 3 Móvil (6) | viewports 320–768 sin desbordes (e2e) | iOS/Android reales, teclado virtual, cámara, rotación: **dispositivo físico** |
| 4 PWA (6) | recuperación sin red en modo local (rama `test/offline-recovery`) | instalación, standalone, accesos directos, actualización del SW: **dispositivo/navegador real** |
| 5 IA (6) | — | con clave propia: generación, errores, límite persistente |
| 6 Borrado (5) | confirmaciones con palabra (BORRAR/ELIMINAR) en el código | borrado local/nube/cuenta reales y Storage: **servicio alojado con cuenta QA** |

## 8. Bloqueantes reales para etiquetar 1.0
1. Fusionar las correcciones preparadas (contraste, Next, importación) y que el CI de `main` quede verde también de tarde-noche.
2. Verificación en el **servicio alojado** con una cuenta QA sintética (secciones 1, 2 y 6 del checklist). Crear esa cuenta modifica la base de producción (Auth): requiere tu autorización expresa.
3. Decidir sobre #153 (no es bloqueante según §6, pero hay que decidirlo).
4. Decidir sobre la CSP en Report-Only (dejarla así y documentarlo, o pasarla a enforcing tras comprobar).
No son bloqueantes, pero quedan anotados: E12-01 (`confirm()` nativo), residuales de `sharp`/`source-map-js`, pausa por inactividad del plan gratuito, la función `foodos-lite-api` ajena al repositorio.

## 9. Pasos exactos que modifican producción (nada hecho)
1. Fusionar las ramas de §3 en el orden indicado (despliegue automático de Vercel en cada fusión); comprobar `READY` y SHA tras cada una.
2. (Opcional, decisión aparte) C0: seguir `docs/NUTRITION_V4_C0_RUNBOOK.md` (preflight → copia → migración → fusionar #153 → validar con QA → observar 14 días → `reject`).
3. Crear una cuenta QA sintética en el servicio alojado y pasar las secciones 1, 2 y 6 del checklist.
4. Etiquetar `v1.0.0` sobre el SHA verificado y publicar la versión.
5. Limpiar worktrees y ramas **solo después** de comprobar que no contienen trabajo único (worktrees con cambios locales: `FoodOScodex`, `wt-main-clean`, `wt-nutrition-v4-*`; copias de seguridad `backup/pre-format-*` en el remoto).
