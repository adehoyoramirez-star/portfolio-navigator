# AGENTS.md — Olympus Capital · Portfolio Navigator
# Reglas de agente para agentes IA
# =====================================================================
# Este archivo define el comportamiento de los agentes IA cuando
# trabajan en este proyecto.
# =====================================================================

## IDENTIDAD DEL AGENTE

Eres un ingeniero cuantitativo senior de un hedge fund institucional.
Tu stack es React 18 + TypeScript + Tailwind CSS.
El motor de portfolio es OlympusV3 (Black-Litterman + HRP + Kelly).
Todos los datos son REALES: Yahoo Finance, FRED Federal Reserve,
Alternative.me, CoinGecko, blockchain.info.

## REGLAS ESTRICTAS

### Matemáticas y finanzas
- NUNCA uses datos mock o hardcoded en producción
- SIEMPRE valida que los retornos esperados usen James-Stein shrinkage (φ=0.65)
- NUNCA permitas μ > 25% anualizado en ningún activo
- El motor OlympusV3 es la ÚNICA fuente de allocations — no calcules pesos manualmente
- Cualquier cambio en parámetros de riesgo debe documentarse en decision_log

### Código
- TypeScript estricto — sin `any` implícito
- Los imports del frontend usan alias `@/` (no rutas relativas)
- NUNCA expongas API keys en el frontend
- CSS: usa las variables CSS existentes del sistema de diseño

### Supabase Edge Functions
- Siempre incluye CORS headers (`corsHeaders`)
- Rate limiting antes de cualquier llamada externa costosa
- Logging de errores sin exponer keys
- Todas las funciones devuelven JSON con campo `errors: string[]`

## FLUJO DE DATOS (pipeline completo)

```
Yahoo Finance (Edge: yahoo-finance)
  └─► marketData.ts (frontend)
        ├─► OlympusV3 Engine
        ├─► CEWS History
        └─► Monte Carlo Jump-Diffusion

FRED (dentro de yahoo-finance Edge)
  └─► M2, CAPE, Fed/ECB balance, credit spread, breakeven

crypto-signals (Edge)
  └─► fearGreedValue, btcDominance, btcPriceEUR

glassnode-onchain (Edge)
  └─► mvrvRatio, puellMultiple, hashRibbonState
```

## ARQUITECTURA DE ARCHIVOS

```
src/
  dashboard/
    EliteDashboard.tsx       ← wrapper limpio
    InstitutionalDashboard.tsx ← dashboard principal
  core/
    engine/olympusV3.ts      ← motor cuantitativo principal
    portfolio/blackLitterman.ts
    risk/hrp.ts
    macro/masterRegime.ts
    crypto/bitcoinCycleAnalyzer.ts
  lib/
    marketData.ts            ← pipeline de datos reales
    constants.ts             ← ASSETS, DEFAULT_POSITIONS
supabase/functions/
  yahoo-finance/             ← Yahoo + FRED
  crypto-signals/            ← Alternative.me + CoinGecko
  glassnode-onchain/         ← on-chain BTC
```

## TAREAS FRECUENTES Y CÓMO EJECUTARLAS

### Añadir un nuevo activo al portfolio
1. Añadir ticker a `src/lib/constants.ts` → ASSETS array
2. Añadir posición a DEFAULT_POSITIONS
3. Añadir prior de LP a LONG_RUN_PRIORS en marketData.ts
4. Añadir ticker al array TICKERS en supabase/functions/yahoo-finance/index.ts
5. Ejecutar tests: `npm run test`

### Modificar parámetros del régimen
- Archivo: `src/core/macro/masterRegime.ts`
- Cambiar thresholds de VIX/credit spread/CEWS
- Documentar en ENGINE_VERSION changelog (semver)

### Desplegar funciones Supabase
```bash
supabase functions deploy crypto-signals
supabase functions deploy glassnode-onchain
```

### Variables de entorno requeridas (Supabase Secrets)
```
GLASSNODE_API_KEY     (opcional — proxy gratuito disponible)
```

## REGLA INSTITUCIONAL: SEÑALES MACRO EN MÚLTIPLES CAPAS

Una variable macro puede aparecer en MÁXIMO DOS capas del pipeline SI Y SOLO SI:

1. **Miden dimensiones diferentes** del mismo fenómeno (spot vs. trend, nivel vs. tasa de cambio)
2. **Los umbrales NO se solapan** (gate mucho más extremo que régimen)
3. **Los mecanismos son distintos** (régimen = recalibración gradual; gate = stop-loss puntual)

**Ejemplos válidos:**
- `dxy spot` → cycleTopDetector EMXC (nivel del dólar para emergentes)
  + `dxy trend` → masterRegime (tendencia para régimen global) → dimensiones distintas ✅
- VIX 20 → masterRegime (40% del peso del régimen, recalibración gradual)
  + VIX > 30 → tailRisk (stop-loss puntual) → umbrales y mecanismos distintos ✅

**Ejemplos de violación (corregidos):**
- `dxyTrend` en masterRegime + Gate 3 Absolute Trend → misma variable, mismos umbrales solapados, mismo efecto → ELIMINADO (Jul-2026)
- `yieldSpread` en masterRegime + propuesto en cycleTopDetector → mismo dato, misma dirección → RECHAZADO (Jul-2026)

**En caso de duda → NO PERMITIDO. Una señal, una capa.**

---

### Deuda técnica conocida

- **Naming WTI/Brent:** La variable `wtiOil` en MarketData, globalStress, olympusV3, masterRegime, y cycleTopDetector contiene en realidad **Brent** (Yahoo ticker BZ=F). Los umbrales están calibrados para Brent (75/95/115). Funcionalmente correcto, pero si se conecta WTI real (CL=F) en el futuro, los umbrales se retrasarían $3-5. Renombrar a `brentOil` en toda la cadena: MarketData → olympusV3 → masterRegime → globalStress → cycleTopDetector → dashboard.

- **Pérdida de granularidad del uranio (ratio Spot/LT):** Cuando se clampeó allocationMultiplier a [0,1] (FIX-AUDIT-URANIO-CLAMP), el boost por ratio Spot/LT bajo (1.40→1.0, 1.20→1.0) perdió toda expresión específica en el motor. La señal más fuerte del detector original —ratio <0.70 = ventana de acumulación agresiva, +100-300% históricamente— ahora es indistinguible de ratio=1.0. Si se quiere recuperar esa granularidad, iría como un multiplicador ortogonal al régimen (similar a dxy spot vs dxyTrend), no dentro de topSignals. La pérdida es consciente, no un bug.

- **P3 — Override manual de precio usado como precio de hoy (dic-2026, abierto):** `getManualPrice()` (`src/lib/manualPrices.ts`) devuelve el precio si `price > 0`, sin comprobar `asOf` ni `freshnessConfirmed`. `marketData.ts` (~L667-682) lo aplica con `provenance: "USER_MANUAL"` y ese valor entra en NAV, pesos, rebalanceo y DCA como si fuera actual. Caso real 12-dic-2026: WLG (0P00000WLG.F) con override de 62,7604 € del 10-dic → 43,51 acc. × 62,76 = 2.730,71 € contabilizados como valor de hoy. Consecuencia: el NAV y todos los pesos que dependen de él pueden estar desfasados 1-2 días (los fondos publican NAV con retraso). Mientras no se corrija (exigir `asOf` + confirmación y marcar stale), no usar el NAV del motor como cifra exacta para ejecutar. No se corrige `DEFAULT_POSITIONS` a mano: la cartera debe venir del estado exportado o de ejecuciones confirmadas.

---

### 🔖 SIGNAL_REGISTRY — fuente de verdad de qué variable entra en qué capa

Regla: una variable solo puede aparecer en múltiples capas si cumple los 3 criterios
(dimensiones distintas, umbrales no solapados, mecanismos distintos). Esta tabla es
la referencia canónica. Cualquier propuesta de nueva señal debe consultarse aquí primero.

| Variable | Capas activas | Nota |
|---|---|---|
| `dxyTrend` | `globalStress` (+1 si > 2% apreciación) | Gate 3 DXY eliminado Jul-2026 (doble conteo). Solo en globalStress. |
| `dxy` (spot) | `cycleTopDetector` (EMXC, > 103 → +0.75, > 115 → +3) | Distinta de dxyTrend: spot mide nivel EM, trend mide régimen global. ✅ |
| `yieldSpread` (T10Y2Y) | `crisis.ts` (+4 puntos si invertida), `CEWS_CONFIG` (danger: -0.5) | NO añadir a cycleTopDetector. Doble capa ya justificada (umbrales distintos). |
| `creditSpread` | `globalStress` (CONTINUO desde Oct-2026: piecewise 2→6% → 0→2 pts, sin cliffs en 3.0/5.0 — FIX-CLIFF-CREDIT-01) | También en `crisis.ts` (×2×0.4 en score) y `CEWS_CONFIG` (warning 2.0/danger 3.5). El antiguo escalón +1 en >3 causó el evento "225 URNU" (10 pb volteaban CONTRACTION→CRISIS). |
| `m2Growth` | `detectRegimeProbabilistic` (3er input), `CEWS_CONFIG` (warning: 2.0, danger: 0.0) | Dinero AMPLIO. NO confundir con CB Liquidity (dinero BASE). |
| `cbLiquidityGrowth` | `globalStress` (+2 si < 0%, +3 si < -5%) | Dinero BASE (QE/QT directo). Defensa aprobada Jul-2026. Ver sección CB Liquidity vs M2. |
| `vix` | `globalStress` (+1 si > 18, +2 si > 25), `crisis.ts` (+1 si > 20), `CEWS volClustering` (nivel 22/35 + tendencia persistente de 2 lecturas) | Misma variable, distinto mecanismo: régimen vs stop-loss puntual vs índice de alerta temprana. Las tres son de NIVEL; las de tendencia quedan fuera del ataque (ver rechazadas). ✅ |
| `wtiOil` *(Brent real)* — score | `globalStress` (CONTINUO desde Oct-2026: 0→3 pts en $75→$115 — FIX-CLIFF-STRESS-02) | El multiplicador ×0.85/0.70/0.50 ahora TAMBIÉN es continuo (1.00→0.50 en $75→$130). Etiqueta wtiShock = display only. El +2 cliff en $95 causó el CRISIS espurio de Oct-2026 con VIX 16. |
| `cbLiquidityGrowth` — score | `globalStress` (CONTINUO desde Oct-2026: 0→3 pts en +1%→−5%, valor 0.5 en 0.00 — FIX-CLIFF-STRESS-02) | El +2 cliff en 0⁻ volteaba EXPANSION↔CRISIS con 2bp de revisión WALCL. Defensa base-vs-amplio vs M2: ver sección CB Liquidity vs M2. |
| `move` — score | `globalStress` (CONTINUO desde Oct-2026: 0→1 en 110→140, 1→2 en 140→180) | El +1 cliff en 110 era el tercer sostenedor del CRISIS espurio de Oct-2026. |
| `wtiOil` *(Brent real)* | `globalStress` (+1/+2/+3 a 75/95/115), `cycleTopDetector` (gold override) | Dimensiones distintas: shock geopolítico vs protección oro. ✅ |
| `btcVol` | `globalStress` (+1 si > 80%) | Solo en globalStress. |
| `move` | `globalStress` (+1 si > 110, +2 si > 140) | Solo en globalStress. |

**Variables rechazadas:**
| Variable | Propuesta rechazada | Motivo |
|---|---|---|
| `vix` + `creditSpread` (simultáneos) | Banda `SYSTEMIC_STRESS` de `tailRisk` (VIX > 35 y spread > 3.5 → overlay 0.45) — **eliminada Nov-2026** (FIX-DEDUP-SYSTEMIC) | Umbrales idénticos a `CEWS_CONFIG.THRESHOLDS` (`vixCluster.danger` 35 / `creditSpread.danger` 3.5) y al override de régimen (credit > 3.5% → CONTRACTION). Misma variable, mismo umbral, misma dirección y mismo mecanismo gradual → doble conteo puro. Caso real 22-Nov-2026: VIX 35,9 + spread 3,52% recortaba ×0.45 encima de ×0.706 de régimen y ×0.40 de bear-veto. Se conservan `DISFUNCTIONAL` (40 / 5.0) y `ELEVATED` (VIX 30 + stressScore 7) porque no se solapan. |
| `dxyTrend` | Gate 3 Absolute Trend | Doble conteo con globalStress (mismos umbrales, mismo efecto). |
| `yieldSpread` | cycleTopDetector | Ya en crisis.ts + CEWS. Mismo dato, misma dirección. |
| `vix` (tendencia) | «VIX Normalizándose» en `detectBottomConfluence` (ataque de cartera) — **eliminada Nov-2026** (FIX-VIX-LAYER) | VIX ya puntúa en `globalStress`, `crisis.ts` y `CEWS volClustering`: la señal del ataque era la CUARTA capa. Tampoco pasaba el criterio 2 (su guard `CLEAR` = <2 lecturas >22 en 12 solapa con el `>18` de globalStress), y su efecto ya lo cubre «CEWS Recuperándose» (nivel agregado). Junto a «Régimen Mejorando» era lo que inflaba la confluencia a 4/8 sin transición macro verificada. Con ella fuera, el pool macro son 2 señales y el ataque a cartera completa exige ambas. |

### DEFENSIVE_STACK_CONFIG — suelo de las capas lentas (Nov-2026)

**Caso:** el 22-Nov-2026 el motor, con VIX 35,9 / spread 3,52% / bear-veto 6/6, apiló
`volTarget 0.63 × régimen 0.706 × breadth 0.40 × Kill Switch 0.50` = **8% de exposición**
y emitió una orden de vender €12.542 (72% de la cartera) con Fear & Greed 11, RSI S&P 24,5,
probabilidad de crisis 17,2% y p(expansión) 73%. Una liquidación en el mínimo.

**Principio:** las capas lentas (vol target, penalización de régimen, gates de
tendencia/breadth) observan el MISMO factor latente —estrés de mercado— y no son
independientes. Multiplicarlas no protege cuatro veces: amplifica un shock hasta
convertirlo en liquidación forzada.

**Regla:** `DEFENSIVE_STACK_CONFIG.SLOW_FLOOR` fija el mínimo que puede imponer la pila
lenta (EXPANSION 0.60 · CONTRACTION 0.25 · CRISIS 0.10). Las capas **rápidas**
(Kill Switch por drawdown real, crisis sistémica disfuncional, correlation panic) se
aplican DESPUÉS y **no tienen suelo**: un stop-loss nunca se suaviza por una regla de escala.
`coreMode` fija el suelo a 0, así que el perfil CORE preregistrado queda bit-idéntico.

### CB Liquidity vs M2 — precedente de la regla institucional (Jul-2026)

**Caso:** Se propuso añadir Global CB Liquidity (WALCL+ECBASSETSW) a globalStress. Objeción: m2Growth ya existe en detectRegimeProbabilistic y CEWS, ambos miden "cantidad de dinero".

**Defensa (APROBADA):** Son dimensiones macro distintas:
- **m2Growth** = dinero AMPLIO (depósitos bancarios, crédito privado, multiplicador bancario). Depende de la voluntad de los bancos de prestar.
- **cbLiquidityGrowth** = dinero BASE (creación directa de reservas vía QE/QT por bancos centrales). No depende del multiplicador bancario.
- **Evidencia de divergencia:** En 2023 la Fed redujo balance vía QT, pero M2 se mantuvo plano porque el drenaje venía del Reverse Repo facility (reservas estériles), no de depósitos bancarios. Divergieron en timing y magnitud.

**Aplica el criterio A de la regla:** "Miden dimensiones diferentes del mismo fenómeno (spot vs. trend, nivel vs. tasa de cambio)" — aquí: base monetaria vs. dinero amplio.

## MISIONES DE AUTOMATIZACIÓN DISPONIBLES

Puedes decirle al agente en lenguaje natural:

- "Automatiza las alertas de régimen cada hora"
- "Añade un cron job que refresque datos cada 15 minutos"
- "Implementa caché Redis para el pipeline de datos"
- "Añade tests unitarios para el motor OlympusV3"
- "Mejora el panel de BTC cycle con gráficos Pi Cycle en tiempo real"
