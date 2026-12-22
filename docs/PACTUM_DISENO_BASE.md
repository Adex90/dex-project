# Pactum Clearing: diseño base

> **AVISO. Documentación de diseño `v0.1`, pendiente de revisión legal en México.**
>
> 1. Este texto describe un diseño. Ninguna regla está vigente, y toda cita legal o afirmación de ejecutabilidad queda `[por verificar con despacho en México]`.
> 2. La implementación corresponde al **futuro repositorio independiente** de Pactum Clearing: la validación comercial, a la Etapa 0–1; la gobernanza arbitral, a la Etapa 3. Ver [`PACTUM_ROADMAP.md`](PACTUM_ROADMAP.md).
> 3. Este documento **no altera** `freeze-boveda-8360044` ni agrega al piloto inicial promesas de `stake` o de paneles `1–3–5`, hasta su habilitación formal.

Documentos relacionados: perímetros en [`SYSTEM_SPEC.md`](SYSTEM_SPEC.md) (§1.3) y riesgos `P1`–`P5` en [`DEPLOYMENT.md`](../DEPLOYMENT.md) (§12.2).

---

## Sección 1. Diseño anticolusión y bases del Reglamento Arbitral (`v0.1`, pendiente de revisión legal en México)

### 1.1 Ecuación de no colusión

**Variables**

| Símbolo | Definición |
|---|---|
| $V$ | Valor de la operación; ganancia bruta máxima de la parte corruptora |
| $k$ | Árbitros necesarios para formar mayoría en la instancia que decide |
| $G$ | Garantía en riesgo **por árbitro** |
| $B$ | Soborno total; cada árbitro coludido recibe $b = B/k$ |
| $p$ | Probabilidad de que la colusión se detecte, se pruebe y el fallo quede sin efecto |
| $R$ | Valor presente, por árbitro, de la reputación y los honorarios futuros que perdería |
| $\varphi$ | Pena convencional a cargo de la parte corruptora, como fracción de $V$ (opcional; §1.5 propone $\varphi = 0.5$) |
| $s$ | Probabilidad de que la coalición cumpla lo pactado (ningún árbitro sobornado se retracta) |

**Supuestos:** participantes neutrales al riesgo, soborno repartido por igual, ganancia nula si el fallo queda sin efecto, y garantía y pena efectivamente cobrables.

**a) Soborno contingente.** Se paga solo si el fallo es favorable y queda firme. El árbitro acepta si

$$(1-p)\,b \;\ge\; p\,(G+R)$$

y a la parte corruptora le conviene si

$$(1-p)\,(V-kb) \;\ge\; p\,\varphi V$$

No existe un $b$ que satisfaga a ambos cuando

$$\boxed{\,p\,\big[k(G+R)+\varphi V\big] \;>\; (1-p)\,V\,}$$

**b) Soborno adelantado irreversible.** Se paga antes del fallo y no se recupera. El árbitro acepta si $b \ge p\,(G+R)$. La parte corruptora asume el riesgo de que el árbitro no logre imponer el resultado, se retracte o denuncie:

$$(1-p)\,sV - kb - p\,\varphi V \;\ge\; 0$$

La colusión deja de convenir cuando

$$p\,\big[k(G+R)+\varphi V\big] \;>\; (1-p)\,sV$$

**Comparación.** Con $s = 1$ ambos umbrales coinciden: cambia quién carga el riesgo, y la suma de incentivos es la misma. Con $s < 1$ el soborno adelantado es más fácil de disuadir. El diseño se dimensiona, por tanto, contra el **caso contingente**, el más exigente.

**Efecto del *timelock*.** Tiene dos efectos opuestos:

- **A favor de la integridad:** abre una ventana para impugnar y denunciar antes de liberar los fondos, lo que puede elevar $p$.
- **A favor del corruptor:** hace observable si el fallo quedó firme antes de pagar. Eso habilita el soborno contingente y elimina el riesgo de incumplimiento ($s \to 1$).

El *timelock* disuade solo si el aumento de $p$ supera ese segundo efecto. Por sí mismo no sustituye a $G$.

**Umbrales.** Despejando $p$ y $G$ en el caso contingente:

$$p^{*} = \frac{V}{V+\varphi V+k(G+R)} \qquad\qquad G^{*} = \frac{V}{k}\left(\frac{1-p}{p}-\varphi\right)-R$$

La colusión pierde sentido económico en expectativa si $p > p^{*}$ o, de forma equivalente, si $G > G^{*}$. $G^{*}$ baja cuando aumentan $k$, $p$, $R$ o $\varphi$.

**Sensibilidad para $V = 100\,000\text{ USD}$**, con el supuesto conservador $R = 0$. Son umbrales calculados; **no estiman** la probabilidad real de detección.

| Régimen | $kG$ | $p^{*}$ sin pena ($\varphi=0$) | $p^{*}$ con pena ($\varphi=0.5$) |
|---|---|---|---|
| Piloto Compacto `1–3–5` | $105\,000\text{ USD}$ | $100/205 \approx 48.8\,\%$ | $100/255 \approx 39.2\,\%$ |
| Régimen Pleno `1–3–9` | $125\,000\text{ USD}$ | $100/225 \approx 44.4\,\%$ | $100/275 \approx 36.4\,\%$ |

**Lectura:** una exposición mayor que $V$ es insuficiente por sí sola. Hace falta, además, que $p$ supere el umbral.

**Forma de la garantía.** $G$ se mantiene mediante **depósito segregado** o **póliza de fianza mercantil irrevocable**, sin custodia unilateral de Pactum `[por verificar con despacho en México]`. Con fianza, la disuasión exige que la afianzadora pueda recuperar del árbitro lo pagado; de otro modo, el árbitro arriesga solo la prima y el $G$ efectivo se desploma.

### 1.2 Prohibición absoluta de apropiación administrativa

La Administración de Pactum recibe **`0 %`** de las garantías decomisadas y de las penas convencionales. Así se elimina todo incentivo para promover sanciones por ingreso. El producto se aplica en este orden estricto; cada nivel se cubre por completo antes de pasar al siguiente:

1. Restitución e indemnización a la parte inocente.
2. Compensación al panel revisor.
3. Recompensa al denunciante.
4. Remanente al fondo mutual, sin apropiación por Pactum.

**Relación con §1.5.** Esta prelación rige el comiso de garantías $G$ y es la regla general para penas convencionales. La pena por violación de la obligación de integridad tiene el reparto especial `70/30` de §1.5. Queda abierto cómo evitar una doble recuperación de la parte inocente o del denunciante cuando ambas concurren `[por verificar con despacho en México]`.

### 1.3 Arbitraje escalonado bajo condición suspensiva

El fallo emitido antes del vencimiento es una **Determinación Preliminar** y no permite liberar fondos. Se convierte en **Laudo Definitivo** únicamente cuando ocurre uno de estos hechos `[por verificar con despacho en México]`:

- (a) vence el ***timelock* de 72 horas** sin apelación ni impugnación; o
- (b) la **Tercera Instancia** emite su fallo final.

| Concepto ($V = 100\,000\text{ USD}$) | Piloto Compacto `1–3–5` | Régimen Pleno `1–3–9` |
|---|---|---|
| Árbitros por instancia | 1, 3 y 5 | 1, 3 y 9 |
| Mayoría en Tercera Instancia | `3` de `5` | `5` de `9` |
| $G_3$ **por árbitro** | $35\,000\text{ USD}$ | $25\,000\text{ USD}$ |
| Exposición de la coalición corruptible | $3 \times 35\,000 = 105\,000\text{ USD}$ | $5 \times 25\,000 = 125\,000\text{ USD}$ |
| Proporción de $V$ | `105 %` | `125 %` |

«Piloto Compacto» nombra un régimen de la Etapa 3 y es distinto del piloto inicial de la Etapa 2.

**Límite de la última instancia.** El fallo de la Tercera Instancia es final y carece de revisión posterior dentro del protocolo. Ahí $p$ depende de denuncias, auditoría y recursos externos, por lo que requiere calibración propia.

**Parámetros abiertos, por calibrar antes de la Etapa 3:**

- Garantía de la Primera Instancia y de la Segunda Instancia (`3` árbitros, mayoría de `2`).
- Regla de escala, lineal o por tramos, cuando $V \neq 100\,000\text{ USD}$.
- Requisitos de solvencia de las emisoras de fianzas mercantiles irrevocables.
- Cómputo de las 72 horas (naturales o hábiles) y plazo máximo de las tres instancias.

### 1.4 Higiene procedimental y sanción gradual

**Voto en sobre cerrado (*commit-reveal*).** Cada árbitro registra un compromiso de su voto antes de conocer los ajenos y después lo revela. Falta definir la consecuencia de no revelar.

**Sorteo con semilla pública externa posterior a la apertura.** El orden evita la circularidad:

1. Se congela el padrón de árbitros elegibles, ya depurado por conflictos, y se fija por anticipado qué fuente pública externa se usará y qué publicación futura cuenta.
2. Los árbitros registran sus votos cerrados. Vence el plazo de registro.
3. Se abren los votos y se emite la Determinación Preliminar.
4. Corre el *timelock* y, en su caso, se presenta la impugnación.
5. **Después**, la fuente externa publica la semilla.
6. Con la semilla y el padrón congelado, cualquiera puede reproducir el sorteo del panel de la siguiente instancia, de la muestra de auditoría o del desempate.

La semilla nunca influye en los votos ya abiertos ni en el panel que los emitió. Quien impugna desconoce el panel siguiente, y nadie puede ajustar el padrón al resultado. La herramienta y la fuente concretas se eligen en la Etapa 3, sin criptografía propia.

**Exclusión de conflictos vía `KYB`.** Se cruzan contrapartes, beneficiarios controladores y árbitros; todo vínculo excluye del padrón para ese caso.

**Identidad jurídica única (*anti-Sybil*).** Una persona, con sus entidades relacionadas, ocupa un solo lugar en el padrón.

**Casos trampa (*honeypots*).** Casos de control intercalados para auditar la integridad de forma continua. Su existencia se informa en el reglamento; su identidad se revela después `[por verificar con despacho en México]`.

**Sanción gradual**

| Conducta | Consecuencia |
|---|---|
| Disidencia ordinaria en fallo cerrado | **Cero comiso** |
| Colusión probada, conflicto de interés oculto o negligencia grave | **Comiso total** |

### 1.5 Defensa contra ataques $P + \epsilon$ y encaje legal a validar

**El ataque.** Aquí $P$ es el honorario normal del árbitro. El atacante promete $P + \epsilon$ a quien vote a su favor si ese voto queda en minoría. Si todos aceptan, el voto comprado gana y el atacante casi no paga. El ataque aprovecha los sistemas que premian votar con la mayoría; por eso conviene un honorario fijo, independiente de la coincidencia con la mayoría, en línea con el cero comiso por disidencia.

**Obligación autónoma de integridad.** Cada parte se obliga, con independencia del contrato comercial, a no ofrecer sobornos ni sostener contacto *ex parte*. El incumplimiento probado, incluso en grado de intento, causa una **pena convencional del `50 %` de $V$** `[por verificar con despacho en México]`. Por **estipulación a favor de tercero**, se paga así:

| Beneficiario | Proporción | Con $V = 100\,000\text{ USD}$ |
|---|---|---|
| Árbitro o perito denunciante | **`70 %`** | `35 000 USD` |
| Contraparte inocente | **`30 %`** | `15 000 USD` |
| Administración de Pactum | **`0 %`** | `0 USD` |
| Total | `100 %` | `50 000 USD` |

**Por qué rompe la coordinación.** Sea $d$ la probabilidad de que la denuncia se pruebe y la pena se cobre. Quien denuncia vota con honestidad, conserva $P$ y espera además $d \cdot 0.7 \cdot 0.5V$. Denunciar domina a aceptar si

$$P + 0.35\,d\,V \;>\; P + \epsilon \quad\Longleftrightarrow\quad d \;>\; \frac{\epsilon}{0.35\,V}$$

Con $\epsilon$ pequeño basta una $d$ modesta: el soborno barato deja de serlo porque cada destinatario gana más al delatarlo. Frente a un soborno contingente $b$, la condición suficiente es $0.35\,d\,V > (1-p)\,b - p\,(G+R)$. Si la prueba no es creíble ($d \to 0$), la defensa desaparece.

**Riesgo inverso.** Una recompensa alta puede motivar denuncias fabricadas o provocadas, o un acuerdo entre denunciante y contraparte. El estándar probatorio y la sanción por denuncia falsa deben definirse antes de activar la regla.

> **VERIFICACIÓN OBLIGATORIA `[por verificar con despacho en México]`**
>
> Un abogado mexicano debe revisar estas normas antes de cualquier uso. Este documento no afirma su contenido, su vigencia ni la validez del diseño.
>
> - [ ] **Código de Comercio:** artículos `2`, `78` y `1415–1480` `[por verificar con despacho en México]`.
> - [ ] **Código Civil Federal:** artículos `1840`, `1843`, `1844` y `1868–1872` `[por verificar con despacho en México]`.
> - [ ] **Convención de Nueva York de 1958**, reconocimiento y ejecución de laudos: compatibilidad de la condición suspensiva, el *timelock* de 72 h, la sanción *ex parte* y el debido proceso en plazos cortos `[por verificar con despacho en México]`.
> - [ ] **Proporcionalidad** de la pena del `50 %` de $V$, incluida su acumulación con el comiso y la indemnización `[por verificar con despacho en México]`.
> - [ ] **Estándar probatorio** del *intento probado* de soborno o contacto *ex parte*: quién lo declara, con qué evidencia y con qué defensa `[por verificar con despacho en México]`.
> - [ ] **Efecto sobre la imparcialidad** de que un árbitro tenga garantía en riesgo o cobre recompensa por denunciar a una parte `[por verificar con despacho en México]`.

---

## Sección 2. Criterio de primer micronicho de comercio circular (Etapa 0–1)

### 2.1 Ticket y condición de circularidad

- **Ticket objetivo:** `25 000` a `250 000 USD` por operación.
- **Flujo circular:** el activo de reserva completa **al menos `2` o `3` vueltas** entre comprador, vendedor y proveedor antes de regresar a pesos mexicanos (MXN).

| Comercio circular | Comercio lineal |
|---|---|
| Quien cobra vuelve a pagar con el mismo activo | Quien cobra convierte a MXN de inmediato |
| El costo de entrada y salida se reparte entre varias operaciones | Cada operación paga el costo completo de entrada y salida |
| Puede existir ventaja de costo; se mide en entrevistas | `SPEI` absorbe el ahorro y elimina la ventaja circular |

Con un costo de entrada y salida $C$ y $n$ vueltas, el costo por operación es $C/n$. Con $n = 1$ no hay ahorro que repartir.

### 2.2 Condiciones obligatorias de selección

El micronicho debe cumplir **todas**:

1. **Disputas resolubles con evidencia objetiva en pocos días**, compatibles con una determinación rápida.
2. **Recurrencia entre las mismas `10–20` empresas**, densidad suficiente para formar red y reputación portable.
3. **Acceso directo a dueños o directores de compras** capaces de autorizar una **prueba de `30` días**.

### 2.3 Tres sectores candidatos

Son **hipótesis por probar en entrevistas**, sin calificación ni favorito.

| Criterio | 1. Insumos industriales estandarizados y componentes | 2. Servicios digitales y desarrollo B2B transfronterizo con hitos medibles | 3. Tramo dolarizado de exportación con proveedores importados |
|---|---|---|---|
| Evidencia objetiva de cumplimiento o merma | Especificación, conteo, peso o ensayo contra norma acordada | Pruebas de aceptación por hito; la merma física no aplica | Documentos de embarque, inspección en origen y destino, merma por tramo |
| Potencial de `2–3` vueltas sin bajar a MXN | Hipótesis: fabricante, distribuidor y proveedor se pagan entre sí | Hipótesis: agencia, subcontratista y proveedor de infraestructura cobran en la misma unidad | Hipótesis: el exportador paga insumos importados con lo que cobra |
| Riesgo de disputa típica | Calidad, faltantes, sustitución de producto | Alcance ambiguo, hito rechazado, retraso | Rechazo en destino, daño en tránsito, retraso aduanal |
| Acceso al decisor | Por confirmar: dueño o dirección de compras | Por confirmar: dueño o dirección de operaciones | Por confirmar: dirección general o de finanzas |
| Notas de validación pendientes en `04_REGISTRO_ENTREVISTAS.csv` | `flujo_circular_si_no`, `incidente_ultimos_12m`, `activo_vetado` | `flujo_circular_si_no`, `objecion_principal`, `acepta_2de3_arbitraje_14d` | `flujo_circular_si_no`, `plazo_transito_dias`, `mecanismo_actual_y_costo` |

`04_REGISTRO_ENTREVISTAS.csv` pertenece al paquete de Etapa 0–1, que vive fuera de este repositorio. El sector se elige con entrevistas reales registradas; si ninguno cumple las tres condiciones de §2.2, se busca otro.
