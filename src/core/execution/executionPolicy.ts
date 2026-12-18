// ===============================================
// ARCHIVO: src/core/execution/executionPolicy.ts
// INTERRUPTOR GLOBAL DE EJECUCIÓN (activado 18/12/2026)
// ===============================================
//
// Interruptor global de ejecución. Con `false`, NINGUNA ruta del dashboard
// puede emitir una orden ni registrar un fill:
//
//   - `authorizeOrderIntent` rechaza todo intent con EXECUTION_DISABLED
//     (fail-closed: un contexto sin el flag también se rechaza).
//   - `confirmTradeExecution` sale sin tocar cartera, caja ni trade log.
//   - El diálogo de propuestas se muestra en modo auditoría: calcula y
//     visualiza la propuesta, pero los botones de acción quedan bloqueados.
//
// Activado tras preparar la política global de riesgo por defecto
// (`globalRiskPolicy.ts`). Para congelar de nuevo, cambia este valor a `false`.
// ===============================================

export const EXECUTION_ENABLED = true;

export const EXECUTION_FROZEN_NOTICE =
  "Ejecución congelada (EXECUTION_ENABLED = false). La propuesta se calcula y se muestra, pero no es ejecutable.";
