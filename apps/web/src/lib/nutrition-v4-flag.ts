// Nutrition V4 en modo QA. Sin NEXT_PUBLIC_NUTRITION_V4_QA=1 en el build, el cliente no consulta ni escribe
// nada de V4. Con ella, QUIÉN usa V4 lo sigue decidiendo el servidor (nutrition_v4_accounts).
// Ver docs/NUTRITION_V4_QA.md.
export const NUTRITION_V4_QA = process.env.NEXT_PUBLIC_NUTRITION_V4_QA === "1";
export const NUTRITION_V4_VERSION = "nutrition-v4-qa";
/** El servidor solo admite objetivos V4 de clientes que envían este marcador en X-Client-Info. */
export const NUTRITION_V4_CLIENT_MARKER = "nutrition-v4/1";
