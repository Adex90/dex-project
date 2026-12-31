//! Lo que lee el cliente en los correos y los PDF que genera el servidor, en es-MX.
//!
//! Las constantes marcadas [LEGAL_REVIEW] llevan redacción regulada y siguen en inglés
//! hasta que legal apruebe su español (art. 105 LIC, riesgo 70). Los códigos de contrato y
//! las entradas de los hashes (SC-POR, SC-EDC, SC-FISCAL) no pasan por aquí.

pub mod pdf {
    pub const ESTADO: &str = "Estatus";
    pub const SELLADO: &str = "Sellado: un corte de reserva publicado cubre este documento";
    pub const SELLO_PENDIENTE: &str = "Pendiente: el próximo corte de reserva publicado cubrirá este documento";
    pub const RAIZ_MERKLE: &str = "Raíz de Merkle";
    pub const CORTE: &str = "Corte de reserva";
    pub const PUBLICADO: &str = "Publicado";
    pub const RESERVA_PASIVOS: &str = "Reserva / pasivos";
    pub const ANCLAS: &str = "Anclas del corte";
    pub const CUBRE_HASTA: &str = "Cubre hasta";
    pub const SELLO_RESERVA: &str = "SELLO DE PRUEBA DE RESERVA";
    pub const HUELLA_DOCUMENTO: &str = "HUELLA DEL DOCUMENTO";
    pub const DEL_JSON: &str = "Del documento JSON";
    pub const VENTA: &str = "Venta";
    pub const COMPRA: &str = "Compra";
    pub const CONFIRMACION: &str = "Confirmación de operación";
    pub const TITULAR: &str = "Titular de la cuenta";
    pub const NOMBRE: &str = "Nombre";
    pub const CUENTA_CLABE: &str = "Cuenta (CLABE)";
    pub const ORDEN: &str = "Orden";
    pub const SENTIDO: &str = "Sentido";
    pub const ACTIVO: &str = "Activo";
    pub const A_MERCADO: &str = "A mercado";
    pub const TIPO_ORDEN: &str = "Tipo de orden";
    pub const MONTO_SOLICITADO: &str = "Monto solicitado (MXN)";
    pub const CANTIDAD: &str = "Cantidad";
    pub const PRECIO: &str = "Precio (MXN)";
    pub const IMPORTE_BRUTO: &str = "Importe bruto (MXN)";
    pub const COMISION: &str = "Comisión (MXN)";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const NETO_ABONADO: &str = "Neto abonado a tu bóveda (MXN)";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const NETO_CARGADO: &str = "Neto cargado a tu bóveda (MXN)";
    pub const COSTO_PROMEDIO: &str = "Costo promedio de los títulos vendidos (MXN)";
    pub const RESULTADO_REALIZADO: &str = "Resultado realizado (MXN)";
    pub const FUENTE_PRECIO: &str = "Fuente del precio";
    pub const ORACULO: &str = "Oráculo de mercado";
    pub const SIMULADO: &str = "Simulado (demostración)";
    pub const EVIDENCIA: &str = "Evidencia del libro";
    pub const SECUENCIA_MERCADO: &str = "Secuencia del libro de mercado";
    pub const HASH_ORDEN: &str = "Hash de la orden";
    pub const HASH_ANTERIOR: &str = "Hash anterior";
    pub const LIQUIDACION: &str = "Liquidación (libro de efectivo)";
    pub const HASH_LIQUIDACION: &str = "Hash de la liquidación";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const DEPOSITO_SPEI: &str = "Depósito (SPEI)";
    pub const RETIRO_SPEI: &str = "Retiro (SPEI)";
    pub const TRANSFERENCIA_RECIBIDA: &str = "Transferencia recibida";
    pub const TRANSFERENCIA_ENVIADA: &str = "Transferencia enviada";
    pub const A_PLAZO: &str = "A plazo fijo";
    pub const DE_PLAZO: &str = "De plazo fijo (neto)";
    pub const PESOS_A_DOLARES: &str = "Pesos a dólares";
    pub const DOLARES_A_PESOS: &str = "Dólares a pesos";
    pub const PESOS_A_ORO: &str = "Pesos a oro asignado";
    pub const ORO_A_PESOS: &str = "Oro asignado a pesos";
    pub const PROVISIONAL: &str = "Provisional: el mes está en curso; las cifras cambian hasta que cierre.";
    pub const ESTADO_CUENTA: &str = "Estado de cuenta";
    pub const RESUMEN: &str = "Resumen (MXN)";
    pub const SALDO_INICIAL: &str = "Saldo inicial";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const ABONOS: &str = "Abonos";
    pub const CARGOS: &str = "Cargos";
    pub const SALDO_FINAL: &str = "Saldo final";
    pub const DISPONIBLE: &str = "Disponible";
    pub const EN_ESPERA: &str = "Fondos en espera (siguen totalmente respaldados)";
    pub const PARA_ORDENES: &str = "Apartado para órdenes abiertas";
    pub const MOVIMIENTOS: &str = "Movimientos";
    pub const FECHA_CDMX: &str = "Fecha (CDMX)";
    pub const DESCRIPCION: &str = "Descripción";
    pub const RASTREO_HASH: &str = "Clave de rastreo / hash";
    pub const LIBRO: &str = "Libro";
    pub const MONTO: &str = "Monto";
    pub const SALDO: &str = "Saldo";
    pub const ORDENES_DE_VALORES: &str = "Órdenes de valores";
    pub const COMPRAS_Y_VENTAS_DE_ORO: &str = "Compras y ventas de oro";
    pub const COMISIONES: &str = "Comisiones";
    pub const POSICIONES: &str = "Posiciones al cierre del periodo";
    pub const CLAVE: &str = "Clave";
    pub const ORO: &str = "ORO";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const ORO_ASIGNADO_EN_GRAMOS: &str = "Oro asignado en custodia (gramos)";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const NOTA_PIE: &str = "Synthetic Capital, Bóveda de Custodia Patrimonial y Tesorería. Libros encadenados \
         por hash; efectivo 1:1 en reserva (prueba de reserva).";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const COMO_VERIFICAR_DOCUMENTO: &str =
        "Para verificar: pide el documento JSON indicado arriba, calcula el SHA-256 \
         de sus bytes y compáralo con esta huella; después comprueba la raíz de Merkle contra el corte de reserva \
         publicado, donde puedes probar tu propia hoja con GET /api/v1/reserva/prueba. La huella cubre el documento \
         tal como se servía al generar este PDF: un periodo en curso, o un sello pendiente cuando ya se publicó un \
         corte, cambian el JSON y su huella.";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const NOTA_ORO_FISCAL: &str = "Cifras nominales de los lotes fiscales de oro: el costo no se actualiza por \
         inflación (INPC). Una transferencia enviada y la comisión de custodia pagada en oro se valúan al precio \
         de referencia (medio).";
    pub const REFERENCIA_LIBRO: &str = "Referencia del libro";
    pub const REFERENCIA_EDC: &str = "Referencia del estado de cuenta (SHA-256, SC-EDC-v1)";
    pub const ANIO_EN_CURSO: &str = "Año en curso: las cifras cambian hasta que cierre";
    pub const ANIO_CERRADO: &str = "Año cerrado";
    pub const CONSTANCIA: &str = "Constancia de Retenciones";
    pub const RETENEDOR: &str = "Retenedor";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const RETENEDOR_NOMBRE: &str = "Synthetic Capital (SOFOM)";
    pub const CARACTER: &str = "Carácter";
    pub const INTEGRANTE: &str = "Integrante del sistema financiero que paga los intereses";
    pub const FUNDAMENTO: &str = "Fundamento";
    pub const LISR_54: &str = "LISR art. 54: retención sobre el capital que genera los intereses";
    pub const RECEPTOR: &str = "Receptor";
    pub const NACIONALIDAD: &str = "Nacionalidad";
    pub const RESIDENCIA_FISCAL: &str = "Residencia fiscal";
    pub const INTERESES: &str = "Complemento de intereses (MXN)";
    pub const INTERES_NOMINAL: &str = "Interés nominal pagado";
    pub const INTERES_REAL: &str = "Interés real";
    pub const INTERES_REAL_INPC: &str = "Se determina con el INPC al emitirse el CFDI";
    pub const ISR_RETENIDO: &str = "ISR retenido";
    pub const INTERES_NETO: &str = "Interés neto recibido";
    pub const NO_RETENIDO: &str = "no retenido";
    pub const FOLIO: &str = "Folio";
    pub const CAPITAL: &str = "Capital";
    pub const INICIO: &str = "Inicio";
    pub const DIAS: &str = "Días";
    pub const PAGADO: &str = "Pagado";
    pub const INTERES: &str = "Interés";
    pub const NETO: &str = "Neto";
    pub const RETENCION_POR_ANIO: &str =
        "Retención por ejercicio: la tasa anual de la LIF de cada año sobre el capital, por días transcurridos (365).";
    pub const EJERCICIO: &str = "Ejercicio";
    pub const TASA_ANUAL: &str = "Tasa anual sobre el capital";
    pub const ENAJENACION_ACCIONES: &str = "Complemento de enajenación de acciones (MXN)";
    pub const GANANCIA: &str = "Ganancia";
    pub const PERDIDA: &str = "Pérdida";
    pub const OTROS_RESULTADOS: &str = "Otros resultados para la declaración anual (MXN)";
    pub const MATERIAS_Y_DEUDA: &str = "Materias primas y deuda (neto)";
    pub const ISR_ESTIMADO: &str = "ISR estimado · no retenido (MXN)";
    pub const TOTAL_ESTIMADO: &str = "Total estimado";
    pub const REFERENCIAS: &str = "Referencias";
    pub const REFERENCIA_FISCAL: &str = "Referencia del resumen fiscal (SHA-256, SC-FISCAL-v3)";
    pub const ENAJENACION_VENTA: &str = "Venta";
    pub const ENAJENACION_SPEI: &str = "Pago SPEI";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const ENAJENACION_CUOTA: &str = "Comisión de custodia en especie";
    pub const OTRO: &str = "Otro";
    pub const ORO_ENAJENACION: &str = "Oro asignado · enajenación de oro (MXN)";
    pub const FECHA: &str = "Fecha";
    pub const DISPOSICION: &str = "Disposición";
    pub const ORO_MG: &str = "Oro (mg)";
    pub const PRECIO_G: &str = "Precio / g";
    pub const INGRESOS: &str = "Ingresos";
    pub const COSTO: &str = "Costo";
    pub const RESULTADO: &str = "Resultado";
    pub const COSTO_PROMEDIO_PONDERADO: &str = "Costo dado de baja (promedio ponderado)";
    pub const GANANCIAS: &str = "Ganancias";
    pub const PERDIDAS: &str = "Pérdidas";
    pub const RESULTADO_NETO: &str = "Resultado neto (nominal)";
    pub const ORO_AL_CIERRE: &str = "Oro al cierre del periodo";
    pub const PAIS_MX: &str = "México (MX)";
    pub const PAIS_US: &str = "Estados Unidos (US)";
    pub const NINGUNO: &str = "Ninguno en este periodo.";
    pub const DEMOSTRACION: &str = "TEXTO DE DEMOSTRACIÓN";
    pub const AVISO: &str = "Aviso";
    pub const DEMOSTRACION_AVISO: &str =
        "No es un contrato vinculante: texto de demostración publicado solo en modo demo.";
    pub const PARTES: &str = "Partes y aceptación";
    pub const CLIENTE: &str = "Cliente";
    pub const ACEPTADO_EN: &str = "Aceptado el";
    pub const EL_CLIENTE: &str = "El cliente, desde su propia sesión";
    pub const ACEPTADO_POR: &str = "Aceptado por";
    pub const SESION_REFORZADA: &str = "Sesión de verificación reforzada";
    pub const DIRECCION_IP: &str = "Dirección IP";
    pub const NAVEGADOR: &str = "Navegador";
    pub const HUELLA_TEXTO: &str = "HUELLA DEL TEXTO DEL CONTRATO";
    pub const SHA_TEXTO: &str = "SHA-256 del texto";
    pub const BYTES_TEXTO: &str = "Bytes del texto";
    pub const TEXTO_COMPLETO: &str = "Texto completo";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const ACUSE_PIE: &str =
        "Synthetic Capital, Bóveda de Custodia Patrimonial y Tesorería - signed agreement receipt.";
    pub const ENERO: &str = "enero";
    pub const FEBRERO: &str = "febrero";
    pub const MARZO: &str = "marzo";
    pub const ABRIL: &str = "abril";
    pub const MAYO: &str = "mayo";
    pub const JUNIO: &str = "junio";
    pub const JULIO: &str = "julio";
    pub const AGOSTO: &str = "agosto";
    pub const SEPTIEMBRE: &str = "septiembre";
    pub const OCTUBRE: &str = "octubre";
    pub const NOVIEMBRE: &str = "noviembre";
    pub const DICIEMBRE: &str = "diciembre";
    pub const NO_ES_CFDI: &str = "Este documento no es un CFDI: la constancia con el sello fiscal digital del SAT se emite al cierre del año e informa el interés real calculado con el INPC. La estimación es un adelanto, no la determinación del impuesto.";
    pub const COMO_VERIFICAR: &str = "Para verificar: solicita el documento JSON anterior y calcula el SHA-256 de sus bytes; compáralo con esta huella. El SHA-256 del texto del contrato es el de la versión publicada por la institución.";

    pub fn confirmacion_folio(folio: &str) -> String {
        format!("Confirmación de operación {folio}")
    }
    pub fn confirmacion_cabecera(folio: &str) -> String {
        format!("Confirmación de operación · {folio}")
    }
    pub fn ejecutada(cuando: &str) -> String {
        format!("Ejecutada el {cuando}")
    }
    pub fn terminacion(ultimos4: &str) -> String {
        format!("terminación {ultimos4}")
    }
    pub fn limite(precio: &str) -> String {
        format!("Límite a {precio} MXN")
    }
    pub fn stop(precio: &str) -> String {
        format!("Stop a {precio} MXN")
    }
    /// El título de un comprobante en la bandeja de documentos: "Venta 0.5 STSLA".
    pub fn titulo_orden(compra: bool, cantidad: impl std::fmt::Display, ticker: &str) -> String {
        let lado = if compra { "Compra" } else { "Venta" };
        format!("{lado} {cantidad} {ticker}")
    }
    /// El título de un estado de cuenta en la bandeja: "Estado de cuenta · noviembre 2026".
    pub fn titulo_estado(periodo: &str) -> String {
        format!("Estado de cuenta · {periodo}")
    }
    pub fn compra_de(ticker: &str) -> String {
        format!("Compra {ticker}")
    }
    pub fn venta_de(ticker: &str) -> String {
        format!("Venta {ticker}")
    }
    pub fn estado_folio(folio: &str) -> String {
        format!("Estado de cuenta {folio}")
    }
    pub fn estado_cabecera(folio: &str) -> String {
        format!("Estado de cuenta · {folio}")
    }
    pub fn del_al(desde: &str, hasta: &str) -> String {
        format!("Del {desde} al {hasta}")
    }
    pub fn compras(n: impl std::fmt::Display) -> String {
        format!("Compras ({n})")
    }
    pub fn ventas(n: impl std::fmt::Display) -> String {
        format!("Ventas ({n})")
    }
    pub fn compras_de_oro(n: impl std::fmt::Display) -> String {
        format!("Compras de oro ({n})")
    }
    pub fn ventas_de_oro(n: impl std::fmt::Display) -> String {
        format!("Ventas de oro ({n})")
    }
    pub fn constancia_folio(anio: impl std::fmt::Display, folio: &str) -> String {
        format!("Constancia de Retenciones {anio} {folio}")
    }
    pub fn constancia_cabecera(anio: impl std::fmt::Display, folio: &str) -> String {
        format!("Constancia de Retenciones · {anio} · {folio}")
    }
    pub fn certificado_anual(anio: impl std::fmt::Display, folio: &str) -> String {
        format!("Constancia anual de retenciones · Ejercicio {anio} · Folio {folio}")
    }
    pub fn periodo_y_estado(desde: &str, hasta: &str, estado: &str) -> String {
        format!("Del {desde} al {hasta} · {estado}")
    }
    pub fn contratos_a_plazo(anio: impl std::fmt::Display) -> String {
        format!("Contratos a plazo fijo pagados en {anio}")
    }
    pub fn interes_sin_retener(tasa: &str) -> String {
        format!("Intereses a plazo fijo sin retención ({tasa} anual)")
    }
    pub fn acciones_listadas(tasa: &str) -> String {
        format!("Acciones listadas ({tasa} de la ganancia neta)")
    }
    pub fn sin_tasas(anio: impl std::fmt::Display) -> String {
        format!("Todavía no hay tasas publicadas para {anio}, así que no hay estimación.")
    }
    pub fn sin_enajenacion_de_oro(anio: impl std::fmt::Display) -> String {
        format!("No se enajenó oro asignado en {anio}.")
    }
    pub fn oro_y_costo(mg: &str, costo: &str) -> String {
        format!("{mg} mg · costo {costo}")
    }
    pub fn anclas(efectivo: impl std::fmt::Display, mercado: &str) -> String {
        format!("libro de efectivo #{efectivo}, libro de mercado {mercado}")
    }
    pub fn cubre(efectivo: impl std::fmt::Display, mercado: impl std::fmt::Display) -> String {
        format!("libro de efectivo #{efectivo}, libro de mercado #{mercado}")
    }
    pub fn contrato_firmado(referencia: &str) -> String {
        format!("Contrato firmado {referencia}")
    }
    pub fn version_vigente(version: &str, desde: &str) -> String {
        format!("Versión {version} - vigente desde {desde}")
    }
    pub fn por_administrador(correo: &str) -> String {
        format!("Administrador de tesorería {correo}, desde su propia sesión")
    }
    pub fn pagina(n: usize, total: usize) -> String {
        format!("Página {n} de {total}")
    }
}

/// Los correos. La firma lleva la descripción de la marca, que no cambia.
pub mod correo {
    pub const IDIOMA: &str = "es-MX";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const FIRMA_DESCRIPTOR: &str = "Custody Vault & Treasury (Bóveda de Custodia Patrimonial y Tesorería)";
    // [LEGAL_REVIEW] art. 105 LIC (Risk 70)
    pub const FIRMA_DESCRIPTOR_HTML: &str = "Custody Vault &amp; Treasury (Bóveda de Custodia Patrimonial y Tesorería)";
    pub const SALUDO: &str = "Hola,";

    pub const RESTABLECER_ASUNTO: &str = "Restablece tu contraseña de Synthetic Capital";
    pub const RESTABLECER_RECIBIMOS: &str =
        "Recibimos una solicitud para restablecer la contraseña de tu cuenta de Synthetic Capital.";
    pub const RESTABLECER_ELIGE_CON_ENLACE: &str = "Elige una contraseña nueva con este enlace:";
    pub const RESTABLECER_BOTON: &str = "Elegir una contraseña nueva";
    pub const RESTABLECER_SI_NO_FUNCIONA: &str = "Si el botón no funciona, copia este enlace en tu navegador:";
    pub const RESTABLECER_NO_LO_PEDISTE: &str =
        "Si no lo pediste, puedes ignorar este correo: tu contraseña no cambió.";
    pub fn restablecer_vigencia(minutos: impl std::fmt::Display) -> String {
        format!(
            "El enlace sirve una sola vez y vence en {minutos} minutos. Al restablecer tu contraseña se cierran tus \
             sesiones en todos los dispositivos; la verificación en dos pasos sigue activa."
        )
    }

    pub const CODIGO_ASUNTO: &str = "Tu código de seguridad de Synthetic Capital";
    pub const CODIGO_MOTIVO: &str =
        "Alguien con sesión en tu cuenta de Synthetic Capital está configurando su primera \
        llave de acceso o verificación en dos pasos. Si eres tú, escribe este código para continuar:";
    pub const CODIGO_SI_NO_FUISTE: &str =
        "Si no fuiste tú, alguien conoce tu contraseña. Cámbiala ahora y comunícate con soporte.";
    pub fn codigo_vigencia(minutos: impl std::fmt::Display) -> String {
        format!("Vence en {minutos} minutos. No lo compartas nunca: nosotros no te lo vamos a pedir.")
    }
}
