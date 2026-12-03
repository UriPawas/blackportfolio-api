# 25 · Gráficas técnicas en Mercados (temporalidades, navegación libre, dibujo y Fibonacci) — especificación vinculante

3-dic-2026. Extiende la sección Mercados de `main.html` (spec 24). El usuario pidió: elegir la temporalidad de cada vela, regresar y avanzar libremente como en TradingView, y herramientas de dibujo con Fibonacci, "todo funcionando y con mi estética". Referencia de comportamiento: `25a-investigacion-tradingview.md`.

Las reglas globales 1-7 de la spec 24 siguen vigentes (ES5 en IIFE, colores solo con tokens, movimiento reducido, `Intl es-MX`, `−` U+2212, segundo canal además del color, español de México con tuteo, objetivos táctiles ≥ 44 px en ≤ 640 px, sin desborde a 375 px).

## 0. Archivos y dueños (nadie toca archivos ajenos; nadie hace `git commit`)

| Archivo | Global | Dueño |
|---|---|---|
| `api.py` + `tests/test_chart_intervalos.py` (nuevo) | — | Backend (§1) |
| `campo/mercados-chart.js` | `window.CampoMktChart` | Motor (§2) |
| `campo/mercados-draw.js` (nuevo) | `window.CampoMktDraw` | Dibujo (§3) |
| `campo/mercados.js`, `campo/mercados.css` | `window.CampoMercados` | Controlador (§4) |
| `main.html` (CAMPO_MODULES, `?v=`) | — | Orquestador |

Orden de carga: `… 'mercados-ind', 'mercados-chart', 'mercados-draw', 'mercados', 'mercados-fund', 'fx'`.

---

## 1. Backend: `/api/chart/{symbol}`

Datos medidos contra producción el 3-dic-2026:
- `range=max&interval=1d` NO da diario: Yahoo lo degrada a velas trimestrales (AAPL: 170 velas). Con `period1=-2208994789&period2=<ahora>&interval=1d` da todo el diario (AAPL: 11 587 velas desde 1980, 1.3 MB sin comprimir; Railway ya sirve gzip).
- Yahoo acepta `range=60d` con 5m/15m/30m (el backend lo pasa tal cual), `range=2y` con 60m, `range=5d` con 1m.
- Cripto ignora `interval`: `_binanceus_klines` elige el intervalo de Binance solo por `range` (`BTC-USD?range=1mo&interval=5m` devuelve 720 velas de 1 h; `range=max&interval=1d` devuelve mensuales). La clave de caché `crypto:{symbol}:{range}` tampoco lleva el intervalo.

Cambios (mínimos, sin romper a los demás llamadores — `main.js`, `campo/datos.js`, etc. siguen pidiendo lo mismo y reciben lo mismo):
1. **`range=all`** (valor nuevo; nadie lo usa hoy): acciones/índices → `period1=-2208994789&period2=<ahora>` con el `interval` pedido. Caché propia `_CHART_ALL_CACHE = _TTLCache(maxsize=16, ttl=1800)` (no la de 100 entradas: cada respuesta pesa hasta ~1.3 MB y Railway cuida RAM).
2. **Parámetro opcional `exact: int = 0`**. Solo afecta a cripto. Con `exact=1`:
   - Intervalo de Binance según el `interval` pedido: `1m→1m, 2m→1m, 5m→5m, 15m→15m, 30m→30m, 60m→1h, 1h→1h, 90m→1h, 4h→4h, 1d→1d, 5d→1d, 1wk→1w, 1mo→1M, 3mo→1M`. Desconocido → `1d`.
   - Velas necesarias = segundos del rango (`_RANGE_SECONDS`, más `60d`=5 184 000, `all`=sin tope) ÷ segundos del intervalo de Binance, redondeado hacia arriba (+2).
   - Paginación hacia atrás: pedir `limit=1000` con `endTime` (ms) = `openTime` de la vela más vieja − 1, hasta juntar las necesarias, recibir una página vacía o incompleta (< 1000), o llegar a **6 páginas**. Ordenar ascendente y quitar duplicados por `openTime`. Recortar a las últimas N necesarias.
   - Clave de caché `crypto:x:{symbol}:{range}:{interval}` (en `_CHART_ALL_CACHE` si `range=all`, si no en `_CHART_CACHE`).
   - Si Binance falla, el respaldo de CoinGecko y Yahoo queda como está hoy.
   - Sin `exact` (o `exact=0`) el comportamiento de cripto es EXACTAMENTE el actual (otros módulos dependen de él).
3. Pruebas `tests/test_chart_intervalos.py` (pytest, sin red: parchear `api._HTTP_SESSION.get`, usar `TestClient` como el resto de `tests/`; leer `tests/conftest.py` primero): `range=all` arma `period1=-2208994789`; cripto `exact=1` respeta 5m/1h/1d/1wk; paginación (3 páginas: 1000, 1000, 400 → 2 400 velas ordenadas sin duplicados); tope de 6 páginas; sin `exact` sigue igual que hoy; la caché distingue intervalos.

---

## 2. Motor: `campo/mercados-chart.js` → `window.CampoMktChart`

Se reescribe el modelo de eje X: de "todas las velas caben en el ancho" a **ventana visible con desplazamiento y zoom**, como TradingView. Todo lo demás que ya funciona (estilos, sonar, píldora del último precio, mira, paneles, comparación en %, tema, movimiento reducido, `__campo.repaints`, `ResizeObserver`) se conserva.

### 2.1 Datos
`setData(d, o)`:
- `d = { bars:[{t(ms),o,h,l,c,v}], intraday:bool, tz, dec, prev?:number, prevFrom?:int, tf:{ key:'1D', ms:86400000 } }`.
  - `bars` es TODA la historia cargada (ya no viene recortada al periodo). Puede tener 11 000+ velas: dibujar SOLO lo visible (más 1 vela a cada lado).
  - `prev` y `prevFrom`: línea "Cierre ant." solo desde `X(prevFrom) − sp/2` hasta el borde derecho (sesión actual en el preset 1D). Si faltan, no hay línea.
  - `tf.ms` = duración nominal de una vela (para extrapolar tiempo fuera de los datos y para el formato de etiquetas). `tf.key ∈ 1m 5m 15m 30m 1h 4h 1D 1W 1M`.
- `o = { animate: 'sweep' | 'fade' | false, view: ViewSpec }`. Por omisión `animate` = 'sweep' la primera vez y 'fade' después.
- El *morph* por remuestreo se elimina. `'fade'` = fundido cruzado de 220 ms: copiar el lienzo actual a un lienzo fuera de pantalla antes del cambio y dibujarlo encima con alfa `1 − e`. Lo mismo para `setType` (área ↔ velas).

`ViewSpec` (también lo recibe `setView(spec, {animate})`):
- `{ from: tMs, to: tMs }` → velas con `from ≤ t ≤ to` llenan el ancho. Si `to` ≥ tiempo de la última vela, se deja el margen derecho `RO`.
- `{ bars: N }` → últimas N velas + `RO`.
- `{ keep: true }` → conserva el TIEMPO del borde derecho y el espaciado (usar al anteponer historia: lo que el usuario ve no se mueve).
- `'reset'` → la última ViewSpec que el controlador fijó con `setView`/`setData` (no `keep`).
- Sin `view` en `setData`: `{ bars: min(n, 120) }`.

### 2.2 Ventana
Estado `vw = { r, sp }`: `r` = índice fraccional de la vela en el borde derecho; `sp` = px por vela.
- `X(i) = L.x1 − (vw.r − i + 0.5) · sp` ; `idx(x) = vw.r + 0.5 − (L.x1 − x) / sp` (fraccional).
- Visibles: `i0 = max(0, floor(idx(L.x0)))`, `i1 = min(n−1, ceil(idx(L.x1)))`.
- `RO = 3` velas de margen derecho por omisión. "En tiempo real" ⇔ `vw.r ≥ n − 1`.
- Límites: `sp ∈ [spMin, 48]` con `spMin = max(0.4, min(4, plotW / max(n,1)))`. `r ∈ [rMin, rMax]` con `vis = plotW/sp`, `rMin = min(n−1, vis·0.5 − 1)` (la primera vela llega como mucho a la mitad), `rMax = n − 1 + max(RO, vis·0.5)`.
- Escala de precio: `auto = true` por omisión → dominio = extremos de las velas VISIBLES (máx/mín si velas, cierres si área/línea), más superposiciones visibles y `prev` si su tramo es visible, con 6 % de holgura. Volumen y paneles también se escalan con lo visible (salvo `min/max` fijos del panel). Con `auto = false` el dominio es manual.

### 2.3 Gestos (ratón, táctil, teclado)
- **Arrastrar en el área de trazo** (ratón, botón principal): desplaza (`r = r0 − dx/sp`); si `auto=false`, también desplaza el precio en vertical. Cursor `grab` / `grabbing`. La mira sigue al puntero cuando no se arrastra.
- **Rueda** sobre el lienzo (`preventDefault`, listener `{passive:false}`): `|deltaX| > |deltaY|` o `shiftKey` → desplaza; si no → zoom con `factor = exp(−deltaY·0.0015)` (normalizar `deltaMode` 1 ×16 y 2 ×altura). Ancla: en tiempo real el borde derecho (la última vela no se mueve); si no, la vela bajo el cursor (`r' = a − 0.5 + (L.x1 − x)/sp'`).
- **Eje de precio** (columna derecha): arrastrar en vertical → `auto=false` y escala alrededor del centro (`span' = span0 · exp(dy·0.005)`). Doble clic → `auto=true`.
- **Eje de tiempo** (franja inferior): arrastrar en horizontal → zoom anclado al borde derecho (`sp' = sp0 · exp(dx·0.006)`). Doble clic → `setView('reset', {animate:true})`.
- **Táctil**: `touch-action: pan-y` (la página sigue desplazándose en vertical). Un dedo en horizontal → desplaza, con inercia al soltar (fricción ~0.92 por cuadro, sin inercia con movimiento reducido). Dos dedos → pellizco: zoom anclado al punto medio + desplazamiento del punto medio. **Toque largo** (≥ 400 ms sin moverse más de 8 px) → modo mira: mover el dedo mueve la mira; al soltar se oculta a los 1.2 s. Toque corto sin moverse → muestra la mira en esa vela 1.6 s.
- **Teclado** (lienzo enfocado): `←/→` mueven la mira una vela (`Shift` = 10) y la ventana la sigue si sale de lo visible; `Inicio/Fin` primera/última vela; `+`/`=` acerca y `−`/`_` aleja (×1.25, mismo ancla que la rueda); `Alt+R` → `auto=true` y `setView('reset')`; `Esc` oculta la mira. Antes que todo eso, el complemento (§2.6) recibe la tecla y puede consumirla.
- **Botón "Ir a la última vela"** (DOM, lo crea el motor dentro del host, clase `mk-golast`, `aria-label="Ir a la última vela"`, ícono de doble chevrón a la derecha): visible solo si `X(n−1) > L.x1` (la última vela quedó fuera a la derecha) o `vw.r < n − 1 − vis·0.25`. Posición: abajo a la derecha del área de trazo (`right: axisW + 8px; bottom: AXIS_H + 8px`). 32 px de diámetro (44 px en `(pointer: coarse)`), fondo `--s1`, borde `--line-strong`, `--sh-1`. Clic → anima a tiempo real (`r = n − 1 + RO`, mismo `sp`) en 360 ms.
- **Píldora "Auto"** (DOM, clase `mk-autob`, `aria-label="Ajustar la escala de precio automáticamente"`): visible solo con `auto=false`, en la esquina inferior de la columna del eje de precio. Clic → `auto=true`.
- El motor inyecta el CSS de `.mk-golast` y `.mk-autob` en su `<style id="campo-mktchart-css">` (solo tokens; aparecer/desaparecer con opacidad 160 ms; sin transición con movimiento reducido). Ambos son `<button type="button">` enfocables.

### 2.4 Eje de tiempo
Marcas por **peso** (estilo Lightweight Charts): cada vela recibe un peso comparando con la anterior en la zona del mercado (`tz`) si `intraday`, o en UTC si no: año cambió 6 · mes cambió 5 · día cambió 4 · (solo intradía) hora cambió 3 · múltiplo de 30 min 2 · de 15 min 1.5 · de 5 min 1. Se toman las velas visibles con peso > 0, se ordenan por peso desc e índice asc, y se aceptan si quedan a ≥ 72 px de todas las aceptadas. Texto: peso 6 → `2026` (peso 600), 5 → `dic`, 4 → `3` (número de día), ≤ 3 → `10:30`. Memoizar el peso por índice (se invalida en `setData`); para UTC usar `getUTC*`, para zona usar `Intl.DateTimeFormat#formatToParts` memoizado.

Etiqueta de la mira (`tag-x`): intradía `mié 3 dic 2026 · 10:35`; `1D` `mié 3 dic 2026`; `1W` `sem. del 1 dic 2026`; `1M` `dic 2026`.

### 2.5 Dibujo de series
- Velas: cuerpo `clamp(round(sp·0.7), 1, 40)`; con `sp < 3` solo la mecha alto-bajo de 1 px con el color de dirección (se elimina el agrupamiento `candleGroups`).
- Área/línea, volumen, superposiciones, bandas y paneles: solo el tramo visible.
- Comparación (%): base = primera vela visible (`ceil(idx(L.x0))`, acotada); cada comparación se rebasa a su primer valor no nulo desde esa vela. Se recalcula al vuelo para lo visible. `onCross.cmp[].pct` usa esa base. Las píldoras apiladas del borde derecho usan la última vela visible.
- Barrido inicial: recorta de `L.x0` a `L.x1` como hoy. Sonar solo si la última vela es visible. La píldora del último precio sigue en el eje aunque la vela no se vea (si su `y` cae en el dominio).
- `setView(spec, {animate:true})`: interpola `r` y `log(sp)` en 420 ms (`easeMorph`); el dominio de precio se recalcula cada cuadro. Con movimiento reducido: instantáneo.

### 2.6 Complemento (para la capa de dibujo)
`attach(plugin)` → devuelve `detach()`. Un solo complemento a la vez. El motor llama:
- `plugin.draw(ctx, api)` en cada cuadro, después de series, paneles y rótulos de ejes y ANTES de la mira y de la píldora de la mira. `ctx` con la transformación de `dpr` ya puesta, sin recorte (el complemento recorta lo suyo).
- `plugin.pointerDown(p, e) → bool` solo en la zona `'plot'` y antes de iniciar el desplazamiento. Si devuelve `true`, el gesto es del complemento: el motor captura el puntero y le pasa `pointerMove(p, e)` y `pointerUp(p, e)` hasta soltar, sin desplazar; la mira sigue al puntero.
- `plugin.hover(p) → cursor|null` en cada movimiento sin gesto activo; si devuelve texto, el motor pone ese `cursor` CSS en el lienzo; `null` → el del motor (`crosshair`).
- `plugin.key(e) → bool` antes del manejo de teclado del motor.
- `plugin.dblclick(p) → bool` antes del manejo del motor.
- `p = { x, y, zone:'plot'|'price'|'time'|'pane', touch:bool, button, shift, ctrl (ctrlKey||metaKey), alt }` en px CSS relativos al lienzo.
- Con `isPct()` el motor NO llama a `draw` ni a los eventos del complemento.

`api` (también en `chart.coords()`):
```
rect()            → { x0, x1, y0, y1, w, h, axisW, timeY }   // trazo principal; timeY = L.h − AXIS_H
n(), bars(), tf() // bars() es el arreglo vivo: solo lectura
timeToIndex(t)    // fraccional: binaria sobre bars[].t con interpolación lineal entre velas; antes de la primera o después de la última extrapola con tf.ms
indexToTime(f)    // inversa
timeToX(t), xToTime(x), indexToX(f), xToIndex(x)
priceToY(p), yToPrice(y)          // dominio mostrado en este cuadro
barAtX(x)         → { i, bar } | null   // vela real más cercana
isPct()
rgba(spec, a)     // spec: token '--accent-ink' etc. o 'A'|'B'|'C'
font(px, weight)  // cadena CSS con var(--font)
fmtPrice(v), fmtPct(v), fmtTime(t)      // fmtTime = mismo texto que tag-x
axisPill(axis, value, spec)  // dibuja en el lienzo una píldora como .tag-y/.tag-x: axis 'y' (value = precio, en la columna del eje) o 'x' (value = tiempo, en la franja inferior); fondo rgba(spec,1), texto '--on-accent', alto 18 px, radio 4
lockTouch(on)     // on → touch-action:none en el lienzo (para dibujar con el dedo); off → pan-y
redraw()
```

### 2.7 API pública
```
create(host, opts)  opts: { fmt, fmtPct, onCross, label, onView }
  onView(v): v = { fromT, toT, i0, i1, user:bool, nearStart:bool, atEnd:bool }
     user = el cambio vino de un gesto del usuario; nearStart = idx(L.x0) < 30; atEnd = última vela visible.
     Se llama tras setData/setView y durante gestos con un máximo de una vez cada 100 ms, más una al terminar.
setData(d, o), setView(spec, o), getView() → { fromT, toT, i0, i1, sp, r, auto }
setType, setCompare, setOverlays, setPanes, setVolume, live, replay, resize, repaint, destroy   // como hoy
attach(plugin), coords()
```
`live(price)`: actualiza la última vela como hoy; si se estaba en tiempo real, se sigue en tiempo real.

---

## 3. Dibujo: `campo/mercados-draw.js` → `window.CampoMktDraw`

Capa sin DOM: todo se pinta en el lienzo del motor vía `attach`. Puntos anclados en **tiempo y precio** `{t, p}` → sobreviven al cambio de temporalidad, a la carga de más historia y al desplazamiento.

```
CampoMktDraw.TOOLS = [{ key, label, pts, keys? }]   // para que el controlador arme la barra
CampoMktDraw.ICONS = { cursor, trend, ray, hline, rect, channel, fib, fibext, measure, magnet, eye, eyeOff, trash, clear }  // SVG 24×24 en texto
CampoMktDraw.create(chart, { onState }) → inst
  onState(s), s = { tool, selected:bool, count, hidden, magnet, enabled }
inst.setSymbol(sym)  inst.setTool(key)  inst.setMagnet(b)  inst.setHidden(b)  inst.setEnabled(b)
inst.deleteSelected()  inst.clearAll() → nº borrado  inst.undo() → bool  inst.state()  inst.destroy()
CampoMktDraw._t = { fibLevels, extLevels, fmtSpan, hitSegment, ... }   // puras, para pruebas
```
Íconos: `viewBox="0 0 24 24"`, `fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"`, `aria-hidden="true"`, mismo trazo que el sprite `#i-*` de `main.html`; puntos de anclaje como círculos r=1.8 rellenos.

### 3.1 Herramientas
| key | label | pts | Comportamiento |
|---|---|---|---|
| `cursor` | Cursor | 0 | Seleccionar, mover, editar. |
| `trend` | Línea de tendencia | 2 | Segmento. |
| `ray` | Rayo | 2 | Del punto 1 por el 2 hasta el borde derecho. |
| `hline` | Línea horizontal | 1 | Todo el ancho; píldora de precio permanente en el eje (`axisPill('y', p, '--accent-ink')`). |
| `rect` | Rectángulo | 2 | Zona; relleno `--accent` α 0.10, borde `--accent-ink` 1.25 px. |
| `channel` | Canal paralelo | 3 | P1-P2 = línea base; P3 fija la paralela (mismo vector desplazado al precio de P3 en su tiempo). Relleno `--accent` α 0.07, línea media punteada [4,4] α 0.6. |
| `fib` | Retroceso de Fibonacci | 2 | Ver 3.2. |
| `fibext` | Extensión de Fibonacci | 3 | Ver 3.2. |
| `measure` | Medir | 2 | Ver 3.3. No se guarda: desaparece con el siguiente clic fuera, `Esc` o al cambiar de símbolo. |

Atajos (lienzo enfocado): `Alt+T` tendencia, `Alt+H` horizontal, `Alt+F` Fibonacci, `Esc` cancela lo que se está trazando / quita la selección / vuelve a Cursor, `Supr`/`Retroceso` borra la selección, `Ctrl/Cmd+Z` deshace. **`Shift` + arrastrar** en modo Cursor sobre el área → medición rápida.

### 3.2 Fibonacci (convención de TradingView)
- **Retroceso** (P1 inicio, P2 fin): `precio(l) = p2 + (p1 − p2) · l`. Niveles: `0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618`. Así, trazado de un mínimo a un máximo, 0 queda en el máximo y 1 en el mínimo.
- **Extensión** (A inicio, B fin, C fin de la corrección): `precio(l) = pC + (pB − pA) · l`. Niveles: `0, 0.382, 0.5, 0.618, 1, 1.272, 1.618, 2, 2.618`.
- Líneas horizontales de `min(x)` a `max(x)` de los puntos (extensión: de `x(C)` a `x(C) + |x(B) − x(A)|`, mínimo 60 px). Línea diagonal punteada [3,4] uniendo los puntos (A-B-C en la extensión).
- Estética (nada de arcoíris): 0 y 1 en `--line-strong` 1 px; los demás `--accent-ink` α 0.75 1 px; **0.618 en `--accent-ink` α 1 y 1.5 px**. Franjas entre niveles consecutivos con `--accent` α 0.04, salvo la "zona dorada" 0.5–0.618 con α 0.12.
- Rótulo por nivel sobre la línea, en el extremo izquierdo: `0.618 · 185.32` (`fmtPrice`), 11 px, `--text-2` (el de 0.618 en `--accent-ink` peso 600). Si dos rótulos quedan a < 12 px en vertical, se omite el de menor importancia (orden: 0.618 > 0.5 > 0.382 > 1 > 0 > el resto).

### 3.3 Medir
Rectángulo P1-P2 con `--gain` o `--loss` α 0.12 según el signo de `p2 − p1`, flecha vertical de P1 a P2. Recuadro centrado bajo el rectángulo (o encima si no cabe), fondo `--s1` α 0.96, borde `--line-strong`, radio 8, 12 px:
- línea 1: `▲ +12.34 (+5.67 %)` / `▼ −3.10 (−1.20 %)` en `--gain`/`--loss` (flecha = segundo canal);
- línea 2: `23 velas · 1 mes 2 días` en `--text-2`. Velas = `|round(i2) − round(i1)|`. Tiempo con `fmtSpan(ms)`: `45 min`, `6 h 30 min`, `12 días`, `3 meses`, `1 año 2 meses` (días de calendario para 1D o más).

### 3.4 Colocar, seleccionar, editar
- Colocar: clic (o toque) por punto, con vista previa que sigue al puntero hasta el último punto (en táctil, al arrastrar el dedo). También vale presionar-arrastrar-soltar para herramientas de 2 puntos (si entre bajar y subir hubo > 6 px, al soltar se fija P2).
- Imán (`magnet`): el punto se ajusta al O/H/L/C más cercano (en px) de la vela más cercana a `x`, si está a ≤ 40 px. `Ctrl/Cmd` invierte el imán mientras se mantiene.
- Al terminar un trazo: queda seleccionado y la herramienta vuelve a Cursor (`onState`).
- En Cursor: pasar sobre un dibujo → `hover` devuelve `pointer` (o `move` sobre el cuerpo seleccionado / `grab` sobre un ancla) y la línea engruesa a 2 px. Clic → selecciona (tolerancia 6 px ratón, 14 px táctil). Seleccionado: anclas = círculos r 4.5 (6 táctil) relleno `--s1`, borde `--accent-ink` 1.5 px; arrastrar un ancla la edita; arrastrar el cuerpo mueve todo (Δt, Δp). Clic en vacío → quita la selección y deja pasar el gesto al motor (devolver `false` para que desplace).
- Mientras se traza o con algo seleccionado: píldoras de precio de las anclas en el eje (`axisPill('y', …)`) y, para el ancla que se arrastra, píldora de tiempo (`axisPill('x', …)`). `lockTouch(true)` mientras haya herramienta ≠ cursor o selección; `false` si no.
- Los dibujos se pintan recortados al área de trazo (`rect()`); las píldoras van fuera del recorte. Trazos 1.5 px `--accent-ink`; vista previa α 0.7. Ocultos (`hidden`) → no se pintan ni se pueden tocar.
- Deshacer: pila de hasta 20 instantáneas por símbolo (crear, mover/editar al soltar, borrar, borrar todo).

### 3.5 Persistencia
`localStorage['campo.mkt.draw.v1'] = { v:1, magnet, hidden, sym: { 'AAPL': { at: ms, d: [ { id, k, p:[{t,p}, …] } ] } } }`. Máx. 60 dibujos por símbolo y 30 símbolos (se descarta el de `at` más viejo). Lectura tolerante (cualquier cosa rara → vacío). Guardado con retardo de 250 ms.

---

## 4. Controlador: `campo/mercados.js` + `campo/mercados.css`

### 4.1 Temporalidades
```
TF = {
  '1m':  { lab:'1m',  name:'1 minuto',   iv:'1m',  range:'5d',  ms:6e4,      intra:true },
  '5m':  { lab:'5m',  name:'5 minutos',  iv:'5m',  range:'1mo', more:'60d', ms:3e5, intra:true },
  '15m': { lab:'15m', name:'15 minutos', iv:'15m', range:'60d', ms:9e5,      intra:true },
  '30m': { lab:'30m', name:'30 minutos', iv:'30m', range:'60d', ms:18e5,     intra:true },
  '1h':  { lab:'1h',  name:'1 hora',     iv:'60m', range:'1y',  more:'2y', ms:36e5, intra:true },
  '4h':  { lab:'4h',  name:'4 horas',    iv:'60m', range:'2y',  agg:4, ms:144e5, intra:true },
  '1D':  { lab:'1D',  name:'1 día',      iv:'1d',  range:'10y', more:'all', ms:864e5 },
  '1W':  { lab:'1S',  name:'1 semana',   iv:'1wk', range:'all', ms:6048e5 },
  '1M':  { lab:'1M',  name:'1 mes',      iv:'1mo', range:'all', ms:2592e6 }
}
```
- URL: `chartUrl(sym, range, iv) + '&exact=1'` (en TODAS las peticiones de la sección, incluida la diaria de rendimientos: así cripto deja de recibir semanales cuando pide diario).
- `4h`: agrega velas de 60m. Cripto (`symType` cripto o mercado 24 h): cubetas UTC `floor(t / 4h)`. Resto: por sesión (día en `tz`) en bloques de 4 h desde la primera vela de esa sesión. o = primera, c = última, h/l extremos, v suma, t = t de la primera.
- `more`: cuando `onView` llega con `nearStart` y la TF tiene `more` aún no cargado, pedir la versión `more`, fusionar por `t` (sin duplicados), `setData(..., { animate:false, view:{keep:true} })` y recalcular indicadores. Indicador discreto "Cargando más historia…" arriba a la izquierda del trazo (`.mk-hist`, con el punto pulsante de la sección) mientras dura. Una sola petición en vuelo.
- Caché `cget('tf:' + key + (more ? '+' : '') + ':' + sym, ttl)`: intradía 60 s, 1D 15 min, 1W/1M 60 min.

### 4.2 Periodos = atajos
La tira de periodos (con sus rendimientos) se queda. Cada periodo fija la temporalidad y la ventana visible:
| Periodo | TF | Ventana |
|---|---|---|
| 1D | 5m | última sesión; `prev` y `prevFrom` (primera vela de esa sesión) como hoy |
| 5D | 15m | últimas 5 sesiones |
| 1M | 1h | último mes |
| 3M / 6M / 1A | 1D | 3 / 6 / 12 meses |
| YTD | 1D | desde el 1 de enero |
| 5A | 1W | 5 años |
| Máx | 1M | toda la historia |

- Si la TF ya está cargada, solo `ch.setView({from,to}, {animate:true})` (zoom suave). Si no, se carga y `setData(d, { view:{from,to} })`.
- Cambiar la TF a mano conserva la ventana de tiempo visible: `setData(d, { view:{ from: v.fromT, to: v.toT } })` (el motor acota el espaciado).
- Estado "personalizado": cuando el usuario desplaza o hace zoom (`onView.user`) o cambia la TF a mano, la tira de periodos queda sin selección (`aria-pressed=false` en todos y el indicador `.mk-per-ind` se oculta); los rendimientos siguen visibles. Elegir un periodo lo vuelve a marcar.
- `st` guarda `tf` y `custom` (además de lo de hoy). Al abrir: si `custom` y la TF guardada existe, se usa con la ventana del periodo guardado; si no, la TF del periodo. Consulta en la URL: `iv=<key>` solo si la TF no es la del periodo.

### 4.3 Selector de temporalidad
Botón en `.mk-tools-r`, antes de Área/Velas: `<button class="btn btn-secondary btn-sm mk-tfb" aria-haspopup="true" aria-expanded aria-controls="mkTfP">` con el rótulo de la TF actual (`1D`, `1h`…) + chevrón, `aria-label="Temporalidad de las velas: 1 día"`. Ventana emergente `.mk-tfpop` (mismo aspecto y animación que `.mk-ipop`): tres grupos con encabezado ("Minutos", "Horas", "Días") y botones-ficha (`.mk-tfo`, `aria-pressed`, 44 px de alto en móvil) con el nombre largo. `Esc` y clic fuera cierran; flechas recorren las fichas. Intradía no disponible para un símbolo (respuesta vacía) → aviso "No hay velas de {name} para este símbolo." y se regresa a la TF anterior.

### 4.4 Barra de dibujo
- Escritorio (≥ 900 px): riel vertical a la izquierda del trazo dentro de `.mk-plot` (`grid-template-columns: 44px minmax(0,1fr)`), botones de 36 × 36 con `--r-sm`. Menos de 900 px: fila horizontal sobre el trazo con desplazamiento horizontal sin barra y desvanecido en los bordes; botones de 44 × 44.
- Orden: herramientas de `CampoMktDraw.TOOLS` (cursor primero), separador, Imán (conmutador), Ocultar dibujos (conmutador, ícono `eye`/`eyeOff`), Eliminar selección (deshabilitado sin selección), Borrar todos (deshabilitado con `count` 0; pide nada, borra y muestra el aviso con "Deshacer" ya existente → `inst.undo()`).
- Botón: `aria-label` + `data-tip` con el nombre y el atajo (`Retroceso de Fibonacci · Alt+F`). Activo: `aria-pressed=true`, fondo `--accent-soft`, color `--accent-ink`. Reposo: `--text-2`, hover `--s2`. Foco `--ring`.
- `onState` del dibujo actualiza la barra. En modo comparación: `inst.setEnabled(false)`, barra deshabilitada con nota `data-tip` "Los dibujos se ocultan al comparar".
- `inst.setSymbol(sym)` en cada cambio de símbolo.

### 4.5 Lo que cambia en el resto del controlador
- `fetchPeriod` desaparece en favor de `fetchTF`; `rt.main = { bars (toda la historia de la TF), meta, intraday: tf.intra, tz, prev, prevFrom, tf }`. `rt.daily` (5y diario, rendimientos y estadísticas) sigue igual, ahora con `&exact=1`.
- Indicadores: se calculan sobre `rt.main.bars` completos (sin recortar). VWAP solo con TF intradía.
- Comparación: solo con TF `1D`, `1W` o `1M` (deshabilitada en intradía con la nota de hoy, "La comparación usa velas diarias o mayores."); cada comparado se pide con la MISMA TF (y su `more` si el principal ya lo cargó) y se pasa completo. El % de las fichas se recalcula con la ventana visible (`onView`, primera y última vela visibles).
- `live(price)` solo si la última vela de la TF es de la sesión/día actual (como hoy).
- `mk-cv` gana `touch-action` desde el motor; no poner `overflow:hidden` que corte las píldoras.

## 5. Verificación (orquestador)
Arnés `_dev_mercados.html` (copia de `main.html` + auth simulada) contra `api.py` local en `127.0.0.1:8000`. Comprobar en claro y oscuro, 1280 px y 375 px: cada TF carga; los periodos animan; arrastre, rueda, pellizco (emulado), ejes, "Ir a la última vela", "Auto"; carga de más historia al llegar al inicio en 1D; cripto 5m da velas de 5 min; cada herramienta se traza, selecciona, mueve, borra, deshace y persiste tras recargar y tras cambiar de TF; Fibonacci con los precios correctos; nada desborda a 375 px; consola limpia.
