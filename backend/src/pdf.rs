//! PDF del servidor: un maquetador mínimo sobre `pdf-writer` (Rust puro, sin
//! navegador ni dependencias del sistema) para los documentos del cliente.
//!
//! - **Institucional:** negro sobre blanco, tamaño carta, márgenes de 3/4 de
//!   pulgada, la marca de dos lingotes dibujada en vectores y Geist (la de la
//!   app, SIL OFL 1.1) incrustada: Regular y Bold para texto, Mono para cifras
//!   y hashes. Se ve igual en cualquier lector (`pdf_fonts`).
//! - **Determinista:** el mismo documento da los mismos bytes. Sin fecha de
//!   creación; el identificador del archivo es el resumen del documento.
//! - **Auditable:** los flujos de contenido no se comprimen y cada texto ASCII
//!   queda legible en el archivo (cifras, hashes y la raíz Merkle se pueden
//!   buscar con `grep`). Solo las fuentes van comprimidas.
//! - **Texto:** WinAnsiEncoding (CP1252): el español entra completo; un
//!   carácter fuera de la tabla sale como `?`, nunca se descarta en silencio.

use crate::{
    pdf_fonts::{self, Incrustada},
    plantillas::pdf as t,
};
use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, Utc};
use pdf_writer::{types::FontFlags, Content, Filter, Finish, Name, Pdf, Rect, Ref, Str, TextStr};

/// Carta: 8.5 × 11 pulgadas, en puntos.
pub const ANCHO: f32 = 612.0;
pub const ALTO: f32 = 792.0;
const MARGEN: f32 = 54.0;
const DERECHA: f32 = ANCHO - MARGEN;
/// Donde empieza el cuerpo y hasta donde llega (encabezado y pie fuera).
const CUERPO_ARRIBA: f32 = ALTO - 70.0;
const CUERPO_ABAJO: f32 = 64.0;
/// El espacio a cada lado del texto de una celda.
const RELLENO: f32 = 4.0;
/// La marca y lo que es, en el encabezado de cada página: una bóveda de
/// custodia patrimonial y tesorería, nunca un "banco" (LIC art. 105).
pub const MARCA: &str = "SYNTHETIC CAPITAL";
// [LEGAL_REVIEW] art. 105 LIC (Risk 70)
pub const DESCRIPTOR: &str = "BÓVEDA DE CUSTODIA PATRIMONIAL Y TESORERÍA";

/// Las cuatro fuentes que se usan, todas de la familia Geist.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fuente {
    Normal,
    Negrita,
    Mono,
    MonoNegrita,
}

impl Fuente {
    const TODAS: [Fuente; 4] = [Fuente::Normal, Fuente::Negrita, Fuente::Mono, Fuente::MonoNegrita];

    fn recurso(self) -> Name<'static> {
        match self {
            Fuente::Normal => Name(b"F1"),
            Fuente::Negrita => Name(b"F2"),
            Fuente::Mono => Name(b"F3"),
            Fuente::MonoNegrita => Name(b"F4"),
        }
    }

    fn incrustada(self) -> &'static Incrustada {
        match self {
            Fuente::Normal => &pdf_fonts::NORMAL,
            Fuente::Negrita => &pdf_fonts::NEGRITA,
            Fuente::Mono => &pdf_fonts::MONO,
            Fuente::MonoNegrita => &pdf_fonts::MONO_NEGRITA,
        }
    }
}

// -----------------------------------------------------------------------------
// Texto: WinAnsiEncoding y anchos (los de la fuente, en milésimas de em)
// -----------------------------------------------------------------------------

/// El byte de WinAnsiEncoding de un carácter; `?` si no está en la tabla.
pub fn win_ansi(c: char) -> u8 {
    match c as u32 {
        0x20..=0x7E | 0xA0..=0xFF => c as u8,
        _ => match c {
            '€' => 0x80,
            '‚' => 0x82,
            '„' => 0x84,
            '…' => 0x85,
            '‘' => 0x91,
            '’' => 0x92,
            '“' => 0x93,
            '”' => 0x94,
            '•' => 0x95,
            '–' => 0x96,
            '—' => 0x97,
            '™' => 0x99,
            // El signo menos tipográfico, como guion.
            '−' => b'-',
            '\t' | '\n' | '\r' => b' ',
            _ => b'?',
        },
    }
}

/// Un texto en WinAnsiEncoding.
pub fn codificar(texto: &str) -> Vec<u8> {
    texto.chars().map(win_ansi).collect()
}

/// El ancho de un byte de WinAnsiEncoding en milésimas de em.
fn ancho_byte(b: u8, fuente: Fuente) -> u16 {
    fuente.incrustada().anchos.get(usize::from(b).wrapping_sub(0x20)).copied().unwrap_or(0)
}

/// El ancho de un texto en puntos.
pub fn ancho(texto: &str, fuente: Fuente, tam: f32) -> f32 {
    let milesimas: u32 = texto.chars().map(|c| u32::from(ancho_byte(win_ansi(c), fuente))).sum();
    milesimas as f32 * tam / 1000.0
}

/// Corta un texto en líneas que caben en `maximo` puntos: por palabras, y una
/// palabra más larga que la línea (un hash) por caracteres.
pub fn partir(texto: &str, fuente: Fuente, tam: f32, maximo: f32) -> Vec<String> {
    let mut lineas = Vec::new();
    let mut linea = String::new();
    for palabra in texto.split(' ').filter(|p| !p.is_empty()) {
        let candidata = if linea.is_empty() { palabra.to_owned() } else { format!("{linea} {palabra}") };
        if ancho(&candidata, fuente, tam) <= maximo {
            linea = candidata;
            continue;
        }
        if !linea.is_empty() {
            lineas.push(std::mem::take(&mut linea));
        }
        let mut resto = palabra.to_owned();
        while ancho(&resto, fuente, tam) > maximo {
            let mut corte = resto.chars().count();
            while corte > 1 && ancho(&resto.chars().take(corte).collect::<String>(), fuente, tam) > maximo {
                corte -= 1;
            }
            lineas.push(resto.chars().take(corte).collect());
            resto = resto.chars().skip(corte).collect();
        }
        linea = resto;
    }
    if !linea.is_empty() || lineas.is_empty() {
        lineas.push(linea);
    }
    lineas
}

/// Recorta un texto a `maximo` puntos con «...» al final.
pub fn recortar(texto: &str, fuente: Fuente, tam: f32, maximo: f32) -> String {
    if ancho(texto, fuente, tam) <= maximo {
        return texto.to_owned();
    }
    let mut s: String = texto.to_owned();
    while !s.is_empty() && ancho(&format!("{s}..."), fuente, tam) > maximo {
        s.pop();
    }
    format!("{}...", s.trim_end())
}

// -----------------------------------------------------------------------------
// Fechas, como las escribe la app: Ciudad de México y reloj de 24 horas
// -----------------------------------------------------------------------------

const MESES_CORTOS: [&str; 12] = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

/// La Ciudad de México (UTC−6, sin horario de verano).
fn en_cdmx(t: DateTime<Utc>) -> NaiveDateTime {
    (t - Duration::hours(6)).naive_utc()
}

/// "30 dic 2026".
pub fn dia_corto(d: NaiveDate) -> String {
    format!("{:02} {} {}", d.day(), MESES_CORTOS[d.month0() as usize], d.year())
}

/// El día de un instante: "30 dic 2026".
pub fn fecha_cdmx(t: DateTime<Utc>) -> String {
    dia_corto(en_cdmx(t).date())
}

/// "30 dic 2026 19:22", para una columna que ya dice de quién es la hora.
pub fn minuto_cdmx(t: DateTime<Utc>) -> String {
    let local = en_cdmx(t);
    format!("{} {}", dia_corto(local.date()), local.format("%H:%M"))
}

/// "30 dic 2026, 19:22:47 CDMX".
pub fn fecha_hora_cdmx(t: DateTime<Utc>) -> String {
    let local = en_cdmx(t);
    format!("{}, {} CDMX", dia_corto(local.date()), local.format("%H:%M:%S"))
}

// -----------------------------------------------------------------------------
// Tablas
// -----------------------------------------------------------------------------

/// Cómo se alinea una columna.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Alineacion {
    Izquierda,
    Derecha,
    /// Cifras: a la derecha y con el punto decimal alineado (en Courier).
    Decimal,
}

#[derive(Debug, Clone, Copy)]
pub struct Columna<'a> {
    pub titulo: &'a str,
    /// Fracción del ancho útil.
    pub ancho: f32,
    pub alineacion: Alineacion,
    pub mono: bool,
}

impl<'a> Columna<'a> {
    pub const fn texto(titulo: &'a str, ancho: f32) -> Self {
        Self { titulo, ancho, alineacion: Alineacion::Izquierda, mono: false }
    }

    pub const fn mono(titulo: &'a str, ancho: f32) -> Self {
        Self { titulo, ancho, alineacion: Alineacion::Izquierda, mono: true }
    }

    pub const fn cifra(titulo: &'a str, ancho: f32) -> Self {
        Self { titulo, ancho, alineacion: Alineacion::Decimal, mono: true }
    }
}

/// Alinea el punto decimal de una columna de cifras con espacios a la derecha.
fn alinear_decimales(celdas: &mut [String]) {
    let decimales = |c: &str| c.split_once('.').map_or(0, |(_, f)| f.trim_end().chars().count());
    let maximo = celdas.iter().map(|c| decimales(c)).max().unwrap_or(0);
    for c in celdas.iter_mut() {
        let d = decimales(c);
        let faltan = if c.contains('.') {
            maximo - d
        } else if maximo > 0 {
            maximo + 1
        } else {
            0
        };
        c.push_str(&" ".repeat(faltan));
    }
}

// -----------------------------------------------------------------------------
// El documento
// -----------------------------------------------------------------------------

/// Un PDF en construcción, de arriba hacia abajo, con saltos de página.
/// El ritmo vertical de un documento, en puntos.
struct Ritmo {
    /// Antes y después del título, entre subtítulos y tras ellos.
    titulo: [f32; 4],
    /// Antes y después del encabezado de una sección.
    seccion: [f32; 2],
    /// Una fila etiqueta: valor y el aire que la sigue.
    campo: [f32; 2],
    /// Alto fijo de un recuadro y el de cada una de sus líneas.
    recuadro: [f32; 2],
    tras_tabla: f32,
    tras_parrafo: f32,
}

/// El de siempre. Lo usan los contratos firmados, cuyo archivo no cambia.
const NORMAL: Ritmo = Ritmo {
    titulo: [18.0, 6.0, 12.0, 8.0],
    seccion: [16.0, 8.0],
    campo: [12.0, 2.0],
    recuadro: [22.0, 11.0],
    tras_tabla: 8.0,
    tras_parrafo: 3.0,
};

/// El del estado de cuenta: un mes corto cabe en una hoja.
const DENSO: Ritmo = Ritmo {
    titulo: [15.0, 4.0, 11.0, 2.0],
    seccion: [13.0, 5.0],
    campo: [11.0, 1.0],
    recuadro: [20.0, 10.0],
    tras_tabla: 5.0,
    tras_parrafo: 1.0,
};

pub struct Documento {
    titulo: String,
    /// El encabezado de cada página, a la derecha (el documento y su folio).
    encabezado: String,
    /// La primera línea del pie de cada página (el resumen del documento).
    pie: String,
    nota_pie: String,
    paginas: Vec<Content>,
    actual: Content,
    y: f32,
    ritmo: &'static Ritmo,
}

impl Documento {
    pub fn nuevo(titulo: &str, encabezado: &str, pie: &str, nota_pie: &str) -> Self {
        let mut d = Self {
            titulo: titulo.to_owned(),
            encabezado: encabezado.to_owned(),
            pie: pie.to_owned(),
            nota_pie: nota_pie.to_owned(),
            paginas: Vec::new(),
            actual: Content::new(),
            y: CUERPO_ARRIBA,
            ritmo: &NORMAL,
        };
        d.encabezado_de_pagina();
        d
    }

    /// El mismo documento con menos aire entre renglones.
    pub fn denso(mut self) -> Self {
        self.ritmo = &DENSO;
        self
    }

    fn texto(&mut self, x: f32, y: f32, fuente: Fuente, tam: f32, texto: &str) {
        let bytes = codificar(texto);
        self.actual.begin_text();
        self.actual.set_font(fuente.recurso(), tam);
        self.actual.next_line(x, y);
        self.actual.show(Str(&bytes));
        self.actual.end_text();
    }

    fn texto_derecha(&mut self, x_derecha: f32, y: f32, fuente: Fuente, tam: f32, texto: &str) {
        let x = x_derecha - ancho(texto, fuente, tam);
        self.texto(x, y, fuente, tam, texto);
    }

    fn linea(&mut self, x1: f32, x2: f32, y: f32, grosor: f32) {
        self.actual.set_line_width(grosor);
        self.actual.move_to(x1, y);
        self.actual.line_to(x2, y);
        self.actual.stroke();
    }

    fn encabezado_de_pagina(&mut self) {
        self.actual.set_fill_gray(0.0);
        self.actual.set_stroke_gray(0.0);
        let y = ALTO - 40.0;
        self.marca(MARGEN, y - 1.0);
        let nombre = MARGEN + 16.0;
        self.texto(nombre, y, Fuente::Negrita, 9.0, MARCA);
        // Lo que es (LIC art. 105: ni "banco" ni "banca"), junto a la marca.
        let x = nombre + ancho(MARCA, Fuente::Negrita, 9.0) + 8.0;
        self.texto(x, y, Fuente::Normal, 6.5, DESCRIPTOR);
        let libre = DERECHA - x - ancho(DESCRIPTOR, Fuente::Normal, 6.5) - 16.0;
        let encabezado = recortar(&self.encabezado, Fuente::Normal, 8.0, libre);
        self.texto_derecha(DERECHA, y, Fuente::Normal, 8.0, &encabezado);
        self.linea(MARGEN, DERECHA, y - 7.0, 1.0);
    }

    /// La marca: dos lingotes de 10 × 4 separados por 2, el de arriba hueco y
    /// el de abajo macizo, con su esquina inferior izquierda en (`x`, `y`).
    fn marca(&mut self, x: f32, y: f32) {
        const U: f32 = 1.0;
        self.actual.set_line_width(U);
        self.actual.rect(x + U / 2.0, y + 6.0 * U + U / 2.0, 10.0 * U - U, 4.0 * U - U);
        self.actual.stroke();
        self.actual.rect(x, y, 10.0 * U, 4.0 * U);
        self.actual.fill_nonzero();
    }

    fn nueva_pagina(&mut self) {
        let anterior = std::mem::replace(&mut self.actual, Content::new());
        self.paginas.push(anterior);
        self.y = CUERPO_ARRIBA;
        self.encabezado_de_pagina();
    }

    /// Asegura `alto` puntos en la página; si no caben, salta a la siguiente.
    /// Devuelve si saltó.
    pub fn reservar(&mut self, alto: f32) -> bool {
        if self.y - alto < CUERPO_ABAJO {
            self.nueva_pagina();
            return true;
        }
        false
    }

    pub fn espacio(&mut self, alto: f32) {
        self.y -= alto;
    }

    /// El título del documento y sus subtítulos.
    pub fn titulo(&mut self, titulo: &str, subtitulos: &[&str]) {
        let [antes, tras_titulo, renglon, despues] = self.ritmo.titulo;
        self.reservar(24.0 + renglon * subtitulos.len() as f32);
        self.y -= antes;
        let y = self.y;
        self.texto(MARGEN, y, Fuente::Negrita, 17.0, titulo);
        self.y -= tras_titulo;
        for s in subtitulos {
            self.y -= renglon;
            let y = self.y;
            self.texto(MARGEN, y, Fuente::Normal, 9.0, s);
        }
        self.y -= despues;
    }

    /// El título de una sección, con una línea debajo.
    pub fn seccion(&mut self, titulo: &str) {
        let [antes, despues] = self.ritmo.seccion;
        self.reservar(antes + 28.0);
        self.y -= antes;
        let y = self.y;
        self.texto(MARGEN, y, Fuente::Negrita, 9.5, &titulo.to_uppercase());
        self.linea(MARGEN, DERECHA, y - 4.0, 0.6);
        self.y -= despues;
    }

    /// Una fila etiqueta: valor (el valor a la derecha; partido en varias
    /// líneas si no cabe).
    pub fn campo(&mut self, etiqueta: &str, valor: &str, fuente: Fuente) {
        self.campo_con(etiqueta, valor, fuente, Fuente::Normal);
    }

    /// Como [`Documento::campo`], con la etiqueta en negritas (los totales).
    pub fn campo_total(&mut self, etiqueta: &str, valor: &str) {
        self.reservar(16.0);
        self.linea(DERECHA - 180.0, DERECHA, self.y - 1.0, 0.6);
        self.campo_con(etiqueta, valor, Fuente::MonoNegrita, Fuente::Negrita);
        // La doble raya de un total contable.
        self.linea(DERECHA - 180.0, DERECHA, self.y - 2.0, 0.6);
        self.linea(DERECHA - 180.0, DERECHA, self.y - 4.0, 0.6);
        self.y -= 5.0;
    }

    fn campo_con(&mut self, etiqueta: &str, valor: &str, fuente: Fuente, fuente_etiqueta: Fuente) {
        let tam = 8.5;
        let ancho_etiqueta = ancho(etiqueta, fuente_etiqueta, tam).min(230.0);
        let disponible = DERECHA - MARGEN - ancho_etiqueta - 14.0;
        let lineas = partir(valor, fuente, tam, disponible);
        let etiquetas = partir(etiqueta, fuente_etiqueta, tam, 230.0);
        let [renglon, tras] = self.ritmo.campo;
        if lineas.len() > 1 && ancho(valor, fuente, tam) <= DERECHA - MARGEN {
            // Un valor que no cabe junto a la etiqueta (un hash) va entero en
            // el renglón siguiente: nunca partido.
            self.reservar(renglon * (etiquetas.len() + 1) as f32 + tras);
            for e in &etiquetas {
                self.y -= renglon;
                let y = self.y;
                self.texto(MARGEN, y, fuente_etiqueta, tam, e);
            }
            self.y -= renglon;
            let y = self.y;
            self.texto_derecha(DERECHA, y, fuente, tam, valor);
            self.y -= tras;
            return;
        }
        let n = lineas.len().max(etiquetas.len());
        self.reservar(renglon * n as f32 + tras);
        for i in 0..n {
            self.y -= renglon;
            let y = self.y;
            if let Some(e) = etiquetas.get(i) {
                self.texto(MARGEN, y, fuente_etiqueta, tam, e);
            }
            if let Some(v) = lineas.get(i) {
                self.texto_derecha(DERECHA, y, fuente, tam, v);
            }
        }
        self.y -= tras;
    }

    /// Un párrafo partido a lo ancho de la página.
    pub fn parrafo(&mut self, texto: &str, tam: f32) {
        let interlinea = tam * 1.35;
        for linea in partir(texto, Fuente::Normal, tam, DERECHA - MARGEN) {
            self.reservar(interlinea);
            self.y -= interlinea;
            let y = self.y;
            self.texto(MARGEN, y, Fuente::Normal, tam, &linea);
        }
        self.y -= self.ritmo.tras_parrafo;
    }

    /// Una tabla con su encabezado (repetido en cada página). `filas` en texto.
    pub fn tabla(&mut self, columnas: &[Columna<'_>], filas: &[Vec<String>]) {
        let tam = 7.5;
        let util = DERECHA - MARGEN;
        let anchos: Vec<f32> = columnas.iter().map(|c| c.ancho * util).collect();
        let mut celdas: Vec<Vec<String>> = filas.to_vec();
        for (i, c) in columnas.iter().enumerate() {
            if c.alineacion == Alineacion::Decimal {
                let mut col: Vec<String> = celdas.iter().map(|f| f.get(i).cloned().unwrap_or_default()).collect();
                alinear_decimales(&mut col);
                for (f, v) in celdas.iter_mut().zip(col) {
                    if let Some(celda) = f.get_mut(i) {
                        *celda = v;
                    }
                }
            }
        }
        // Una cifra nunca se recorta: si la más ancha de su columna no cabe,
        // toda la columna baja de tamaño (y sigue alineada).
        let tamanos: Vec<f32> = columnas
            .iter()
            .enumerate()
            .map(|(i, c)| {
                if c.alineacion == Alineacion::Izquierda {
                    return tam;
                }
                let fuente = if c.mono { Fuente::Mono } else { Fuente::Normal };
                let mayor = celdas
                    .iter()
                    .map(|f| ancho(f.get(i).map(String::as_str).unwrap_or(""), fuente, tam))
                    .fold(0.0_f32, f32::max);
                let cabe = anchos[i] - 2.0 * RELLENO;
                if mayor > cabe {
                    (tam * cabe / mayor).max(4.0)
                } else {
                    tam
                }
            })
            .collect();
        self.encabezado_de_tabla(columnas, &anchos, tam);
        if celdas.is_empty() {
            self.reservar(12.0);
            self.y -= 11.0;
            let y = self.y;
            self.texto(MARGEN + 2.0, y, Fuente::Normal, tam, t::NINGUNO);
        }
        for fila in &celdas {
            if self.reservar(12.0) {
                self.encabezado_de_tabla(columnas, &anchos, tam);
            }
            self.y -= 11.0;
            let y = self.y;
            let mut x = MARGEN;
            for (i, c) in columnas.iter().enumerate() {
                let fuente = if c.mono { Fuente::Mono } else { Fuente::Normal };
                let tam = tamanos[i];
                let valor =
                    recortar(fila.get(i).map(String::as_str).unwrap_or(""), fuente, tam, anchos[i] - 2.0 * RELLENO);
                match c.alineacion {
                    Alineacion::Izquierda => self.texto(x + RELLENO, y, fuente, tam, &valor),
                    Alineacion::Derecha | Alineacion::Decimal => {
                        self.texto_derecha(x + anchos[i] - RELLENO, y, fuente, tam, &valor)
                    }
                }
                x += anchos[i];
            }
        }
        self.linea(MARGEN, DERECHA, self.y - 4.0, 0.6);
        self.y -= self.ritmo.tras_tabla;
    }

    fn encabezado_de_tabla(&mut self, columnas: &[Columna<'_>], anchos: &[f32], tam: f32) {
        self.reservar(30.0);
        self.y -= 13.0;
        let y = self.y;
        let mut x = MARGEN;
        for (i, c) in columnas.iter().enumerate() {
            let titulo = recortar(c.titulo, Fuente::Negrita, tam, anchos[i] - 2.0 * RELLENO);
            match c.alineacion {
                Alineacion::Izquierda => self.texto(x + RELLENO, y, Fuente::Negrita, tam, &titulo),
                Alineacion::Derecha | Alineacion::Decimal => {
                    self.texto_derecha(x + anchos[i] - RELLENO, y, Fuente::Negrita, tam, &titulo)
                }
            }
            x += anchos[i];
        }
        self.linea(MARGEN, DERECHA, y - 4.0, 0.6);
        self.y -= 4.0;
    }

    /// Un recuadro de líneas monoespaciadas (el sello y el resumen).
    pub fn recuadro(&mut self, titulo: &str, lineas: &[(String, String)]) {
        let tam = 7.5;
        let [base, renglon] = self.ritmo.recuadro;
        let alto = base + renglon * lineas.len() as f32;
        self.reservar(alto + 8.0);
        self.y -= 6.0;
        let arriba = self.y;
        self.actual.set_line_width(0.8);
        self.actual.rect(MARGEN, arriba - alto, DERECHA - MARGEN, alto);
        self.actual.stroke();
        self.y -= 13.0;
        let y = self.y;
        self.texto(MARGEN + 8.0, y, Fuente::Negrita, 8.5, titulo);
        self.y -= 3.0;
        for (etiqueta, valor) in lineas {
            self.y -= renglon;
            let y = self.y;
            self.texto(MARGEN + 8.0, y, Fuente::Normal, tam, etiqueta);
            let valor = recortar(valor, Fuente::Mono, tam, DERECHA - MARGEN - 140.0);
            self.texto(MARGEN + 130.0, y, Fuente::Mono, tam, &valor);
        }
        self.y = arriba - alto - 4.0;
    }

    /// Cierra el documento: pie y número de página en cada una, fuentes y la
    /// información del archivo. `id` (16 bytes del resumen) identifica el archivo.
    pub fn terminar(mut self, id: &[u8]) -> Vec<u8> {
        let ultima = std::mem::replace(&mut self.actual, Content::new());
        self.paginas.push(ultima);
        let total = self.paginas.len();

        let mut pdf = Pdf::new();
        let catalogo = Ref::new(1);
        let arbol = Ref::new(2);
        let info = Ref::new(3);
        let fuentes: Vec<Ref> = (0..4).map(|i| Ref::new(4 + i)).collect();
        // Cada fuente: su diccionario, su descriptor y su archivo.
        let primera = 16;
        let paginas: Vec<Ref> = (0..total).map(|i| Ref::new(primera + 2 * i as i32)).collect();

        pdf.catalog(catalogo).pages(arbol);
        pdf.pages(arbol).kids(paginas.iter().copied()).count(total as i32);
        pdf.document_info(info)
            .title(TextStr(&self.titulo))
            .author(TextStr("Synthetic Capital"))
            .creator(TextStr("Synthetic Capital backend"))
            .producer(TextStr("pdf-writer"));
        for (i, (fuente, id)) in Fuente::TODAS.iter().zip(&fuentes).enumerate() {
            incrustar(&mut pdf, fuente.incrustada(), *id, Ref::new(8 + i as i32), Ref::new(12 + i as i32));
        }
        let (pie, nota) = (self.pie.clone(), self.nota_pie.clone());
        for (i, contenido) in std::mem::take(&mut self.paginas).into_iter().enumerate() {
            self.actual = contenido;
            self.linea(MARGEN, DERECHA, 50.0, 0.6);
            let pie = recortar(&pie, Fuente::Mono, 6.5, DERECHA - MARGEN - 70.0);
            self.texto(MARGEN, 40.0, Fuente::Mono, 6.5, &pie);
            self.texto_derecha(DERECHA, 40.0, Fuente::Normal, 7.0, &t::pagina(i + 1, total));
            let nota = recortar(&nota, Fuente::Normal, 6.5, DERECHA - MARGEN);
            self.texto(MARGEN, 30.0, Fuente::Normal, 6.5, &nota);
            let datos = std::mem::replace(&mut self.actual, Content::new()).finish();
            let pagina = paginas[i];
            let flujo = Ref::new(pagina.get() + 1);
            let mut p = pdf.page(pagina);
            p.media_box(Rect::new(0.0, 0.0, ANCHO, ALTO)).parent(arbol).contents(flujo);
            let mut recursos = p.resources();
            let mut dict = recursos.fonts();
            for (fuente, id) in Fuente::TODAS.iter().zip(&fuentes) {
                dict.pair(fuente.recurso(), *id);
            }
            dict.finish();
            recursos.finish();
            p.finish();
            pdf.stream(flujo, &datos);
        }
        pdf.set_file_id((id.to_vec(), id.to_vec()));
        pdf.finish()
    }
}

/// Una fuente TrueType simple con codificación WinAnsi y su archivo dentro.
fn incrustar(pdf: &mut Pdf, f: &Incrustada, id: Ref, descriptor: Ref, archivo: Ref) {
    let nombre = Name(f.nombre.as_bytes());
    let mut fuente = pdf.indirect(id).dict();
    fuente.pair(Name(b"Type"), Name(b"Font")).pair(Name(b"Subtype"), Name(b"TrueType")).pair(Name(b"BaseFont"), nombre);
    fuente.pair(Name(b"FirstChar"), 32).pair(Name(b"LastChar"), 255);
    fuente.insert(Name(b"Widths")).array().items(f.anchos.iter().map(|&w| i32::from(w)));
    fuente.pair(Name(b"FontDescriptor"), descriptor).pair(Name(b"Encoding"), Name(b"WinAnsiEncoding"));
    fuente.finish();
    let [x1, y1, x2, y2] = f.caja;
    let mut banderas = FontFlags::NON_SYMBOLIC;
    if f.mono {
        banderas |= FontFlags::FIXED_PITCH;
    }
    pdf.font_descriptor(descriptor)
        .name(nombre)
        .flags(banderas)
        .bbox(Rect::new(x1, y1, x2, y2))
        .italic_angle(0.0)
        .ascent(f.ascendente)
        .descent(f.descendente)
        .cap_height(f.mayuscula)
        .stem_v(80.0)
        .font_file2(archivo);
    pdf.stream(archivo, f.datos).filter(Filter::FlateDecode).pair(Name(b"Length1"), f.largo);
}

/// Cuántas páginas tiene un PDF de este módulo (el `/Count` de su árbol).
pub fn paginas(pdf: &[u8]) -> usize {
    pdf.windows(7)
        .position(|w| w == b"/Count ")
        .and_then(|i| {
            let digitos: String =
                pdf[i + 7..].iter().take_while(|b| b.is_ascii_digit()).map(|&b| char::from(b)).collect();
            digitos.parse().ok()
        })
        .unwrap_or(0)
}

/// Saca los textos de un PDF de este módulo (los literales `(...)` y los
/// hexadecimales `<...>` de los flujos, en WinAnsi): para las pruebas y para
/// revisar que un documento no diga lo que no debe.
pub fn textos(pdf: &[u8]) -> Vec<String> {
    let mut salida = Vec::new();
    let mut i = 0;
    while i < pdf.len() {
        // El archivo de una fuente es binario comprimido: no lleva texto.
        if pdf[i..].starts_with(b"/Length1") {
            i += pdf[i..].windows(9).position(|w| w == b"endstream").map_or(pdf.len() - i, |p| p + 9);
            continue;
        }
        match pdf[i] {
            b'(' => {
                let mut s = Vec::new();
                let mut profundidad = 1;
                i += 1;
                while i < pdf.len() {
                    match pdf[i] {
                        b'\\' if i + 1 < pdf.len() => {
                            i += 1;
                            match pdf[i] {
                                b'n' => s.push(b'\n'),
                                b'r' => s.push(b'\r'),
                                b't' => s.push(b'\t'),
                                d @ b'0'..=b'7' => {
                                    let mut v = u32::from(d - b'0');
                                    for _ in 0..2 {
                                        if i + 1 < pdf.len() && (b'0'..=b'7').contains(&pdf[i + 1]) {
                                            i += 1;
                                            v = v * 8 + u32::from(pdf[i] - b'0');
                                        }
                                    }
                                    s.push(v as u8);
                                }
                                otro => s.push(otro),
                            }
                        }
                        b'(' => {
                            profundidad += 1;
                            s.push(b'(');
                        }
                        b')' => {
                            profundidad -= 1;
                            if profundidad == 0 {
                                break;
                            }
                            s.push(b')');
                        }
                        b => s.push(b),
                    }
                    i += 1;
                }
                salida.push(s.iter().map(|&b| decodificar(b)).collect());
            }
            b'<' if pdf.get(i + 1) != Some(&b'<') => {
                let fin = pdf[i..].iter().position(|&b| b == b'>').map_or(pdf.len(), |p| i + p);
                let hex: Vec<u8> = pdf[i + 1..fin].iter().copied().filter(u8::is_ascii_hexdigit).collect();
                let bytes: Vec<u8> =
                    hex.chunks(2).filter_map(|p| u8::from_str_radix(std::str::from_utf8(p).ok()?, 16).ok()).collect();
                salida.push(bytes.iter().map(|&b| decodificar(b)).collect());
                i = fin;
            }
            b'<' => i += 1,
            _ => {}
        }
        i += 1;
    }
    salida
}

/// Un byte de WinAnsiEncoding como carácter (Latin-1 y los de 0x80 a 0x9F que se usan).
fn decodificar(b: u8) -> char {
    match b {
        0x80 => '€',
        0x85 => '…',
        0x91 => '‘',
        0x92 => '’',
        0x93 => '“',
        0x94 => '”',
        0x95 => '•',
        0x96 => '–',
        0x97 => '—',
        0x99 => '™',
        b => char::from(b),
    }
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn el_texto_va_en_win_ansi() {
        assert_eq!(codificar("Núñez · 100%"), b"N\xfa\xf1ez \xb7 100%");
        // Una razón social mexicana entera, sin perder una letra.
        assert_eq!(codificar("Güemes & Ñandú, S.A.P.I. de C.V."), b"G\xfcemes & \xd1and\xfa, S.A.P.I. de C.V.");
        assert_eq!(codificar("a—b − c"), b"a\x97b - c");
        assert_eq!(codificar("中"), b"?", "lo que no está en la tabla se ve, no se pierde");
    }

    #[test]
    fn los_anchos_son_los_de_las_metricas() {
        let suma = |t: &str, f: Fuente| t.bytes().map(|b| f32::from(ancho_byte(b, f))).sum::<f32>();
        assert!((ancho("Hola", Fuente::Normal, 10.0) - suma("Hola", Fuente::Normal) / 100.0).abs() < 1e-4);
        assert!((ancho("Hola", Fuente::Mono, 10.0) - 24.0).abs() < 1e-4, "la mono avanza 600");
        // Un acento no cambia el ancho de la letra.
        assert_eq!(ancho("é", Fuente::Normal, 1.0), ancho("e", Fuente::Normal, 1.0));
        // Un byte de control no ocupa: nunca se escribe.
        assert_eq!(ancho_byte(0x1F, Fuente::Normal), 0);
    }

    #[test]
    fn las_fuentes_van_dentro_del_archivo_y_no_ensucian_el_texto() {
        let pdf = Documento::nuevo("Prueba", "Prueba", "pie", "nota").terminar(&[1; 16]);
        for nombre in ["Geist-Regular", "Geist-Bold", "GeistMono-Regular", "GeistMono-Bold"] {
            assert!(pdf.windows(nombre.len()).any(|w| w == nombre.as_bytes()), "{nombre}");
        }
        assert!(!pdf.windows(9).any(|w| w == b"Helvetica"));
        // Cuatro de la información del archivo, seis de la página y los dos de su identificador.
        assert_eq!(textos(&pdf).len(), 12, "{:?}", textos(&pdf));
    }

    #[test]
    fn partir_respeta_el_ancho_y_corta_los_hashes() {
        let lineas = partir("uno dos tres cuatro cinco seis", Fuente::Normal, 10.0, 60.0);
        assert!(lineas.len() > 1);
        assert!(lineas.iter().all(|l| ancho(l, Fuente::Normal, 10.0) <= 60.0), "{lineas:?}");
        assert_eq!(lineas.join(" "), "uno dos tres cuatro cinco seis");
        let hash = "a".repeat(64);
        let lineas = partir(&hash, Fuente::Mono, 8.0, 100.0);
        assert_eq!(lineas.concat(), hash);
        assert!(lineas.iter().all(|l| ancho(l, Fuente::Mono, 8.0) <= 100.0));
        assert_eq!(recortar("abcdefghij", Fuente::Mono, 10.0, 42.0), "abcd...");
    }

    #[test]
    fn el_punto_decimal_se_alinea() {
        let mut c = vec!["1,000.00".to_owned(), "69.04109589".to_owned(), "-".to_owned()];
        alinear_decimales(&mut c);
        assert_eq!(c, ["1,000.00      ", "69.04109589", "-         "]);
    }

    #[test]
    fn el_mismo_documento_da_los_mismos_bytes_y_se_puede_leer() {
        let hacer = || {
            let mut d = Documento::nuevo("Prueba", "Prueba · F-1", "Digest: abc123", "Nota al pie");
            d.titulo("Account statement", &["November 2026"]);
            d.seccion("Summary");
            d.campo("Opening balance", "1,000.00", Fuente::Mono);
            d.campo_total("Closing balance", "1,069.04109589");
            let filas: Vec<Vec<String>> = (0..120)
                .map(|i| vec![format!("2026-11-{:02}", i % 28 + 1), "Depósito".into(), format!("{i}.50")])
                .collect();
            d.tabla(&[Columna::mono("Date", 0.3), Columna::texto("Kind", 0.4), Columna::cifra("Amount", 0.3)], &filas);
            d.recuadro("Seal", &[("Merkle root".into(), "f".repeat(64))]);
            d.terminar(&[7; 16])
        };
        let (a, b) = (hacer(), hacer());
        assert_eq!(a, b, "determinista");
        assert!(a.starts_with(b"%PDF-1.7"));
        assert!(!a.windows(12).any(|w| w == b"CreationDate"));
        let textos = textos(&a);
        assert!(textos.iter().any(|t| t == "1,069.04109589"), "{textos:?}");
        assert!(textos.iter().any(|t| t == &"f".repeat(64)));
        assert!(textos.iter().any(|t| t == "Depósito"), "el texto no ASCII se lee de vuelta");
        assert!(textos.iter().any(|t| t == "Página 1 de 3"), "120 filas no caben en una página: {textos:?}");
        assert_eq!(paginas(&a), 3);
        assert!(textos.iter().any(|t| t == "Página 3 de 3"));
        assert_eq!(textos.iter().filter(|t| *t == "SYNTHETIC CAPITAL").count(), 3, "encabezado en cada página");
        assert_eq!(textos.iter().filter(|t| *t == DESCRIPTOR).count(), 3, "con lo que es, en cada página");
        assert!(!textos.iter().any(|t| t.to_lowercase().contains("bank")), "{textos:?}");
    }
}
