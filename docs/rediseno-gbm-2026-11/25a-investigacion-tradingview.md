# Investigación: comportamiento de la gráfica de TradingView

Referencia para reproducir las interacciones en un motor propio en `<canvas>`. Sin librerías de TradingView.

**Leyenda de confianza**
- **[F]** confirmado en una fuente oficial (centro de ayuda, documentación de Lightweight Charts o Charting Library).
- **[B]** dato de un resumen de búsqueda o de una fuente secundaria; no verificado en la página oficial.
- **[M]** de memoria, no confirmado. Verificar en la app antes de fijarlo como requisito.
- **[NC]** no confirmado: no se encontró en ninguna fuente consultada.

**Nota de alcance.** Las cifras de Lightweight Charts (LWC) son la librería pública de TradingView y el valor por defecto de su API. No son necesariamente el comportamiento exacto de la app web de tradingview.com.

---

## 1. Temporalidades y botones de rango

### Menú de intervalos (barra superior) [F]
Fuente: artículo "Time intervals: a quick introduction and tips" (centro de ayuda).
- **Ticks:** 1, 10, 100, 1000. Cada vela agrupa un número fijo de operaciones, no tiempo.
- **Segundos:** 1, 5, 10, 15, 30, 45.
- **Minutos:** 1, 2, 3, 5, 10, 15, 30, 45.
- **Horas:** 1, 2, 3, 4.
- **Días:** 1 día, 1 semana, 1 mes, 3, 6 y 12 meses. Semanas y meses van en el grupo de días, no en grupo propio.
- **Rangos:** 1, 10, 100, 1000 (tipo de gráfico Range; una barra nueva aparece al moverse el precio una cantidad fija).
- **Intervalo personalizado [F]:** "Añadir intervalo personalizado" (p. ej. 205 min, 82 días, 37 semanas). Atajo: clic en el gráfico, escribir minutos y Enter; máximo 1 440 minutos (24 h).
- **Favoritos [F]:** la estrella fija un intervalo en la barra superior; el botón de eliminar lo oculta.

### Reglas de agregación de vela [F]
- Cada vela muestra apertura, máximo, mínimo y cierre de su intervalo.
- Mercado abierto: la última vela puede estar incompleta y cambia con cada operación. Cripto (24/7) se actualiza siempre.
- Mercado cerrado: la última vela no cambia hasta la siguiente apertura.
- Sesión parcial: la última vela de la sesión puede ser más corta. Ejemplo oficial: vela de 45 min que empieza 15:30 con cierre a 16:00 contiene solo 30 min.
- Fin de vela = inicio + duración del intervalo (vela de 45 min de 11:45 termina a 12:30).

### Botones de rango inferiores (1D, 5D, 1M, 3M, 6M, YTD, 1A, 5A, Todo)
- **[F] 1D:** una sesión de negociación con velas de **1 minuto**. Fuente: "Getting started with Supercharts".
- **[F] Todo (All):** todo el historial disponible con velas **mensuales**. Misma fuente.
- **[F] "Ir a" (Go to):** fecha concreta o rango personalizado.
- **[B] Mapeo para 5D, 1M, 3M, 6M, YTD, 1A, 5A:** el artículo "Chart view mode" describe el mapeo de la **vista de gráfico del screener**, no el gráfico principal. Ese mapeo es: 1D = 5 min; 5D = 15 min; 1M = 1 h; 3M = 4 h; 6M y YTD = 1 día; 1A = 1 semana; 5A y Todo = 1 mes. Usarlo como punto de partida, no como verdad para el gráfico principal.
- **[B] Móvil:** en pantallas pequeñas el rango se elige desde un menú desplegable (blog de TradingView).
- **[M] Rango visible tras pulsar un botón:** se asume que el botón encuadra el rango de tiempo y que el margen derecho queda como el de la configuración normal. No confirmado.
- **Atajo de escritura [B]:** un número seguido de D, W o M fija la temporalidad (5D = gráfico de 5 días; 1M = gráfico mensual). Es un mecanismo distinto de los botones de rango.

---

## 2. Navegación (escritorio)

### Valores de referencia de Lightweight Charts (TimeScale) [F]
| Opción | Valor por defecto | Qué hace |
|---|---|---|
| `barSpacing` | **6 px** | Separación entre barras. |
| `minBarSpacing` | **0.5 px** | Zoom mínimo (alejado). |
| `maxBarSpacing` | **0** (sin límite) | Zoom máximo; 0 = sin efecto. |
| `rightOffset` | **0** barras | Margen derecho en barras. |
| `rightOffsetPixels` | indefinido | Igual que `rightOffset` pero en px; tiene prioridad. |
| `fixLeftEdge` | `false` | Impide desplazar a la izquierda de la primera barra. |
| `fixRightEdge` | `false` | Impide desplazar a la derecha de la barra más reciente. |
| `rightBarStaysOnScroll` | `false` | Mantiene fija la barra bajo el cursor al hacer scroll. |
| `shiftVisibleRangeOnNewBar` | `true` | Si la última barra es visible, el rango avanza al llegar una barra nueva. |
| `lockVisibleTimeRangeOnResize` | `false` | Rango temporal al redimensionar. |
| `secondsVisible` | `true` | Muestra segundos en datos intradía. |
| `timeVisible` | `false` | Muestra hora además de fecha en el eje. |
| `ticksVisible` | `false` | Pequeñas marcas en el eje de tiempo. |
| `ignoreWhitespaceIndices` | `false` | Ignora huecos al dibujar rejilla y crosshair. |

**Interacciones (LWC, HandleScrollOptions) [F]:** `mouseWheel`, `pressedMouseMove`, `horzTouchDrag` y `vertTouchDrag` están todos en **`true`**.

**Escala (LWC, HandleScaleOptions) [F]:** `mouseWheel` = **`true`** y `pinch` = **`true`**. `axisPressedMouseMove` (escalar arrastrando el eje) y `axisDoubleClickReset` (doble clic para restablecer) existen, pero la página no dio su valor por defecto [NC]. Según mi memoria ambos suelen valer `true` [M].

**Desplazamiento cinético (LWC, KineticScrollOptions) [F]:** `touch` = **`true`**; `mouse` = **`false`**. Es decir, la inercia está activa en táctil y apagada con ratón por defecto.

**Campos no encontrados en la documentación consultada [NC]:** `leftOffset`, el tipo de `handleScroll`/`handleScale` a nivel de TimeScale, y el valor de carga de historia.

### Comportamiento de la app web (escritorio)
- **Arrastrar (pan) [F, LWC]:** botón izquierdo sobre el área del gráfico desplaza el rango horizontalmente (`pressedMouseMove`).
- **Rueda del ratón [F, LWC]:** hace zoom de la escala temporal (`mouseWheel` en handleScale). **Punto de anclaje: [M]** el cursor, de forma que la barra bajo el puntero permanece en su sitio. No confirmado en la documentación; verificar en la app.
- **Shift + rueda [F, atajo oficial]:** desplaza a izquierda/derecha.
- **Ctrl + rueda [F, atajo oficial]:** zoom en un área enfocada.
- **Arrastrar el eje de precio [M]:** escala vertical; arrastrar el eje de tiempo: zoom horizontal. Soportado por `axisPressedMouseMove` en LWC (valor por defecto no confirmado).
- **Doble clic en ejes [M]:** restablece la escala. Soportado por `axisDoubleClickReset`.
- **Autoescala [NC]:** no se encontró su configuración en las fuentes; en la app es un botón de la escala de precio (verificar).
- **"Ir al último dato / tiempo real" [NC]:** no se confirmó el botón ni su comportamiento. Atajo oficial relacionado: **Alt + Shift + flecha derecha** = "Move chart to the last bar" [B].
- **Margen derecho [F, LWC]:** por defecto 0 barras (la última vela toca el borde). La app de TradingView suele dejar un margen; el valor exacto no está confirmado [NC].
- **Carga de historia al llegar al borde izquierdo [NC]:** no confirmado en las fuentes. Se asume carga bajo demanda.

### Atajos de teclado [F, lista oficial de Charting Library]
| Acción | Atajo |
|---|---|
| Restablecer gráfico | **Alt + R** |
| Zoom in / out | **Ctrl + ↑** / **Ctrl + ↓** |
| Mover 1 barra | **←** / **→** |
| Desplazar al extremo | **Ctrl + ←** / **Ctrl + →** |
| Desplazar izq./der. | **Shift + rueda** |
| Zoom en área enfocada | **Ctrl + rueda** |
| Deshacer / Rehacer | **Ctrl + Z** / **Ctrl + Y** |
| Navegación por teclado | **Alt + Z** (o Tab con `accessible_keyboard_shortcuts`) |
| Añadir alerta | **Alt + A** [B] |
| Cruz (crossline) | **Alt + C** [B] |
| Captura del gráfico | **Alt + S** en la lista oficial dice "copiar enlace a la imagen"; un post antiguo dice "captura". Conflicto; usar la lista oficial. |

Teclas de flecha y Ctrl+flecha desplazan en la lista de Charting Library (fuente F).

---

## 3. Móvil / táctil

Fuentes: documentación de Charting Library para móvil y artículo de ayuda [B]. La app web no se verificó en un dispositivo.
- **Desplazar (pan) [F, LWC]:** `horzTouchDrag` y `vertTouchDrag` = `true`. Un toque y arrastre desplaza el gráfico.
- **Pellizco (zoom) [F, LWC]:** `pinch` = `true` por defecto, solo en dispositivos táctiles. Escala la serie.
- **Inercia [F, LWC]:** cinética táctil activa por defecto (`touch: true`).
- **Mira (crosshair) [B]:** pulsación larga sobre una barra muestra OHLC y valores de indicadores; el toque simple sale de ese modo. Pulsación larga sobre las escalas abre un menú contextual y activa el modo crosshair (desarrolladores). En modo de seguimiento, el crosshair se mueve con el dedo y la página deja de hacer scroll [B].
- **Doble toque [B]:** activa el modo de movimiento de líneas; arrastrar vertical reposiciona la línea.
- **Dibujo táctil [NC]:** no encontré gestos oficiales de dibujo en móvil para la app de consumo. Los gestos de arriba son de la librería; la app puede diferir.
- **Botones de zoom/desplazamiento en táctil [B]:** una opción muestra botones de zoom y movimiento; aparecen al pulsar la escala de tiempo.

---

## 4. Herramientas de dibujo

Fuentes principales: centro de ayuda ("Fib Retracement", "Trend-based fib extension", "Price range", "Drawing tools available on TradingView", "Magnet Mode") y la wiki de Fib Retracement (redirige a la página de soporte 43000518158).

### Colocación y edición (general)
- Colocar puntos: [NC] no se confirmó si es clic-mover-clic o arrastrar en la app. Convención habitual de TradingView: clic para el primer punto, mover y clic para el segundo (click-move-click). **[M]**
- Editar: se selecciona con clic; aparecen asas (handles) en los puntos; arrastrar un asa mueve ese punto. **[M]**
- **Coordenadas [F]:** el diálogo "Coordinates" permite fijar cada punto con número de barra y precio.
- **Borrar [M]:** Supr (Delete). La lista oficial de atajos que se consultó no incluyó eliminar ni bloquear (NC).
- **Clonar [F]:** Ctrl + arrastrar. **Copiar/pegar [F]:** Ctrl+C, Ctrl+V.
- **Mover con flechas [F]:** ← → ↑ ↓ mueven el dibujo seleccionado.
- **Multi-selección [F]:** Ctrl + clic.
- **Ocultar todos los dibujos [F]:** Ctrl + Alt + H.
- **Bloquear [NC].**

### Modo imán (magnet) [F/B]
- **Activación [F]:** icono de imán en la barra izquierda; al estar activo se ve en azul. Mantener Ctrl (Windows) / Cmd (Mac) para activarlo o desactivarlo temporalmente mientras se dibuja o edita.
- **Fuerte [B]:** los puntos se pegan a Open, High, Low o Close de la barra más cercana, sin importar la distancia.
- **Débil [B]:** el punto se pega solo si el cursor está cerca de un valor; si no, queda libre.
- **Umbral de distancia [NC]:** no encontré cifra en píxeles.
- **Ajuste a indicadores [B]:** opción "Snap to indicators" para que los valores de indicadores superpuestos también sean puntos de anclaje.

### Línea de tendencia, horizontal, rayo, vertical, rectángulo, canal paralelo
- **[NC]** no pude leer las páginas de estas herramientas con el tiempo disponible. Los comportamientos de extensión izq./der., rayo (extensión a la derecha) y canal (3 puntos) están **[M]** y deben verificarse antes de implementar.

### Retroceso de Fibonacci (Fib Retracement) [F]
- **Puntos:** dos puntos extremos (inicio y fin del movimiento). La distancia vertical entre ambos se divide en niveles.
- **Niveles clave [F]:** 23.6 %, 38.2 %, 61.8 % y 100 %.
- **Capacidad [F]:** 24 niveles configurables, incluidos 0 % y 100 % (los dos extremos de la línea).
- **Niveles entre 0 y 1** son retrocesos; **mayores que 1** son retrocesos externos; **menores que 0** son extensiones. Cada nivel tiene casilla para mostrarlo u ocultarlo y se puede introducir un ratio personalizado.
- **Niveles por defecto (valores y cuáles vienen activos) [NC].** La página oficial no lo dice. Un artículo de la comunidad sugiere que el usuario recorta a 0; 0.382; 0.5; 0.618; 0.786; 1, lo que implica que hay niveles extra por defecto (p. ej. 0.236). **[M]** Mi memoria es 0, 0.236, 0.382, 0.5, 0.618, 0.786, 1 activos por defecto. **Confirmar abriendo la pestaña Niveles en la app.** No usar como dato verificado.
- **Colores por defecto [NC].** Cada nivel tiene color y opacidad propios; "Use one color" aplica un solo color a todo. Fondo entre niveles: visibilidad y opacidad ajustables.
- **Etiquetas [F]:** Precio (mostrar/ocultar junto a cada nivel); Niveles (valor absoluto o porcentaje; la página no menciona el ratio como opción explícita); Labels (posición del valor a lo largo de la línea); Text (texto personalizado y su posición); Font size.
- **Opciones [F]:** "Extend Lines Left/Right" (prolonga indefinidamente); "Reverse" (refleja verticalmente la herramienta; invierte la dirección); "Background" (relleno entre niveles); "Fib levels based on log scale" (solo con escala logarítmica activa).
- **Visibilidad por temporalidad [F]:** se puede mostrar u ocultar por intervalo (intradía y diario).
- **Alertas [F]:** mínimo y máximo de la tendencia.

### Extensión de Fibonacci basada en tendencia (Trend-Based Fib Extension) [F]
- **Tres puntos [F]:** (1) inicio del movimiento, (2) fin del movimiento, (3) fin de la corrección en contra.
- **Niveles por defecto [NC].** La página no los lista. Valores de referencia en la comunidad: 1.272, 1.618, 2.618 [B, no confirmado como defaults]. Para alertas, la ayuda sugiere 0.618, 1.0 y 1.618 como objetivos recomendados (no como defaults) [F].
- La página no indicó colores por defecto [NC].

### Medir / Rango de precio (Price range) [F]
Fuente: "Date and price range drawing tools" (centro de ayuda).
- **Puntos:** dos puntos en sentido vertical [F]. Si se hace con clic o arrastre no se detalla [NC].
- **Muestra:** un cuadro sombreado entre los dos precios y una etiqueta con tres valores [F]:
  - diferencia absoluta de precio;
  - variación porcentual;
  - pips (ticks).
- **Extend [F]:** prolonga la herramienta horizontalmente hasta el infinito.
- **Stats [B]:** el diálogo permite activar más datos; la lista de estadísticas es común a varias herramientas.

### Medir por fecha (Date range) [F/B]
- Número de barras (velas) dentro del periodo.
- Tiempo transcurrido de calendario entre los dos anclajes.
- Volumen (opción).

### Medir (Measure) [B]
- Mide distancia entre barras en cualquier dirección y muestra el cambio de precio.

### Persistencia de dibujos [NC / M]
- **Anclaje a tiempo y precio al cambiar temporalidad [M]:** los dibujos están anclados a tiempo (índice de barra o marca de tiempo) y a precio, así que se conservan al cambiar de temporalidad. Verificar: no lo confirmó la documentación.
- **Guardado por símbolo [M]:** los dibujos pertenecen al símbolo y al gráfico. Verificar.

---

## 5. Detalles visuales (sensación "TradingView")

Estos puntos son en su mayoría de memoria o de la práctica visual. Verificar en la app.
- **Etiqueta de precio en el eje [M]:** mientras se arrastra un punto o se mueve el crosshair, el eje de precio muestra una etiqueta con el valor exacto, sobre un fondo de color de acento.
- **Etiqueta de tiempo en el eje [M]:** igual en el eje horizontal con la fecha/hora de la barra.
- **Resaltado de la franja [M]:** al seleccionar un dibujo, sus extremos se resaltan en los ejes (franja de tiempo y de precio que cubre el dibujo).
- **Cursor [M]:** cruz (cross) por defecto al dibujar; cambia a mano al pasar sobre un asa; a flecha de movimiento al arrastrar un dibujo.
- **Crosshair [B]:** línea punteada horizontal y vertical con etiquetas en los ejes; en el móvil aparece al pulsación larga.
- **Fondo de niveles Fib [F]:** relleno opcional entre niveles, con opacidad configurable.

---

## Resumen de lo que requiere verificación en la app

1. Niveles por defecto de Fib Retracement y Trend-Based Fib Extension: y sus colores.
2. Mapeo exacto de los botones de rango (5D a 5A) para el gráfico principal.
3. Punto de anclaje del zoom con rueda y valor del margen derecho.
4. Valor de `axisPressedMouseMove` y `axisDoubleClickReset` por defecto.
5. Umbral del modo imán fuerte/débil.
6. Modo de colocación de puntos (clic-mover-clic o arrastre).
7. Comportamiento del botón "Ir al último dato" y de la autoescala.
8. Comportamiento de la carga de historia en el borde izquierdo.
9. Gestos táctiles de dibujo en la app de consumo.

## Fuentes consultadas

- LWC TimeScaleOptions: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/TimeScaleOptions
- LWC HandleScrollOptions: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/HandleScrollOptions
- LWC HandleScaleOptions: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/HandleScaleOptions
- LWC KineticScrollOptions: https://tradingview.github.io/lightweight-charts/docs/api/interfaces/KineticScrollOptions
- Time intervals: https://www.tradingview.com/support/solutions/43000747934-time-intervals-a-quick-introduction-and-tips/
- Getting started with Supercharts: https://www.tradingview.com/support/solutions/43000746464-getting-started-with-supercharts/
- Fib Retracement: http://www.tradingview.com/support/solutions/43000518158-fib-retracement/
- Trend-based fib extension: https://www.tradingview.com/support/solutions/43000518137-trend-based-fib-extension-drawing-tool/
- Date and price range: https://www.tradingview.com/support/solutions/43000516996-price-range/
- Magnet Mode: https://www.tradingview.com/support/solutions/43000722509-magnet-mode/ (la página consultada devolvió datos parciales)
- Drawing tools: https://www.tradingview.com/support/solutions/43000703396-drawing-tools-available-on-tradingview/
- Lista de atajos (Charting Library): https://www.tradingview.com/charting-library-docs/latest/getting_started/Shortcuts/
- Lista oficial de atajos: https://www.tradingview.com/support/shortcuts/ (la página no devolvió el contenido de los atajos en la consulta; los valores de la tabla vienen de la documentación de Charting Library)
- Chart view mode (mapeo de rangos del screener): https://www.tradingview.com/support/solutions/43000724233-chart-view-mode/
- Documentación móvil de Charting Library: https://www.tradingview.com/charting-library-docs/latest/mobile_specifics/
