// ===============================================
// ARCHIVO: src/core/config/engineConfig.ts
// CONFIGURACIÓN CENTRALIZADA DEL MOTOR OLYMPUS V3+
// FIX-SCALE-01: Kill Switch calibrado para portfolio pequeño (<€20k)
// FIX-BOND2Y-DOC: documentar que bond2y es input MANUAL (no ^IRX)
// ===============================================
//
// PROBLEMA DE ESCALA (FIX-SCALE-01):
//   El motor original aplicaba los mismos overlays que un fondo de €10M
//   a un portfolio de €5-10k. A esa escala, el Kill Switch L1 (DD -5%)
//   bloqueaba compras con solo €285 de pérdida no realizada.
//   Resultado: el motor perdía TODAS las oportunidades de corrección.
//
// SOLUCIÓN: Ajustar triggers de drawdown para portfolio < €20k:
//   - L1 sube de -5% → -8% (FIX-SCALE-01) → -12% (FIX-L1-BTC, 22-Jun-2026)
//   - L2 sube de -10% → -15% (más margen antes de frenar del todo)
//   - L3-L5 sin cambios (estos sí son daños reales a cualquier escala)
//   - Vol target sube de 18% → 20% (BTC justifica mayor tolerancia)
//
// NOTA IMPORTANTE BOND 2Y:
//   bond2y = input MANUAL del usuario. Fuente correcta:
//   https://home.treasury.gov/resource-center/data-chart-center/interest-rates/
//   "Daily Treasury Par Yield Curve Rates" → columna "2 yr"
//   Hoy (abril 2026): aprox 3.85%
//   NO usar ^IRX (T-Bill 3 meses ≈ 5.2%) — son instrumentos distintos.
// ===============================================

export const ENGINE_CONFIG_VERSION = "3.10.0"; // 3.10.0: semántica plan/órdenes en DCA + tope CAUTION en target
// ── CHANGELOG 3.10.0 (Nov-2026) — cambios de sizing aprobados ──────────────
// 1. DCA · semántica plan/órdenes:
//    olympusInvested / tacticalInvested / totalCashToInvest = PLAN del tramo; no se
//    reescalan por el redondeo de participaciones. allocationByAsset.actualCost =
//    órdenes ejecutables. totalCashToInvest = 0 si ningún activo es comprable.
// 2. validateFinalAllocations: ticker ausente de currentAllocations = sin posición
//    (peso 0). Solo bloquea si no hay mapa de cartera en absoluto o el NAV no es válido.
// 3. Señal de techo CAUTION: retira el floor táctico (tope = target). No veta la compra
//    por debajo del target; solo impide añadir sobre él.
// 4. Vol Target SIN cambios (decisión explícita): la σ del core ex-BTC (~34%) es la
//    volatilidad del libro 100% invertido; la σ_p del panel (17,6%) ya incluye la caja
//    del 52%. Cambiar la base a la σ actual multiplicaría el riesgo real por ~2.

// ── ERP TRIGGER ────────────────────────────────────────────────────────────
// Reducción forzada de exposición cuando el Equity Risk Premium está comprimido.
// Basado en evidencia histórica: ERP < 2.5% precede correcciones del 15-25%
// en los siguientes 6 meses con alta frecuencia (64% desde 1990).
export const ERP_CONFIG = {
  TRIGGER_THRESHOLD: 0.025,    // 2.5% ERP — señal de warning
  MAX_EXPOSURE: 0.85,          // Cap forzado al 85% (recalibrado: antes 60%). Permite mas equity en ERP comprimido sin sacrificar proteccion.
  CRITICAL_THRESHOLD: 0.005,   // 0.5% ERP — señal de peligro extremo (recalibrado: antes 1.0%)
  CRITICAL_EXPOSURE: 0.50,     // Cap forzado al 50% en peligro extremo (recalibrado: antes 35%)
  // FIX-ERP-HIGHRATES (09-Jul-2026): en EXPANSION con tipos altos (>4%),
  // el ERP es estructuralmente más bajo sin indicar peligro inminente.
  // El earningsYield no puede competir con bonos al 4.5% — es normal.
  // Umbrales más permisivos para no penalizar injustamente la equity.
  EXPANSION: {
    TRIGGER_THRESHOLD: 0.00,     // ERP < 0% → warning (vs 2.5% normal)
    MAX_EXPOSURE: 0.90,          // cap al 90% (vs 85% normal)
    CRITICAL_THRESHOLD: -0.025,   // ERP < -2.5% → crítico extremo (vs 0.5% normal)
    CRITICAL_EXPOSURE: 0.65,      // cap al 65% en crítico (vs 50% normal)
  },
} as const;

// ── CORRELATION PANIC TRIGGER ────────────────────────────────────────────
// Forzar reducción de exposición cuando las correlaciones entre activos
// convergen a niveles de pánico (>0.85). En mercados con estrés severo
// (COVID 2020, 2008), todas las correlaciones tienden a 1.0, haciendo
// que la diversificación (HRP, MinVar) sea inútil.
//
// Lógica:
//   - avgCorrelation > 0.85 → exposición máxima 50%
//   - avgCorrelation > 0.95 → exposición máxima 35% (correlación casi total)
//   - Se aplica DESPUÉS del ERP trigger y Alpha-Boost
//   - No incrementa exposición si ya está por debajo del cap
export const CORRELATION_PANIC_CONFIG = {
  PANIC_THRESHOLD: 0.85,     // correlación media > 85% → señal de pánico
  MAX_EXPOSURE: 0.50,         // cap forzado al 50%
  CRITICAL_THRESHOLD: 0.95,  // correlación > 95% → peligro extremo
  CRITICAL_EXPOSURE: 0.35,   // cap forzado al 35% en peligro extremo
  // FIX-POSTMORTEM: diversification collapse at lower threshold (0.60).
  // When BTC-WLG rolling correlation crosses 0.60, the portfolio's
  // diversification benefit has already eroded by >50%. This is an
  // early-warning gate that reduces exposure BEFORE panic levels.
  DIVERSIFICATION_COLLAPSE: 0.60,      // correlación BTC-WLG > 60% → early convergence
  DIVERSIFICATION_PENALTY: 0.05,       // -5pp sobre exposure base por debajo de 0.60
} as const;

// ── ABSOLUTE TREND GATES (Post-Mortem Oct 2026) ──────────────────────────
// Estos gates cierran la brecha entre el motor cross-sectional (BL+HRP) y
// el riesgo de mercado real. El motor rankea activos relativamente — el
// "mejor" activo en un bear market sigue teniendo retorno esperado negativo.
//
// Tres senales de mercado absoluto (Gate DXY eliminado Jul-2026):
//   1. Todos los activos negativos 3m → la diversificación no protege
//   2. BTC en bear market (returns12m < -30%) → proxy de BTC < MA200
//   3. DXY acelerándose (+5%) → ELIMINADO (Jul-2026, auditoría)
//      dxyTrend ya entra en masterRegime vía computeGlobalStress.
//      Mantenerlo también aquí era doble conteo. Ver AGENTS.md.
//   4. Correlation Convergence → early warning de diversificación colapsada
//
// Lógica:
//   - All-bearish 3m → cap exposición al 50% (cross-sectional useless)
//   - BTC bear market → cap adicional al 35% (BTC arrastra al portfolio)
//   - Correlation convergence → -0pp (desactivado, redundante con panic)
//   - Floor absoluto: 25% (nunca ir a 0 por estos gates, Tail Risk decide)
// FEAT-BEAR-VETO (Jul-2026): price-action veto sobre el motor cross-sectional.
// El motor rankea activos relativamente (BL+HRP) — en mercados bajistas sincronizados,
// el "mejor" activo sigue perdiendo dinero. Los absolute trend gates actúan como
// circuit breaker: si la mayoría de activos pierde, reducimos exposición.
// Umbrales calibrados contra drawdowns históricos (2020 COVID, 2022 Fed, 2025).
export const ABSOLUTE_TREND_GATE = {
  MAJORITY_BEARISH_CAP: 0.60,   // provisional: >50% activos returns3m < 0 → max 60%
  MOST_BEARISH_CAP: 0.40,       // provisional: >75% activos returns3m < 0 → max 40%
  ALL_BEARISH_CAP: 0.50,        // legacy safety net; superado por MOST
  BTC_BEAR_CAP: 0.35,           // BTC returns12m < -30% → max 35%
  BTC_BEAR_THRESHOLD: -0.30,    // umbral de bear market BTC (12 meses)
  CORR_EARLY_PENALTY: 0.0,      // desactivado (redundante con Correlation Panic + Tail Risk corr penalty)
  FLOOR: 0.25,                  // floor absoluto (Tail Risk + Kill Switch deciden más abajo)
  // DXY_RISK_OFF_THRESHOLD y DXY_PENALTY eliminados Jul-2026.
  //   dxyTrend ya entra en masterRegime vía computeGlobalStress.
  //   Mantener el gate aquí era doble conteo. Ver AGENTS.md.
} as const;

// ── BREADTH RISK POLICY (FOR-7DECISIONS, 31-Aug-2026) ───────────────────
// El gate legacy permanece activo como protección provisional. El candidato
// institucional se calcula en paralelo y no modifica allocations hasta superar
// validación walk-forward OOS y aprobación de riesgo.
export const BREADTH_RISK_POLICY = {
  productionMode: 'PROVISIONAL_LEGACY' as const,
  shadowMode: 'INSTITUTIONAL_CANDIDATE' as const,
  legacyAppliedLayers: ['total_exposure'] as const,
  institutionalPriority: 'after_tail_risk_and_vol_target_before_erp' as const,
  promotionStatus: 'PENDING_OOS_VALIDATION' as const,
} as const;

// ── KELLY CRITERION ───────────────────────────────────────────────────────
export const KELLY_CONFIG = {
  // Cap 30% — recalibrado: antes 20%. Mas concentracion en activos de alta conviccion.
  // Walk-forward optimizer (23-Jun-2026) recomendaba 20% por overfitting HIGH,
  // pero con DCC-GARCH + correlation panic gates activos, el riesgo de overfitting
  // esta mitigado. Permite posiciones hasta 30% en EXPANSION.
  CAP: 0.30,
  HALF_FRACTION: 0.70,  // recalibrado: antes 0.50. Sigue siendo conservador (< Kelly completo)
  // FIX-AUDIT-C11: James-Stein prior centralizado (antes hardcodeado 0.08 en kelly.ts).
  // 8% anual = retorno esperado neutro del "activo promedio".
  PRIOR_RETURN: 0.08,
} as const;

// ── VOLATILITY TARGETING ───────────────────────────────────────────────────
export const VOLATILITY_CONFIG = {
  // FIX-OVERPERF-2: recalibrado 0.22 → 0.25 → 0.20.
  // Walk-forward optimizer (36 combos, 23-Jun-2026): V20 da Sharpe 0.817 > V25 (0.805).
  // Con BTC en cartera (~20% peso) la volatilidad natural del portfolio
  // es ~20%. Con target 20%, en EXPANSION (penalty=1.0) el target efectivo = 20%,
  // permitiendo al engine operar al ~100% con volatilidad controlada.
  DEFAULT_TARGET_VOL: 0.20,

  MULTIPLIER_MIN: 0.3,
  MULTIPLIER_MAX: 1.5,

  REGIME_FACTOR_BASE: 0.60,
  REGIME_FACTOR_RANGE: 0.40,
  PENALTY_MIN: 0.4,
} as const;

// ── CEWS (Crisis Early Warning System) ─────────────────────────────────────
export const CEWS_CONFIG = {
  THRESHOLDS: {
    yieldSpread: {
      warning: 0.0,
      danger: -0.5,
    },
    creditSpread: {
      warning: 2.0,
      danger: 3.5,
    },
    m2Growth: {
      warning: 2.0,
      danger: 0.0,
    },
    vixCluster: {
      warning: 22,
      danger: 35,
    },
  },

  PENALTY_ADJUSTMENT: {
    CLEAR: 0,
    WATCH: -0.05,
    WARNING: -0.10,
    ALERT: -0.20,
  } as const,

  MAX_HISTORY_DAYS: 168,
  STORAGE_KEY: "olympus_cews_history_v1",

  // FIX-AUDIT-C6: Systemic crisis thresholds for tail risk overlay.
  // Antes hardcodeados en tailRisk.ts (VIX>40, creditSpread>5, etc.).
  //
  // FIX-DEDUP-SYSTEMIC (22-Nov-2026): ELIMINADA la banda SYSTEMIC_STRESS
  // (VIX > 35 && creditSpread > 3.5, overlay 0.45). Violaba la regla
  // institucional «una señal, una capa» (AGENTS.md → SIGNAL_REGISTRY):
  //   · vixCluster.danger = 35 y creditSpread.danger = 3.5 (CEWS_CONFIG.
  //     THRESHOLDS, arriba) son EXACTAMENTE estos dos umbrales.
  //   · El override de régimen ya convierte creditSpread > 3.5% en CONTRACTION.
  // Misma variable, mismos umbrales, misma dirección y mismo mecanismo
  // gradual que la penalización de régimen → doble conteo puro.
  // Caso real 22-Nov-2026: VIX 35,9 + spread 3,52% aplicaba ×0.45 encima de
  // una penalización de régimen de ×0.706 y del ×0.40 del bear-veto.
  // Se conservan los gates NO solapados con el régimen:
  //   · DISFUNCTIONAL (VIX 40 + spread 5.0): mucho más extremo, no se solapa.
  //   · ELEVATED (VIX 30 + stressScore 7): no depende del spread, mide la
  //     dislocación agregada (MOVE, DXY, WTI), dimensión distinta.
  SYSTEMIC_CRISIS: {
    DISFUNCTIONAL:   { vix: 40, creditSpread: 5.0, overlay: 0.35 },
    ELEVATED:        { vix: 30, stressScore: 7,  overlay: 0.60 },
  },
} as const;

// ── MASTER REGIME ──────────────────────────────────────────────────────────
export const REGIME_CONFIG = {
  CRISIS_SCORE_THRESHOLD: 25,
  // FIX MATH-02: subido 10→12 tras reducir credit multiplier 3→2 en crisis.ts.
  // Con VIX=20 y credit=2.71% el score = 10.18 < 12 → EXPANSION (correcto).
  // Con VIX=28 y credit=4.5% el score = 14.8 > 12 → CONTRACTION (correcto).
  CONTRACTION_THRESHOLD: 15,  // FIX-CALIBRATION: subido 12→15. Con VIX=22 y credit=2.5% score=13<15→EXPANSION (correcto, no es contracción real)
  PENALTY_MIN: 0.4,
  PENALTY_MAX: 1.0,
  BINARY_WEIGHT: 0.4,
  CONTINUOUS_WEIGHT: 0.6,
} as const;

// ── TAIL RISK OVERLAY — FIX-KILLSWITCH-AGGRESSIVE ─────────────────────────
// RECALIBRADO (27-May-2026): Kill Switch más agresivo.
// Auditoría externa señaló que en backtesting el MaxDD era -39% con el
// kill switch activo — esto indica que las reducciones no eran suficientes
// para evitar drawdowns severos.
//
// ANTES (FIX-SCALE-01):
//   L1: -8%  → 0.85 (15% reducción)
//   L2: -15% → 0.65 (35% reducción)
//   L3: -20% → 0.50 (50% reducción)
//   L4: -25% → 0.35 (65% reducción)
//   L5: -32% → 0.30 (70% reducción)
//
// AHORA (FIX-KILLSWITCH-AGGRESSIVE):
//   L1: -12% → 0.80 (20% reducción) — preventivo, subido de -8% (22-Jun-2026)
//   L2: -15% → 0.50 (50% reducción) — mucho más agresivo (era 35%)
//   L3: -20% → 0.30 (70% reducción) — defensivo real (era 50%)
//   L4: -25% → 0.15 (85% reducción) — casi cash (era 65%)
//   L5: -32% → 0.05 (95% reducción) — cash virtual (era 70%)
//
// FIX-L1-BTC (22-Jun-2026): L1 subido de -8% → -12%.
//   BTC (~20% del portfolio, vol 72%) genera DD de 8-10% frecuentemente
//   por volatilidad normal de crypto, bloqueando compras en todo el portfolio.
//   Con -12%, BTC puede corregir hasta ~60% sin disparar el Kill Switch L1
//   (20% × 60% = 12%), permitiendo al resto de activos seguir operando.
//   L2-L5 sin cambios: caídas más profundas sí activan protección completa.
//
// JUSTIFICACIÓN:
//   Con el antiguo kill switch, en un drawdown del -25% el motor aún
//   mantenía 35% de exposición → seguía perdiendo dinero en caídas
//   adicionales. Con la nueva calibración, en -25% solo queda 15% de
//   exposición, limitando el daño residual. En -32% la cartera está
//   prácticamente en cash (5%), preservando capital para el rebote.
//
// REFERENCIA: La auditoría externa proponía overlay=0.40 a -15%,
//   0.20 a -25%, 0.05 a -35%. Nuestra calibración es más conservadora
//   en L2 (0.50 vs 0.40) pero más protectora en L4-L5.
export const TAIL_RISK_CONFIG = {
  // FIX A2: banda intermedia L1.5 entre -12% y -15% para suavizar el cliff.
  // ANTES: L1 (-12% → 0.80) y L2 (-15% → 0.50) tenían gap de solo 3%.
  // Un mercado cayendo de -12% a -15% en días forzaba ventas masivas.
  // AHORA: L1.5 (-13.5% → 0.65) como transición gradual.
  KILL_SWITCH: {
    L1:   { threshold: 0.12,  name: "REDUCCIÓN PREVENTIVA",  overlay: 0.80, reduction: 0.20 },
    L1_5: { threshold: 0.135, name: "TRANSICIÓN GRADUAL",    overlay: 0.65, reduction: 0.35 },
    L2:   { threshold: 0.15,  name: "REDUCCIÓN MODERADA",    overlay: 0.50, reduction: 0.50 },
    L3:   { threshold: 0.20,  name: "MODO DEFENSIVO",        overlay: 0.30, reduction: 0.70 },
    L4:   { threshold: 0.25,  name: "SALIDA CASI TOTAL",     overlay: 0.15, reduction: 0.85 },
    L5:   { threshold: 0.32,  name: "PROTECCIÓN MÁXIMA",     overlay: 0.05, reduction: 0.95 },
  },
  MIN_ALLOCATION: 0.05,
} as const;

// ── DEFENSIVE STACK — SUELO DE LAS CAPAS LENTAS ───────────────────────────
// FIX-STACK-FLOOR (22-Nov-2026)
//
// PROBLEMA: las capas defensivas se multiplicaban sin tope entre sí. Estado
// real monitorizado el 22-Nov-2026:
//     volTarget 0.63 × régimen 0.706 × breadth 0.40 = 0.178 (Σtarget 18.2%)
// y, encima, Kill Switch L2 ×0.50 → 8% invertido / 92% retenido.
// Con ese 8% el motor ordenaba vender €12.542 (72% de la cartera) mientras:
//   Fear & Greed 11 (extreme fear) · RSI S&P 24.5 · BTC -68% bajo Power Law
//   prob. crisis 17.2% · p(expansión) 73% · CEWS 6/12 WATCH
//
// CAUSA: las capas NO son independientes. vol target, penalización de régimen
// y gates de tendencia/breadth observan el MISMO factor latente (estrés de
// mercado). Multiplicarlas no protege cuatro veces: amplifica un único shock
// hasta la liquidación forzada en el mínimo.
//
// REGLA: las capas LENTAS no pueden reducir la exposición por debajo del suelo
// del régimen. Las capas RÁPIDAS (Kill Switch por drawdown real, crisis
// sistémica disfuncional, correlation panic) son específicas de cartera y
// actúan DESPUÉS, SIN suelo: un stop-loss nunca se suaviza por una regla de
// escala. Si el mercado entra en pánico real, siguen mandando ellas.
//
// SLOW_FLOOR es el mínimo de exposición que puede imponer la pila lenta.
//   EXPANSION 0.60 — el vol target no puede dejar la cartera en cash en tendencia.
//   CONTRACTION 0.25 — de-risk parcial, no liquidación.
//   CRISIS 0.10 — solo el stop rápido puede ir por debajo.
export const DEFENSIVE_STACK_CONFIG = {
  SLOW_FLOOR: {
    EXPANSION:   0.60,
    CONTRACTION: 0.25,
    CRISIS:      0.10,
  } as Readonly<Record<string, number>>,
  SLOW_FLOOR_DEFAULT: 0.25,
} as const;

// ── CORE SIGNAL WEIGHTS (FIX-AUDIT-C8) ────────────────────────────────────
// Pesos del core signal score que combina régimen, BTC cycle, y risk.
// Antes hardcodeados en olympusV3.ts (0.55, 0.20, 0.25).
export const CORE_SIGNAL_WEIGHTS = {
  REGIME: 0.55,
  BTC: 0.20,
  RISK: 0.25,
} as const;

// ── ALPHA BOOST (FIX-AUDIT-C9) ────────────────────────────────────────────
// Exposición forzada cuando el core signal es favorable.
// Antes hardcodeado a 0.95 incondicional en olympusV3.ts.
export const ALPHA_BOOST_CONFIG = {
  EXPOSURE: 0.95,         // exposición cuando alpha boost se activa
  SIGNAL_THRESHOLD: 0.60, // coreSignalScore mínimo para activar el boost
} as const;

// ── DYNAMIC BTC CAPS (FIX-AUDIT-C7) ───────────────────────────────────────
// Caps dinámicos para BTC según el régimen de mercado.
// Antes hardcodeados en olympusV3.ts (0.20, 0.35, 0.10).
// EXPANSION: cap más alto (35%) — permite correr rallies en tendencia alcista.
// CONTRACTION: cap por defecto (20%) — protección estándar.
// CRISIS: cap mínimo (10%) — protección máxima en stress.
export const BTC_CAPS_BY_REGIME: Record<string, number> = {
  EXPANSION:    0.35,
  CONTRACTION:  0.20,
  CRISIS:       0.10,
} as const;

// ── FACTOR CALIBRATION (primas AQR) ───────────────────────────────────────
export const FACTOR_CONFIG = {
  // FIX-WALKFORWARD (27-May-2026): Actualizados según walk-forward test óptimo
  // nWindows=5, trainRatio=0.65 → Risk LOW, Consistencia 87.6%
  // Pesos adaptativos recomendados:
  //   momentum: 0.40 (baja de 0.45 — menos dependencia de tendencias pasadas)
  //   value:    0.25 (baja de 0.30 — value premium más errática post-COVID)
  //   quality:  0.20 (sube de 0.15 — quality es el factor más robusto OOS)
  //   lowVol:   0.15 (sube de 0.10 — lowVol protege en regímenes de alta vol)
  // Ver: walkforward_optimal_v5plus.csv
  // FIX-CAGR-BOOST (28-May-2026): Pesos recalibrados para mejorar CAGR
  // momentum subido 0.40→0.45 — captura mejor las tendencias alcistas
  // quality bajado 0.20→0.15 — reduce sesgo defensivo que lastra el CAGR
  // value y lowVol sin cambios
  DEFAULT_WEIGHTS: {
    momentum: 0.45,   // subido de 0.40 — más tendencia, captura rallies
    value:    0.25,   // igual
    quality:  0.15,   // bajado de 0.20 — menos sesgo defensivo
    lowVol:   0.15,   // igual
  },

  FACTOR_PREMIUMS: {
    momentum: 0.04,
    value:    0.03,
    quality:  0.025, // FIX: subido de 0.02 — prima quality documentada mayor tras 2020
    lowVol:   0.015,
  },

  // FIX-AUDIT-B5: alineados con marketData.ts y factorCalibration.ts [-0.05, 0.30]
  EXPECTED_RETURN_MIN: -0.05,
  EXPECTED_RETURN_MAX: 0.30,
} as const;

// ── REGIME-CONDITIONAL ASSET TILTING ────────────────────────────────────────
// Multiplicadores suaves (±10-15%) por sector y régimen que tiltan los pesos
// relativos hacia activos favorables en cada entorno macro. El tilt multiplica
// el peso base y luego se renormaliza para preservar totalInvested.
//
// DISEÑO: nudges suaves, no martillazos. El motor ya tiene capas defensivas
// (factor weights dinámicos, regime penalty, vol target, tail risk). El tilt
// solo inclina la balanza — las capas existentes hacen el trabajo pesado.
//
// EXPANSION: ligera sobreponderación a growth (crypto, semis, uranium)
// CONTRACTION: ligera sobreponderación a defensivos (gold, equity)
// CRISIS: inclinación moderada hacia safe havens (gold)

export const REGIME_TILT: Record<string, Record<string, number>> = {
  EXPANSION: {
    crypto:    1.15,   // BTC +15% — capturar rallies sin forzar el cap
    semis:     1.10,   // VVSM +10% — beta alto en expansion
    uranium:   1.10,   // URNU +10% — commodity growth
    emerging:  1.05,   // EMXC +5% — emergentes en risk-on
    gold:      0.90,   // PPFB -10% — menos hedge necesario
    equity:    1.00,   // WLG neutral — core global sin tilt
  },
  CONTRACTION: {
    crypto:    0.85,   // BTC -15% — reducir vol, sin eliminar exposicion
    semis:     0.90,   // VVSM -10% — ciclicos ligeramente reducidos
    uranium:   0.85,   // URNU -15% — commodity beta alto
    emerging:  0.90,   // EMXC -10% — emergentes vulnerables
    gold:      1.15,   // PPFB +15% — safe haven moderado
    equity:    1.10,   // WLG +10% — calidad global como ancla
  },
  CRISIS: {
    crypto:    0.70,   // BTC -30% — riesgo extremo en crisis
    semis:     0.70,   // VVSM -30% — tech sufre en flight-to-safety
    uranium:   0.65,   // URNU -35% — risk assets fuera
    emerging:  0.75,   // EMXC -25% — emergentes colapsan en crisis
    gold:      1.30,   // PPFB +30% — hedge significativo
    equity:    0.90,   // WLG -10% — calidad global resiste mejor
  },
} as const;

// ── FACTOR WEIGHTS DINÁMICOS POR RÉGIMEN ──────────────────────────────────
// FIX-BIMODAL (30-May-2026): Factor weights cambian según el régimen macro.
// EXPANSION: máximo momentum (perseguir tendencia alcista), mínimo quality.
// CONTRACTION: quality como ancla, momentum reducido (no perseguir falsos rebotes).
// CRISIS: quality + lowVol dominan (preservación de capital), momentum mínimo.
export function getFactorWeightsByRegime(regime: string): {
  momentum: number;
  value: number;
  quality: number;
  lowVol: number;
} {
  const r = (regime || '').toUpperCase();
  if (r === 'EXPANSION') {
    return { momentum: 0.55, value: 0.20, quality: 0.10, lowVol: 0.15 };
  }
  if (r === 'CONTRACTION') {
    return { momentum: 0.30, value: 0.25, quality: 0.30, lowVol: 0.15 };
  }
  if (r === 'CRISIS') {
    return { momentum: 0.15, value: 0.20, quality: 0.35, lowVol: 0.30 };
  }
  return { ...FACTOR_CONFIG.DEFAULT_WEIGHTS };
}

// ── OLYMPUS CORE v1.0 — perfil canónico de la auditoría forense ──────────
// Evidencia: Phases 9-12 (ablaciones 64 runs, bootstrap pareado bloque 21d,
// autopsia de 9 episodios del Trend Gate). Ver OLYMPUS_CORE_v1.0_SPEC.md.
//
// PRINCIPIO: "el motor más simple que conserva la evidencia de rendimiento/riesgo
// demostrada". Cada componente fuera del Core fue removido por evidencia, no por
// preferencia:
//   - Kill Switch: coste robusto (CI bootstrap excluye 0) con MaxDD bit-idéntico.
//   - Vol Target: idéntico (coste -0.64pp, MaxDD igual).
//   - Régimen macro: bit-idéntico al neutralizarlo (0 días CRISIS en muestra).
//   - BTC caps: nunca binding (ablación bit-idéntica). El control real de BTC es
//     allocation + Trend Gate + satélite → métrica BTC_TOTAL de primer nivel.
//   - Overlay discrecional: -1.27pp CAGR y -0.09 Sharpe vs 100% cuantitativo.
//   - DCC-GARCH: direccionalmente inconsistente (LW gana por criterio
//     pre-registrado) → covarianza Ledoit-Wolf es el Core.
//   - Trend Gate: EPISODIC (protege solo en 1 episodio de 9) → overlay OPCIONAL
//     con la única variante que superó el test E_both (re-entry 2 rebalanceos +
//     staged exit 0.60), documentada en TREND_GATE_FINAL_TEST.csv.
//
// El default es enabled:false — producción NO cambia hasta aprobación explícita
// (change-control §18 de la spec). Todos los campos son inmutables por diseño.
export const OLYMPUS_CORE = {
  version: "1.0.0",
  /** Perfil CORE activo (HRP puro, sin stack defensivo). Default: false = comportamiento v5.3 intacto. */
  enabled: false,
  /** Asignación Core: HRP puro (audit: único componente con Sharpe/MaxDD consistentes). */
  blend: { BL: 0.0, HRP: 1.0, MIN_VAR: 0.0 },
  /** Stack defensivo OFF en Core (evidence-based). */
  defensiveStack: {
    killSwitch: false,
    volTarget: false,
    correlationPanic: false,   // consolidado en tailRisk (que Core desactiva)
    absoluteTrendGate: false,  // controlado por overlay.trendGate
  },
  /** Overlay OPCIONAL del Trend Gate — especificación exacta del test E_both (Phase 12). */
  overlay: {
    trendGate: {
      enabled: false,
      /** CONFIRMED RE-ENTRY: exposición completa solo tras 2 rebalanceos con señal limpia. */
      reentryCleanRebalances: 2,
      /** STAGED EXIT: primera activación reduce a 60% (no salto directo a cap completo). */
      stagedFirstActivationCap: 0.60,
    },
  },
  /** Política de datos v1.0.1: prohíbe fallbacks silenciosos (MISSING/ERROR/EXPLICIT FALLBACK). */
  dataPolicy: {
    explicitFallbacks: true,   // todo fallback debe loguearse y exponerse en meta
    noSilentValues: true,
  },
} as const;

// ── STORAGE KEYS ───────────────────────────────────────────────────────────
export const STORAGE_KEYS = {
  PORTFOLIO:      "olympus_portfolio_v1",
  MACRO:          "olympus_macro_v1",
  REGIME_HISTORY: "olympus_regime_history_v1",
  DAILY_SNAPSHOTS:"olympus_daily_snapshots_v1",
  CEWS_HISTORY:   "olympus_cews_history_v1",
  DECISION_LOG:   "olympus_decision_log_v1",
} as const;

// ── NOTA: IS3Q y XNAS ELIMINADOS del portfolio (redundantes con WLG) ─────
// 0P00000WLG.F = Vanguard Global Stock Index Fund (ISIN: IE00B03HD191)
//   Selección: ROE alto, deuda baja, beneficios estables
//   Comportamiento: defensivo, baja vol (~15%), buen compounder LP
//   factorRole: "quality"
//
// IS3R.DE = iShares MSCI World Momentum Factor (ISIN: IE00BP3QZ825)
//   Selección: acciones con mejor rendimiento relativo 6-12 meses
//   Comportamiento: cíclico, sigue tendencias, vol media (~18%)
//   factorRole: "momentum"
//   *** NO confundir con Russell 2000 (Small Cap USA) ***
//
// Son complementarios: Quality defiende en correcciones, Momentum acelera en tendencias.
// Si se añade IS3R al portfolio, reducir proporcionalmente VVSM.DE o WLG
// para no concentrar demasiado en tecnología/equity (el motor no aplica un tope sectorial fijo).
// ─────────────────────────────────────────────────────────────────────────

// ── ORDER GUARD (FIX-CLIFF-CREDIT-01 · Fase 4/5 del plan de corrección) ──
// PROBLEMA: ORDER = target·NAV − actual puede ser material cuando el TARGET
//   salta de golpe (p.ej. cambio de régimen). El rebalancer es target-driven
//   y correcto; el cliff vivía en globalStress. Este guard es una CAPA DE
//   SEGURIDAD DE EJECUCIÓN, no un segundo motor de sizing:
//
//   INDICADORES → REGIME → PENALTY → TARGET → DRIFT → ORDER GUARD → ORDER
//
// REGLAS:
//   - SOLO limita BUYs. Los SELLs (trim de ciclo / sobrepeso) quedan sin cap:
//     reducir exposición nunca puede ser la orden desproporcionada peligrosa.
//   - Cap de INCREMENTO DE PESO por rebalanceo: los robots institucionales
//     no ejecutan >25% del NAV de un activo volátil en una sesión; el resto
//     queda como déficit pendiente para el siguiente rebalanceo (gap NO se
//     elimina). Esto preserva la capacidad de comprar en caídas: compras
//     repetidas hacia el mismo target siguen funcionando.
//   - Cap de VALOR absoluto por orden: límite operativo por sesión.
//   - General a TODOS los activos. Cero excepciones URNU.
//   - Ajuste a la baja de BUYs ya financiados: se reduce la orden, el déficit
//     restante se reporta en pendingDeficit (nunca se descarta).
export const ORDER_GUARD_CONFIG = {
  /** Incremento máximo de peso por activo y rebalanceo (25% del NAV). */
  MAX_WEIGHT_INCREMENT_PER_REBALANCE: 0.25,
  /** Valor máximo por orden individual en € (2.500€ por sesión). */
  MAX_ORDER_VALUE: 2500,
} as const;

// ── VETO DE COMPRA POR TECHO DE CICLO (Oct-2026) ─────────────────────────
// PROBLEMA: la señal de techo de ciclo actuaba DOS veces sobre la misma compra:
//   1) el motor ya multiplica el peso OBJETIVO del activo por allocationMultiplier;
//   2) el rebalanceador y el Smart DCA vetaban además cualquier compra con
//      shouldTrim=true (= recorte > 0 %, basta P/E 16,1 o RSI 75,1).
// Resultado: un fondo global (World) quedaba congelado aunque estuviera
// infraponderado respecto a SU objetivo ya reducido. Viola AGENTS.md
// ("una señal, una capa").
// REGLA: el objetivo ya lleva la señal; el veto duro solo se conserva en las zonas
// de peligro explícito (DANGER/EXTREME, multiplicador ≤ 0,35). En CAUTION se compra
// hasta el objetivo reducido (compra proporcional, no prohibida). Los SELL de
// recorte no cambian.
export const CYCLE_TOP_BUY_POLICY = {
  vetoZones: ["DANGER", "EXTREME"] as readonly string[],
} as const;

export function isCycleTopBuyVeto(signal?: { shouldTrim: boolean; zone: string } | null): boolean {
  return !!signal && signal.shouldTrim && CYCLE_TOP_BUY_POLICY.vetoZones.includes(signal.zone);
}
