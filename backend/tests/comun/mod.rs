//! Utilidades compartidas por las pruebas de integración.
//!
//! Cada prueba `#[sqlx::test]` recibe una base de datos nueva con todas las
//! migraciones aplicadas (requiere `DATABASE_URL` con un usuario que tenga
//! CREATEDB y CREATEROLE).

#![allow(dead_code)]

use std::{
    str::FromStr,
    sync::atomic::{AtomicU32, Ordering},
};

use base64::Engine;
use chrono::NaiveDate;

use rust_decimal::Decimal;
use sqlx::PgPool;
use synthetic_capital::{
    aml::monitoreo::{self, Ciclo},
    bootstrap,
    config::Config,
    db,
    error::AppResult,
    kyc::{
        self,
        biometria::ProveedorSimulado,
        curp::{self, Sexo},
        expediente::{
            self, Aceptacion, DatosIne, DatosPersonales, Declaraciones, Domicilio, OrigenEnvio, OrigenRecursos, Selfie,
            SolicitudVerificacion, CONTRATOS,
        },
        ine, rfc, DatosRegistro, EnvioVerificacion, Registro,
    },
    ledger::{hash, Movimiento},
    models::{
        kyc::{RolUsuario, TipoPersona},
        sofom::ContratoMutuo,
    },
    reserva,
    sofom::puente,
    spei::{
        inbound::{self, Origen, SiNoAcreditable},
        outbound, IdentidadSpei,
    },
};
use uuid::Uuid;

/// La versión de los contratos que siembra la migración 0017 (`kyc.parametros`).
pub const CONTRATOS_VIGENTES: &str = "2026-11";

pub fn d(s: &str) -> Decimal {
    Decimal::from_str(s).unwrap()
}

pub async fn preparar(pool: &PgPool) -> Config {
    let cfg = Config::para_pruebas("");
    bootstrap::asegurar_infraestructura(pool, &cfg).await.unwrap();
    cfg
}

/// La contraseña de los clientes de prueba ([`cliente`], [`cliente_sin_kyc`]).
pub const PASSWORD_CLIENTE: &str = "contraseña-de-prueba-123";

/// Cliente persona física con cuenta IFPE y KYC VERIFICADO por el camino
/// real: datos personales, INE y selfie evaluados por el proveedor simulado.
pub async fn cliente(pool: &PgPool, cfg: &Config, nombre: &str) -> Registro {
    let mut r = cliente_sin_kyc(pool, cfg, nombre).await;
    let id = IdentidadPrueba::nueva(nombre);
    let envio = onboarding(pool, cfg, r.cliente.id, &id, &proveedor(cfg)).await.unwrap();
    assert_eq!(envio.estado_kyc, expediente::EstadoKyc::Verificado, "{envio:?}");
    r.cliente = kyc::perfil(pool, r.cliente.id).await.unwrap();
    r
}

/// Cliente recién registrado: expediente PENDIENTE, sin poder operar.
pub async fn cliente_sin_kyc(pool: &PgPool, cfg: &Config, nombre: &str) -> Registro {
    kyc::registrar(
        pool,
        &cfg.clabe_prefijo,
        DatosRegistro {
            tipo_persona: TipoPersona::Fisica,
            nombre: nombre.into(),
            apellido_paterno: Some("Prueba".into()),
            apellido_materno: None,
            email: format!("{}@example.mx", nombre.to_lowercase()),
            password: PASSWORD_CLIENTE.into(),
            curp: None,
            rfc: None,
            telefono: None,
            actividad_economica: None,
            ingreso_mensual_estimado: None,
        },
    )
    .await
    .unwrap()
}

/// Proveedor biométrico simulado que firma con el secreto de la configuración.
pub fn proveedor(cfg: &Config) -> ProveedorSimulado {
    ProveedorSimulado::nuevo(cfg.kyc.webhook_secretos[0].as_bytes())
}

/// Pasos 1 a 3 del onboarding con el proveedor indicado.
pub async fn onboarding(
    pool: &PgPool,
    cfg: &Config,
    cliente_id: Uuid,
    id: &IdentidadPrueba,
    proveedor: &ProveedorSimulado,
) -> AppResult<EnvioVerificacion> {
    expediente::guardar_datos(pool, cliente_id, &id.datos_personales(), chrono::Utc::now().date_naive()).await?;
    kyc::verificar_identidad(pool, &cfg.kyc, proveedor, cliente_id, &id.solicitud(), &OrigenEnvio::default()).await
}

/// Revoca el KYC (como cumplimiento): el cliente deja de poder operar.
pub async fn revocar_kyc(pool: &PgPool, cliente_id: Uuid) {
    sqlx::query("UPDATE kyc.kyc_perfiles SET estado_kyc = 'PENDIENTE' WHERE cliente_id = $1")
        .bind(cliente_id)
        .execute(pool)
        .await
        .unwrap();
}

static SECUENCIA: AtomicU32 = AtomicU32::new(0);

/// Identidad mexicana válida y única en el proceso (CURP, RFC y clave de
/// elector con sus dígitos verificadores) para un nombre de pila.
#[derive(Debug, Clone)]
pub struct IdentidadPrueba {
    pub nombres: String,
    pub apellido_paterno: String,
    pub apellido_materno: Option<String>,
    pub curp: String,
    pub rfc: String,
    pub clave_elector: String,
    pub cic: String,
    pub semilla: u32,
}

impl IdentidadPrueba {
    pub fn nueva(nombre: &str) -> Self {
        let n = SECUENCIA.fetch_add(1, Ordering::Relaxed);
        let fecha = NaiveDate::from_ymd_opt(1960, 1, 1).unwrap() + chrono::Days::new(u64::from(n % 14_000) + 1);
        let (paterno, materno) = ("Prueba", Some("Sintética"));
        let curp = curp::construir(nombre, paterno, materno, fecha, Sexo::M, "DF", (n % 10) as u8);
        let rfc = rfc::construir_desde_curp(&curp, &format!("{:02}", n % 100));
        let clave_elector =
            ine::construir_clave_elector(nombre, paterno, materno, fecha, 9, Sexo::M, (n % 1000) as u16);
        Self {
            nombres: nombre.to_owned(),
            apellido_paterno: paterno.to_owned(),
            apellido_materno: materno.map(str::to_owned),
            curp,
            rfc,
            clave_elector,
            cic: format!("{:09}", 100_000_000 + n),
            semilla: n,
        }
    }

    pub fn datos_personales(&self) -> DatosPersonales {
        DatosPersonales {
            nombres: self.nombres.clone(),
            apellido_paterno: self.apellido_paterno.clone(),
            apellido_materno: self.apellido_materno.clone(),
            curp: self.curp.clone(),
            rfc: self.rfc.clone(),
            domicilio: Domicilio {
                calle: "Av. Paseo de la Reforma".into(),
                numero_exterior: "222".into(),
                numero_interior: None,
                colonia: "Juárez".into(),
                municipio: "Cuauhtémoc".into(),
                estado: "Ciudad de México".into(),
                codigo_postal: "06600".into(),
            },
        }
    }

    pub fn solicitud(&self) -> SolicitudVerificacion {
        SolicitudVerificacion {
            ine: DatosIne {
                clave_elector: self.clave_elector.clone(),
                cic: self.cic.clone(),
                identificador_ciudadano: None,
                emision: 2023,
                vigencia: 2033,
                frente: imagen_jpeg(self.semilla, 1),
                reverso: imagen_jpeg(self.semilla, 2),
            },
            selfie: Selfie {
                frames: (3..6).map(|i| imagen_jpeg(self.semilla, i)).collect(),
                reto: Some("PARPADEA".into()),
            },
            consentimiento_biometrico: true,
            declaraciones: Declaraciones {
                ocupacion: "Economista".into(),
                origen_recursos: OrigenRecursos::Salario,
                declara_pep: false,
            },
            contratos: Aceptacion {
                version: CONTRATOS_VIGENTES.into(),
                documentos: CONTRATOS.iter().map(|d| (*d).to_owned()).collect(),
            },
        }
    }

    pub fn datos_json(&self) -> serde_json::Value {
        let d = self.datos_personales();
        serde_json::json!({
            "nombres": d.nombres, "apellido_paterno": d.apellido_paterno, "apellido_materno": d.apellido_materno,
            "curp": d.curp, "rfc": d.rfc,
            "domicilio": serde_json::to_value(&d.domicilio).unwrap(),
        })
    }

    pub fn solicitud_json(&self) -> serde_json::Value {
        let s = self.solicitud();
        serde_json::json!({
            "ine": {
                "clave_elector": s.ine.clave_elector, "cic": s.ine.cic, "emision": s.ine.emision,
                "vigencia": s.ine.vigencia, "frente": s.ine.frente, "reverso": s.ine.reverso,
            },
            "selfie": { "frames": s.selfie.frames, "reto": s.selfie.reto },
            "consentimiento_biometrico": true,
            "declaraciones": { "ocupacion": "Economista", "origen_recursos": "SALARIO", "declara_pep": false },
            "contratos": { "version": CONTRATOS_VIGENTES, "documentos": CONTRATOS },
        })
    }
}

/// "Imagen" JPEG (cabecera válida, contenido distinto por semilla e índice).
pub fn imagen_jpeg(semilla: u32, indice: u32) -> String {
    let mut bytes = vec![0xFF, 0xD8, 0xFF, 0xE0];
    bytes.extend(format!("{semilla}:{indice}:").bytes());
    bytes.resize(4096, (indice % 251) as u8);
    format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// SPEI entrante (como lo notificaría el proveedor) con una clave de rastreo única.
pub async fn depositar(pool: &PgPool, cfg: &Config, cuenta_id: Uuid, monto: &str) -> Movimiento {
    // Con un rol (la prueba de usuario sin privilegios usa este ayudante).
    let mut tx = db::begin_lectura(pool, db::Rol::Ifpe).await.unwrap();
    let clabe: String = sqlx::query_scalar("SELECT clabe FROM ifpe.cuentas WHERE id = $1")
        .bind(cuenta_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let rastreo = format!("PRUEBA{}", &Uuid::new_v4().simple().to_string()[..20]);
    let r = inbound::abonar(
        pool,
        &cfg.pld,
        &cfg.spei,
        &abono(&clabe, monto, &rastreo),
        Origen::Webhook,
        SiNoAcreditable::Rechazar,
    )
    .await
    .unwrap();
    Movimiento { transaccion: r.transaccion.expect("abonado"), idempotente: r.idempotente }
}

/// SPEI recibido de BBVA (40012) con fecha de hoy.
pub fn abono(clabe: &str, monto: &str, rastreo: &str) -> inbound::Abono {
    inbound::Abono {
        identidad: IdentidadSpei::nueva("40012", chrono::Utc::now().date_naive(), rastreo).unwrap(),
        institucion_receptora: Some("90646".into()),
        receptor_clabe: clabe.into(),
        monto: d(monto),
        nombre_ordenante: Some("ORDENANTE DE PRUEBA".into()),
        cuenta_ordenante: Some("012180001234567899".into()),
        rfc_curp_ordenante: None,
        referencia_numerica: Some(1),
        concepto: Some("PRUEBA".into()),
        tipo_pago: Some(1),
        rastreo_devuelto: None,
        causa_devolucion: None,
        id_proveedor: None,
        raw_payload: serde_json::json!({ "prueba": true }),
    }
}

/// Hace vencer el arrendamiento y la espera de todas las órdenes (como dueño
/// del esquema), para que el siguiente ciclo del despachador las procese.
pub async fn vencer_ordenes(pool: &PgPool) {
    sqlx::query("UPDATE ifpe.spei_outbound SET proximo_intento_en = now() - interval '1 second' WHERE estado IN ('PENDIENTE', 'ENVIADA', 'LIQUIDADA')")
        .execute(pool)
        .await
        .unwrap();
}

/// Retiro (SPEI saliente a cuenta propia).
/// Una sesión del cliente con su verificación reforzada recién hecha (la fila
/// que abre un inicio de sesión). Si no puede tenerla (no existe), un id que no
/// es de nadie: la salida se rechaza antes por lo que se prueba.
pub async fn sesion_verificada(pool: &PgPool, cliente_id: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let abierta = sqlx::query(
        "INSERT INTO kyc.sesiones (id, cliente_id, expira_en, mfa, dispositivo, ip) \
         VALUES ($1, $2, now() + interval '60 minutes', FALSE, 'Pruebas', '203.0.113.200')",
    )
    .bind(id)
    .bind(cliente_id)
    .execute(pool)
    .await;
    if abierta.is_ok() {
        sqlx::query("UPDATE kyc.sesiones SET step_up_valido_hasta = now() WHERE id = $1")
            .bind(id)
            .execute(pool)
            .await
            .unwrap();
    }
    id
}

// Cada salida exige la sesión que la ordena (riesgo 36, 0038): estas la piden
// como las rutas, desde una sesión verificada del cliente. Las rutas y lo que
// pasa sin sesión se prueban en tests/empresa.rs.

pub async fn solicitar_spei(
    pool: &PgPool,
    pld: &synthetic_capital::config::ConfigAml,
    spei: &synthetic_capital::config::ConfigSpei,
    s: &outbound::SolicitudSpei,
) -> AppResult<outbound::ResultadoOrden> {
    db::con_sesion(sesion_verificada(pool, s.cliente_id).await, outbound::solicitar(pool, pld, spei, s)).await
}

pub async fn transferir_mxn(
    pool: &PgPool,
    pld: &synthetic_capital::config::ConfigAml,
    t: &synthetic_capital::ledger::Transferencia,
) -> AppResult<Movimiento> {
    let sesion = sesion_verificada(pool, t.cliente_origen_id).await;
    db::con_sesion(sesion, synthetic_capital::ledger::transferir(pool, pld, t)).await
}

/// Retiro a cuenta propia (SPEI sin beneficiario) a `clabe_destino`, que
/// antes se vincula a nombre del cliente ([`vincular`]): un retiro a cuenta
/// propia solo va a una cuenta vinculada (migración 0016). Las pruebas de la
/// lista blanca están en tests/patrimonio.rs.
pub async fn retirar(
    pool: &PgPool,
    cfg: &Config,
    cliente_id: Uuid,
    monto: &str,
    clabe_destino: &str,
    concepto: Option<&str>,
    clave_idempotencia: &str,
) -> AppResult<outbound::ResultadoOrden> {
    vincular(pool, cliente_id, clabe_destino).await;
    solicitar_spei(
        pool,
        &cfg.pld,
        &cfg.spei,
        &outbound::SolicitudSpei {
            cliente_id,
            clabe_destino: clabe_destino.into(),
            beneficiario_nombre: None,
            beneficiario_rfc_curp: None,
            monto: d(monto),
            concepto: concepto.map(Into::into),
            referencia_numerica: None,
            clave_idempotencia: clave_idempotencia.into(),
            cuenta_vinculada_id: None,
        },
    )
    .await
}

/// Vincula `clabe` a nombre del cliente: una cuenta de demostración (DEMO;
/// las pruebas corren con MODO_DEMO), como sc_ifpe y con el nombre de su
/// expediente. Las vinculadas por verificación con el banco (0034) se prueban
/// en tests/vinculacion.rs. Devuelve la cuenta vinculada, o `None` si no se
/// puede vincular y el retiro se rechazará antes por otra causa: el cliente
/// no opera (KYC), la CLABE es inválida o es de Synthetic Capital. Si ya está
/// vinculada al cliente, la devuelve. La institución (el dueño del esquema:
/// una baja sin sesión) da de baja antes la que estorba: la misma CLABE
/// activa para otro cliente (una CLABE de retiro está activa para uno solo)
/// o, si el cliente llegó al máximo de cuentas activas, la más antigua.
pub async fn vincular(pool: &PgPool, cliente_id: Uuid, clabe: &str) -> Option<Uuid> {
    if synthetic_capital::spei::clabe::Clabe::parse(clabe).is_err() {
        return None;
    }
    let activa: Option<(Uuid, Uuid)> =
        sqlx::query_as("SELECT id, cliente_id FROM ifpe.cuentas_vinculadas WHERE clabe = $1 AND estado = 'ACTIVA'")
            .bind(clabe)
            .fetch_optional(pool)
            .await
            .unwrap();
    if let Some((id, dueno)) = activa {
        if dueno == cliente_id {
            return Some(id);
        }
    }
    sqlx::query(
        "UPDATE ifpe.cuentas_vinculadas SET estado = 'BAJA' \
          WHERE estado = 'ACTIVA' \
            AND ((clabe = $2 AND cliente_id <> $1) \
                 OR id IN (SELECT id FROM ifpe.cuentas_vinculadas \
                            WHERE cliente_id = $1 AND estado = 'ACTIVA' \
                              AND (SELECT count(*) FROM ifpe.cuentas_vinculadas \
                                    WHERE cliente_id = $1 AND estado = 'ACTIVA') \
                                  >= ifpe.maximo_cuentas_vinculadas() \
                            ORDER BY creado_en, id LIMIT 1))",
    )
    .bind(cliente_id)
    .bind(clabe)
    .execute(pool)
    .await
    .unwrap();
    let mut tx = db::begin(pool, db::Rol::Ifpe).await.unwrap();
    let id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO ifpe.cuentas_vinculadas (cliente_id, clabe, banco, titular, origen) \
         SELECT c.id, $2, substr($2, 1, 3), concat_ws(' ', c.nombre, c.apellido_paterno, c.apellido_materno), 'DEMO' \
           FROM kyc.clientes c \
          WHERE c.id = $1 AND kyc.puede_operar(c.id) \
            AND NOT EXISTS (SELECT 1 FROM ifpe.clabes_asignadas WHERE clabe = $2) \
            AND NOT EXISTS (SELECT 1 FROM ifpe.cuentas WHERE clabe = $2) \
            AND NOT EXISTS (SELECT 1 FROM ifpe.verificaciones_clabe WHERE ordenante_clabe = $2) \
         RETURNING id",
    )
    .bind(cliente_id)
    .bind(clabe)
    .fetch_optional(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    id
}

/// Simula el paso del tiempo para un mutuo: recorre `fecha_inicio` hacia
/// atrás. Solo el dueño del esquema puede hacerlo, desactivando el trigger
/// que protege los términos (la aplicación nunca puede). Los ejercicios del
/// plazo sin tasa de ISR publicada reciben la de prueba
/// ([`tasas_para_el_plazo`]).
pub async fn envejecer_mutuo(pool: &PgPool, contrato_id: Uuid, dias: i32) {
    envejecer_mutuo_sin_tasas(pool, contrato_id, dias).await;
    tasas_para_el_plazo(pool, contrato_id).await;
}

/// [`envejecer_mutuo`] sin tocar las tasas de ISR: para probar la negativa a
/// liquidar sin la del ejercicio.
pub async fn envejecer_mutuo_sin_tasas(pool: &PgPool, contrato_id: Uuid, dias: i32) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("ALTER TABLE sofom.contratos_mutuo DISABLE TRIGGER trg_mutuo_proteger")
        .execute(&mut *tx)
        .await
        .unwrap();
    let contrato: ContratoMutuo =
        sqlx::query_as("UPDATE sofom.contratos_mutuo SET fecha_inicio = fecha_inicio - $2 WHERE id = $1 RETURNING *")
            .bind(contrato_id)
            .bind(dias)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    // Los términos (y su hash) cambian con la fecha de inicio; sin esto la
    // aplicación detectaría, con razón, un contrato alterado.
    sqlx::query("UPDATE sofom.contratos_mutuo SET hash_terminos = $2 WHERE id = $1")
        .bind(contrato_id)
        .bind(puente::terminos_de(&contrato).unwrap().hash)
        .execute(&mut *tx)
        .await
        .unwrap();
    // Dispara ya los triggers diferidos: ALTER TABLE no admite eventos pendientes.
    sqlx::query("SET CONSTRAINTS ALL IMMEDIATE").execute(&mut *tx).await.unwrap();
    sqlx::query("ALTER TABLE sofom.contratos_mutuo ENABLE TRIGGER trg_mutuo_proteger").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

/// La liquidación retiene el ISR con la tasa de cada ejercicio del plazo y se
/// niega sin ella (`ISR_TASA_NO_PUBLICADA`; las tasas entran por migración
/// cuando se publica la LIF). Para que las pruebas no dependan de la fecha en
/// que corren, un ejercicio del plazo que todavía no tiene tasa recibe, solo
/// en la base de la prueba, la del último publicado (o la del primero, si el
/// plazo es anterior a todos), con un fundamento que lo dice.
pub async fn tasas_para_el_plazo(pool: &PgPool, contrato_id: Uuid) {
    sqlx::query(
        "INSERT INTO kyc.parametros_fiscales
             (ejercicio, tasa_retencion_intereses, fundamento_intereses, tasa_ganancia_acciones, fundamento_acciones,
              tasa_dividendos_eua_tratado, tasa_dividendos_eua_sin_w8ben, fundamento_dividendos_eua)
         SELECT a.ejercicio, p.tasa_retencion_intereses, 'PRUEBA: la tasa de ' || p.ejercicio || ' en ' || a.ejercicio,
                p.tasa_ganancia_acciones, p.fundamento_acciones, p.tasa_dividendos_eua_tratado,
                p.tasa_dividendos_eua_sin_w8ben, p.fundamento_dividendos_eua
           FROM (SELECT DISTINCT extract(year FROM d)::smallint AS ejercicio
                   FROM sofom.contratos_mutuo c,
                        generate_series(c.fecha_inicio, c.fecha_inicio + c.plazo_dias - 1, interval '1 day') d
                  WHERE c.id = $1) a
           CROSS JOIN LATERAL (SELECT * FROM kyc.parametros_fiscales p
                                ORDER BY (p.ejercicio > a.ejercicio), abs(p.ejercicio - a.ejercicio) LIMIT 1) p
         ON CONFLICT (ejercicio) DO NOTHING",
    )
    .bind(contrato_id)
    .execute(pool)
    .await
    .unwrap();
}

/// El ISR que la base de datos retiene al liquidar un mutuo (0033): el mismo
/// cálculo que hace el backend, para compararlo con lo que hizo.
pub async fn isr_esperado(pool: &PgPool, contrato_id: Uuid, interes: Decimal) -> Decimal {
    sqlx::query_scalar(
        "SELECT sofom.isr_retencion(principal, sofom.isr_tramos(fecha_inicio, plazo_dias, true), $2)::numeric(18, 8)
           FROM sofom.contratos_mutuo WHERE id = $1",
    )
    .bind(contrato_id)
    .bind(interes)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// El ISR que se le retendrá a un mutuo abierto (la proyección: un año sin
/// tasa publicada toma la del último publicado).
pub async fn isr_proyectado(pool: &PgPool, contrato_id: Uuid, interes: Decimal) -> Decimal {
    sqlx::query_scalar(
        "SELECT sofom.isr_retencion(principal, sofom.isr_tramos(fecha_inicio, plazo_dias, false), $2)::numeric(18, 8)
           FROM sofom.contratos_mutuo WHERE id = $1",
    )
    .bind(contrato_id)
    .bind(interes)
    .fetch_one(pool)
    .await
    .unwrap()
}

/// Igual que [`envejecer_mutuo`], para la fecha de desembolso de un crédito.
pub async fn envejecer_credito(pool: &PgPool, credito_id: Uuid, dias: i32) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("ALTER TABLE sofom.creditos DISABLE TRIGGER trg_credito_proteger").execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE sofom.creditos SET fecha_desembolso = fecha_desembolso - $2 WHERE id = $1")
        .bind(credito_id)
        .bind(dias)
        .execute(&mut *tx)
        .await
        .unwrap();
    // Dispara ya los triggers diferidos: ALTER TABLE no admite eventos pendientes.
    sqlx::query("SET CONSTRAINTS ALL IMMEDIATE").execute(&mut *tx).await.unwrap();
    sqlx::query("ALTER TABLE sofom.creditos ENABLE TRIGGER trg_credito_proteger").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

pub fn clave() -> String {
    format!("prueba:{}", Uuid::new_v4())
}

pub async fn saldo_ifpe(pool: &PgPool, cuenta_id: Uuid) -> (Decimal, Decimal) {
    sqlx::query_as("SELECT saldo_disponible, saldo_bloqueado FROM ifpe.cuentas WHERE id = $1")
        .bind(cuenta_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Invariantes globales que deben cumplirse después de cualquier secuencia de operaciones.
pub async fn verificar_invariantes(pool: &PgPool) {
    // Regla 1: reserva del 100%, por tres caminos independientes.
    let (pasivo, activo): (Decimal, Decimal) =
        sqlx::query_as("SELECT pasivo_clientes, activo_reserva FROM ifpe.estado_reserva")
            .fetch_one(pool)
            .await
            .unwrap();
    // El efectivo comprometido en órdenes pendientes (0015) sigue siendo del cliente.
    let suma_cuentas: Decimal = sqlx::query_scalar(
        "SELECT coalesce(sum(saldo_disponible + saldo_bloqueado + saldo_comprometido), 0) FROM ifpe.cuentas",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let suma_custodia: Decimal =
        sqlx::query_scalar("SELECT coalesce(sum(saldo), 0) FROM ifpe.reserva_custodia").fetch_one(pool).await.unwrap();
    assert_eq!(pasivo, activo, "pasivo IFPE != reserva");
    assert_eq!(pasivo, suma_cuentas, "estado_reserva.pasivo no cuadra con las cuentas");
    assert_eq!(activo, suma_custodia, "estado_reserva.activo no cuadra con la custodia");

    // Los saldos de cada cuenta IFPE se pueden reconstruir solo con el ledger.
    // Las retenciones y los compromisos de órdenes mueven dinero dentro de una
    // cuenta: no cambian su total.
    let descuadres: i64 = sqlx::query_scalar(
        "WITH efectos AS ( \
           SELECT cuenta_destino_id AS cuenta, \
                  CASE WHEN tipo IN ('RETENCION','LIBERACION_RETENCION','COMPROMISO_ORDEN','LIBERACION_ORDEN') \
                       THEN 0 ELSE monto END AS delta \
             FROM ifpe.transacciones WHERE cuenta_destino_id IS NOT NULL \
           UNION ALL \
           SELECT cuenta_origen_id, \
                  CASE WHEN tipo IN ('RETENCION','LIBERACION_RETENCION','COMPROMISO_ORDEN','LIBERACION_ORDEN') \
                       THEN 0 ELSE -monto END \
             FROM ifpe.transacciones WHERE cuenta_origen_id IS NOT NULL) \
         SELECT count(*) FROM ifpe.cuentas c \
          LEFT JOIN (SELECT cuenta, sum(delta) AS total FROM efectos GROUP BY cuenta) e ON e.cuenta = c.id \
         WHERE coalesce(e.total, 0) <> c.saldo_disponible + c.saldo_bloqueado + c.saldo_comprometido",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(descuadres, 0, "hay cuentas IFPE cuyo saldo no se reconstruye desde el ledger");
    // Y por la reproducción del corte de Proof of Reserve, que nombra cada tipo
    // de movimiento: uno que no conozca haría fallar el siguiente corte.
    let mut conexion = pool.acquire().await.unwrap();
    let sin_ledger = reserva::saldos_sin_ledger(&mut conexion).await.unwrap();
    assert_eq!(sin_ledger, 0, "el corte de reserva no reproduce desde el ledger {sin_ledger} saldos");
    // Oro asignado (0036): reserva del 100% en miligramos por tres caminos,
    // cada fideicomiso respaldado por sus lingotes en custodia y el último
    // lote fiscal de cada cliente con el saldo de su cuenta.
    let (pasivo_oro, activo_oro, cuentas_oro, fideicomisos): (Decimal, Decimal, Decimal, Decimal) = sqlx::query_as(
        "SELECT pasivo_clientes_mg, activo_reserva_mg, \
                (SELECT coalesce(sum(saldo_mg), 0) FROM ifpe.cuentas_oro), \
                (SELECT coalesce(sum(saldo_mg), 0) FROM ifpe.reserva_oro) \
           FROM ifpe.estado_reserva_oro WHERE metal = 'XAU'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(pasivo_oro, activo_oro, "pasivo en oro != reserva en oro");
    assert_eq!(pasivo_oro, cuentas_oro, "estado_reserva_oro.pasivo no cuadra con las cuentas en oro");
    assert_eq!(activo_oro, fideicomisos, "estado_reserva_oro.activo no cuadra con los fideicomisos");
    let (sin_lingotes, sin_lotes): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM ifpe.reserva_oro r \
                  WHERE r.saldo_mg > (SELECT coalesce(sum(l.peso_fino_mg), 0) FROM ifpe.lingotes_fideicomiso l \
                                       WHERE l.reserva_oro_id = r.id AND l.estado = 'EN_CUSTODIA')), \
                (SELECT count(*) FROM ifpe.cuentas_oro o \
                  WHERE o.saldo_mg <> coalesce((SELECT l.saldo_mg_despues FROM kyc.lotes_fiscales_oro l \
                                                 WHERE l.cliente_id = o.cliente_id \
                                                 ORDER BY l.secuencia DESC LIMIT 1), 0))",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(sin_lingotes, 0, "hay fideicomisos con más oro de clientes que lingotes en custodia");
    assert_eq!(sin_lotes, 0, "hay cuentas en oro cuyo saldo no es el de su último lote fiscal");
    // Lo comprometido es exactamente lo de las órdenes pendientes (0015).
    let (efectivo, compras, titulos, ventas): (Decimal, Decimal, Decimal, Decimal) = sqlx::query_as(
        "SELECT (SELECT coalesce(sum(saldo_comprometido), 0) FROM ifpe.cuentas), \
                (SELECT coalesce(sum(efectivo_comprometido), 0) FROM mercado.ordenes_pendientes WHERE estado = 'PENDIENTE'), \
                (SELECT coalesce(sum(cantidad_comprometida), 0) FROM mercado.posiciones), \
                (SELECT coalesce(sum(titulos_comprometidos), 0) FROM mercado.ordenes_pendientes WHERE estado = 'PENDIENTE')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(efectivo, compras, "efectivo comprometido != compras pendientes");
    assert_eq!(titulos, ventas, "títulos comprometidos != ventas pendientes");

    // Regla 2: el saldo bloqueado SOFOM es exactamente el principal de los mutuos vigentes,
    // y ningún mutuo está sobreasignado.
    let (bloqueado, vigente): (Decimal, Decimal) = sqlx::query_as(
        "SELECT (SELECT coalesce(sum(saldo_bloqueado), 0) FROM sofom.cuentas), \
                (SELECT coalesce(sum(principal), 0) FROM sofom.contratos_mutuo WHERE estado = 'VIGENTE')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(bloqueado, vigente, "saldo bloqueado SOFOM != principal de mutuos vigentes");
    let mal_calzados: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sofom.asignaciones_fondeo a \
         JOIN sofom.creditos c ON c.id = a.credito_id JOIN sofom.contratos_mutuo m ON m.id = a.contrato_id \
         WHERE m.fecha_vencimiento < c.fecha_vencimiento",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(mal_calzados, 0, "hay créditos fondeados con mutuos de menor plazo");

    // Los totales de actividad de cada cliente (0040), los de sumar su actividad.
    if sqlx::query_scalar::<_, bool>("SELECT to_regclass('ifpe.totales_actividad') IS NOT NULL")
        .fetch_one(pool)
        .await
        .unwrap()
    {
        let distintos: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM ifpe.totales_actividad t \
               LEFT JOIN (SELECT cliente_id, categoria, count(*) AS cuantos, \
                                 sum(monto) FILTER (WHERE sentido = 'ENTRADA') AS entradas, \
                                 sum(monto) FILTER (WHERE sentido = 'SALIDA') AS salidas \
                            FROM ifpe.v_actividad GROUP BY 1, 2) a USING (cliente_id, categoria) \
              WHERE (t.cuantos, t.entradas, t.salidas) \
                    <> (coalesce(a.cuantos, 0), coalesce(a.entradas, 0), coalesce(a.salidas, 0))",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        assert_eq!(distintos, 0, "hay totales de actividad que no son los del ledger");
    }

    // Cadenas de hash íntegras.
    let ifpe = hash::verificar_cadena_ifpe(pool).await.unwrap();
    assert!(ifpe.valido, "cadena IFPE inválida: {ifpe:?}");
    let sofom = hash::verificar_cadena_sofom(pool).await.unwrap();
    assert!(sofom.valido, "cadena SOFOM inválida: {sofom:?}");
    // Mercado: cadena, posiciones reproducidas y cada orden con su movimiento IFPE.
    let mercado = hash::verificar_cadena_mercado(pool).await.unwrap();
    assert!(mercado.valido, "cadena del mercado inválida: {mercado:?}");
    let oro = hash::verificar_cadena_oro(pool).await.unwrap();
    assert!(oro.valido, "cadena del oro inválida: {oro:?}");
}

/// Crea `n` cuentas IFPE vacías directamente (como dueño del esquema), sin
/// el costo de Argon2 del alta normal. Para pruebas de carga.
pub async fn cuentas_vacias(pool: &PgPool, cfg: &Config, n: usize) {
    for i in 0..n {
        let cliente: Uuid = sqlx::query_scalar(
            "INSERT INTO kyc.clientes (tipo_persona, nombre, apellido_paterno, email, estatus_kyc, kyc_verificado_en, nivel_riesgo_pld) \
             VALUES ('FISICA', 'Carga', 'Prueba', $1, 'VERIFICADO', now(), 'BAJO') RETURNING id",
        )
        .bind(format!("carga-{i}-{}@example.mx", Uuid::new_v4()))
        .fetch_one(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO ifpe.cuentas (cliente_id, clabe) VALUES ($1, $2)")
            .bind(cliente)
            .bind(synthetic_capital::spei::clabe::generar(&cfg.clabe_prefijo).to_string())
            .execute(pool)
            .await
            .unwrap();
    }
}

// -----------------------------------------------------------------------------
// PLD/FT (esquema aml, migración 0009)
// -----------------------------------------------------------------------------

/// Contraseña de los oficiales y auditores de prueba.
pub const PASSWORD_INTERNO: &str = "oficial-de-pruebas-123";

async fn usuario_interno(pool: &PgPool, email: String, rol: RolUsuario) -> (Uuid, String) {
    bootstrap::asegurar_usuario_interno(pool, &email, PASSWORD_INTERNO, rol).await.unwrap();
    let id: Uuid = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE lower(email) = $1")
        .bind(&email)
        .fetch_one(pool)
        .await
        .unwrap();
    (id, email)
}

/// Oficial de cumplimiento `<nombre>@cumplimiento.mx`.
pub async fn oficial(pool: &PgPool, nombre: &str) -> (Uuid, String) {
    usuario_interno(pool, format!("{}@cumplimiento.mx", nombre.to_lowercase()), RolUsuario::Cumplimiento).await
}

/// Auditor `<nombre>@auditoria.mx` (solo lectura en la consola PLD).
pub async fn auditor(pool: &PgPool, nombre: &str) -> (Uuid, String) {
    usuario_interno(pool, format!("{}@auditoria.mx", nombre.to_lowercase()), RolUsuario::Auditor).await
}

/// Tres SPEI de 145,000 (el ataque de la TAREA 4): el tercero congela al
/// cliente y retiene el patrón.
pub async fn congelar_por_estructuracion(pool: &PgPool, cfg: &Config, cuenta_id: Uuid) {
    for _ in 0..3 {
        depositar(pool, cfg, cuenta_id, "145000").await;
    }
    let cliente: Uuid = sqlx::query_scalar("SELECT cliente_id FROM ifpe.cuentas WHERE id = $1")
        .bind(cuenta_id)
        .fetch_one(pool)
        .await
        .unwrap();
    assert!(congelamiento_activo(pool, cliente).await.is_some(), "la estructuración no congeló al cliente");
}

/// `(regla_codigo, nivel_riesgo, estado, decision, ocurrencias)` por folio.
pub async fn alertas_de(pool: &PgPool, cliente: Uuid) -> Vec<(String, String, String, String, i32)> {
    sqlx::query_as(
        "SELECT regla_codigo, nivel_riesgo::text, estado::text, decision, ocurrencias FROM aml.alertas \
          WHERE cliente_id = $1 ORDER BY folio",
    )
    .bind(cliente)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// `(id, origen, intentos_bloqueados)` del congelamiento ACTIVO del cliente.
pub async fn congelamiento_activo(pool: &PgPool, cliente: Uuid) -> Option<(Uuid, String, i32)> {
    sqlx::query_as(
        "SELECT id, origen, intentos_bloqueados FROM aml.congelamientos WHERE cliente_id = $1 AND estado = 'ACTIVO'",
    )
    .bind(cliente)
    .fetch_optional(pool)
    .await
    .unwrap()
}

/// Estado real de la cuenta IFPE (el cliente ve `ACTIVA` aunque esté congelada).
pub async fn estado_cuenta(pool: &PgPool, cuenta_id: Uuid) -> String {
    sqlx::query_scalar("SELECT estado::text FROM ifpe.cuentas WHERE id = $1")
        .bind(cuenta_id)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// Eventos de la bitácora PLD de un cliente, en orden.
pub async fn eventos_bitacora(pool: &PgPool, cliente: Uuid) -> Vec<String> {
    sqlx::query_scalar("SELECT evento FROM aml.bitacora WHERE cliente_id = $1 ORDER BY id")
        .bind(cliente)
        .fetch_all(pool)
        .await
        .unwrap()
}

/// Un ciclo del monitoreo por lotes con el reloj de la base de datos.
pub async fn ciclo_aml(pool: &PgPool, cfg: &Config) -> Ciclo {
    monitoreo::ciclo(pool, &cfg.pld).await.unwrap()
}

/// Invariantes PLD que deben cumplirse después de cualquier secuencia.
pub async fn verificar_invariantes_aml(pool: &PgPool) {
    // 1. Espejo: cuenta CONGELADO_PREVENTIVO <=> congelamiento ACTIVO.
    let sin_congelamiento: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ifpe.cuentas c WHERE c.estado = 'CONGELADO_PREVENTIVO' \
            AND NOT EXISTS (SELECT 1 FROM aml.congelamientos f WHERE f.cliente_id = c.cliente_id AND f.estado = 'ACTIVO')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(sin_congelamiento, 0, "cuentas CONGELADO_PREVENTIVO sin congelamiento ACTIVO");
    let sin_estado: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM aml.congelamientos f JOIN ifpe.cuentas c ON c.cliente_id = f.cliente_id \
          WHERE f.estado = 'ACTIVO' AND c.estado NOT IN ('CONGELADO_PREVENTIVO', 'CONGELADA', 'CERRADA')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(sin_estado, 0, "congelamientos ACTIVO con la cuenta operable");
    // 2. Las retenciones PLD vigentes caben en el saldo bloqueado.
    let descubiertas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ifpe.cuentas c \
          WHERE c.saldo_bloqueado < (SELECT coalesce(sum(r.monto), 0) FROM aml.retenciones r \
                                      WHERE r.cuenta_id = c.id AND r.estado = 'VIGENTE')",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(descubiertas, 0, "retenciones PLD vigentes mayores que el saldo bloqueado");
    // 3. Bitácora íntegra.
    let (valido, error): (bool, Option<String>) =
        sqlx::query_as("SELECT valido, primer_error FROM aml.verificar_bitacora()").fetch_one(pool).await.unwrap();
    assert!(valido, "bitácora PLD inválida: {error:?}");
    // 4. Todo renglón ret:/lib: del ledger tiene su vínculo en aml.retenciones
    //    (PLD) o en ifpe.retenciones_operador (operador), y el concepto neutro.
    let huerfanos: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM ifpe.transacciones t \
          WHERE (t.clave_idempotencia LIKE 'ret:%' \
                 AND (t.concepto IS DISTINCT FROM 'Retención temporal' \
                      OR (NOT EXISTS (SELECT 1 FROM aml.retenciones r WHERE r.tx_retencion_id = t.id) \
                          AND NOT EXISTS (SELECT 1 FROM ifpe.retenciones_operador o \
                                           WHERE o.transaccion_id = t.id AND o.tipo = 'RETENCION')))) \
             OR (t.clave_idempotencia LIKE 'lib:%' \
                 AND (t.concepto IS DISTINCT FROM 'Liberación de retención' \
                      OR (NOT EXISTS (SELECT 1 FROM aml.retenciones r WHERE r.tx_liberacion_id = t.id) \
                          AND NOT EXISTS (SELECT 1 FROM ifpe.retenciones_operador o \
                                           WHERE o.transaccion_id = t.id AND o.tipo = 'LIBERACION_RETENCION'))))",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(huerfanos, 0, "movimientos ret:/lib: sin vínculo en aml.retenciones / ifpe.retenciones_operador");
}

/// Como [`depositar`], con el origen indicado (webhook, captura del operador o demo).
pub async fn depositar_por(pool: &PgPool, cfg: &Config, cuenta_id: Uuid, monto: &str, origen: Origen) -> Movimiento {
    let clabe: String = sqlx::query_scalar("SELECT clabe FROM ifpe.cuentas WHERE id = $1")
        .bind(cuenta_id)
        .fetch_one(pool)
        .await
        .unwrap();
    let rastreo = format!("PRUEBA{}", &Uuid::new_v4().simple().to_string()[..20]);
    let r =
        inbound::abonar(pool, &cfg.pld, &cfg.spei, &abono(&clabe, monto, &rastreo), origen, SiNoAcreditable::Rechazar)
            .await
            .unwrap();
    Movimiento { transaccion: r.transaccion.expect("abonado"), idempotente: r.idempotente }
}

/// `(canal, resultado, origen, nivel)` de las evaluaciones del cliente, en orden.
pub async fn evaluaciones_de(pool: &PgPool, cliente: Uuid) -> Vec<(String, String, String, Option<String>)> {
    sqlx::query_as(
        "SELECT canal, resultado, origen, nivel::text FROM aml.evaluaciones WHERE cliente_id = $1 \
          ORDER BY creado_en, id",
    )
    .bind(cliente)
    .fetch_all(pool)
    .await
    .unwrap()
}

/// `(ultima_secuencia, ultimo_hash)` de la cabeza del ledger IFPE.
pub async fn cabeza_ifpe(pool: &PgPool) -> (i64, String) {
    sqlx::query_as("SELECT ultima_secuencia, ultimo_hash::text FROM ifpe.ledger_cabeza").fetch_one(pool).await.unwrap()
}

/// Como si ya hubiera llegado la compra siguiente de un plan de ahorro
/// (`now()` no avanza en una prueba): el dueño del esquema adelanta su fecha
/// sin el trigger que la protege (0023).
pub async fn vencer_plan(pool: &PgPool, plan: Uuid) {
    let mut tx = pool.begin().await.unwrap();
    for sql in [
        "ALTER TABLE mercado.planes_ahorro DISABLE TRIGGER trg_planes_b_transicion",
        "UPDATE mercado.planes_ahorro SET proxima_ejecucion_en = now() - interval '1 second' WHERE id = $1",
        "ALTER TABLE mercado.planes_ahorro ENABLE TRIGGER trg_planes_b_transicion",
    ] {
        sqlx::query(sql).bind(plan).execute(&mut *tx).await.unwrap();
    }
    tx.commit().await.unwrap();
}

/// Ejecuta `sql` (una o varias sentencias) con el rol indicado y confirma;
/// devuelve el texto del error si algo falla (también los triggers diferidos
/// que disparan al confirmar).
pub async fn como(pool: &PgPool, rol: db::Rol, sql: &str) -> Result<(), String> {
    let mut tx = db::begin(pool, rol).await.unwrap();
    if let Err(e) = sqlx::raw_sql(sqlx::AssertSqlSafe(sql)).execute(&mut *tx).await {
        tx.rollback().await.unwrap();
        return Err(e.to_string());
    }
    tx.commit().await.map_err(|e| e.to_string())
}

/// Login temporal con nombre único: los roles son de todo el clúster y las
/// pruebas corren en paralelo. Se borra al soltarlo, también si la prueba falla.
pub struct LoginTemporal {
    pub usuario: String,
    opciones: sqlx::postgres::PgConnectOptions,
}

impl LoginTemporal {
    pub fn nuevo(pool: &PgPool) -> Self {
        Self {
            usuario: format!("sc_app_{}", &Uuid::new_v4().simple().to_string()[..12]),
            opciones: pool.connect_options().as_ref().clone(),
        }
    }
}

impl Drop for LoginTemporal {
    fn drop(&mut self) {
        use sqlx::{ConnectOptions, Executor};
        let opciones = self.opciones.clone();
        let sql = format!("DROP ROLE IF EXISTS \"{}\"", self.usuario);
        // Drop no puede esperar un futuro: un hilo con su propio runtime.
        let borrado = std::thread::spawn(move || {
            tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async move {
                let mut conexion = opciones.connect().await?;
                conexion.execute(sqlx::AssertSqlSafe(sql.as_str())).await.map(|_| ())
            })
        })
        .join();
        match borrado {
            Ok(Ok(())) => {}
            otro if std::thread::panicking() => eprintln!("no se pudo borrar el rol {}: {otro:?}", self.usuario),
            otro => panic!("no se pudo borrar el rol {}: {otro:?}", self.usuario),
        }
    }
}

// -----------------------------------------------------------------------------
// Segundo factor (TOTP)
// -----------------------------------------------------------------------------

/// Código TOTP (SHA-1, 6 dígitos, 30 s) de `secreto` en el paso `paso`, como
/// lo calcula una app autenticadora.
pub fn codigo_totp(secreto: &[u8], paso: u64) -> String {
    totp_rs::TOTP::new_unchecked(totp_rs::Algorithm::SHA1, 6, 1, 30, secreto.to_vec(), None, String::new())
        .generate(paso * 30)
}

pub fn paso_totp_actual() -> u64 {
    u64::try_from(chrono::Utc::now().timestamp()).unwrap() / 30
}

/// Secreto en bytes de la URL/base32 que devuelve `/auth/mfa/setup`.
pub fn secreto_base32(base32: &str) -> Vec<u8> {
    totp_rs::Secret::Encoded(base32.to_owned()).to_bytes().unwrap()
}

/// La app autenticadora de una prueba: el secreto de cada persona que inscribió
/// su segundo factor y el último paso que usó (el servidor no acepta un código
/// dos veces).
#[derive(Default)]
pub struct Autenticadora {
    personas: std::sync::Mutex<std::collections::HashMap<String, (Vec<u8>, u64)>>,
}

impl Autenticadora {
    pub fn guardar(&self, email: &str, secreto: Vec<u8>) {
        self.personas.lock().unwrap().insert(email.to_lowercase(), (secreto, 0));
    }

    pub fn secreto(&self, email: &str) -> Option<Vec<u8>> {
        self.personas.lock().unwrap().get(&email.to_lowercase()).map(|(s, _)| s.clone())
    }

    /// Código de un paso que el servidor todavía no vio: el actual o, si ya se
    /// usó, el siguiente (tolerado); si también se usó, espera al cambio de paso.
    pub async fn codigo(&self, email: &str) -> String {
        loop {
            let actual = paso_totp_actual();
            {
                let mut personas = self.personas.lock().unwrap();
                let (secreto, ultimo) = personas.get_mut(&email.to_lowercase()).expect("sin segundo factor inscrito");
                let paso = actual.max(*ultimo + 1);
                if paso <= actual + 1 {
                    *ultimo = paso;
                    return codigo_totp(secreto, paso);
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
    }
}

/// Petición JSON al router (sin cabeceras extra).
pub async fn llamar_json(
    app: &axum::Router,
    metodo: &str,
    ruta: &str,
    token: Option<&str>,
    cuerpo: Option<serde_json::Value>,
) -> (axum::http::StatusCode, serde_json::Value) {
    llamar_json_con(app, metodo, ruta, token, &[], cuerpo).await
}

/// [`llamar_json`] actuando por la persona moral `empresa` (`X-Empresa-Id`, 0037).
pub async fn llamar_por_empresa(
    app: &axum::Router,
    metodo: &str,
    ruta: &str,
    token: &str,
    empresa: &str,
    cuerpo: Option<serde_json::Value>,
) -> (axum::http::StatusCode, serde_json::Value) {
    llamar_json_con(app, metodo, ruta, Some(token), &[("x-empresa-id", empresa)], cuerpo).await
}

/// Petición JSON al router con cabeceras extra.
pub async fn llamar_json_con(
    app: &axum::Router,
    metodo: &str,
    ruta: &str,
    token: Option<&str>,
    cabeceras: &[(&str, &str)],
    cuerpo: Option<serde_json::Value>,
) -> (axum::http::StatusCode, serde_json::Value) {
    use http_body_util::BodyExt;
    use tower::ServiceExt;
    let mut req = axum::http::Request::builder().method(metodo).uri(ruta);
    if let Some(t) = token {
        req = req.header("authorization", format!("Bearer {t}"));
    }
    for (nombre, valor) in cabeceras {
        req = req.header(*nombre, *valor);
    }
    let body = match cuerpo {
        Some(v) => {
            req = req.header("content-type", "application/json");
            axum::body::Body::from(v.to_string())
        }
        None => axum::body::Body::empty(),
    };
    let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    let valor =
        if bytes.is_empty() { serde_json::Value::Null } else { serde_json::from_slice(&bytes).unwrap_or_default() };
    (status, valor)
}

/// Inicio de sesión por la API, como el frontend: la primera vez, el personal
/// interno inscribe su segundo factor (setup y primer código); después contesta
/// el desafío TOTP. Devuelve la sesión (`estado` = `OK`, `token`, `rol`, ...).
pub async fn iniciar_sesion(
    app: &axum::Router,
    totp: &Autenticadora,
    email: &str,
    password: &str,
) -> serde_json::Value {
    use axum::http::StatusCode;
    let (s, v) = llamar_json(
        app,
        "POST",
        "/api/v1/auth/login",
        None,
        Some(serde_json::json!({ "email": email, "password": password })),
    )
    .await;
    assert_eq!(s, StatusCode::OK, "login {email}: {v}");
    let sesion = match v["estado"].as_str() {
        Some("OK") => v,
        Some("MFA_ENROLLMENT_REQUIRED") => {
            let t = v["token_inscripcion"].as_str().unwrap();
            let prueba = prueba_de_correo(app, t).await;
            let (s, conf) = llamar_json(app, "POST", "/api/v1/auth/mfa/setup", Some(t), Some(prueba)).await;
            assert_eq!(s, StatusCode::OK, "setup {email}: {conf}");
            totp.guardar(email, secreto_base32(conf["secreto"].as_str().unwrap()));
            let codigo = totp.codigo(email).await;
            let (s, sesion) = llamar_json(
                app,
                "POST",
                "/api/v1/auth/mfa/enable",
                Some(t),
                Some(serde_json::json!({ "codigo": codigo })),
            )
            .await;
            assert_eq!(s, StatusCode::OK, "enable {email}: {sesion}");
            sesion
        }
        Some("2FA_REQUIRED") => {
            let t = v["token_mfa"].as_str().unwrap().to_string();
            let codigo = totp.codigo(email).await;
            let (s, sesion) = llamar_json(
                app,
                "POST",
                "/api/v1/auth/verify-mfa",
                None,
                Some(serde_json::json!({ "token_mfa": t, "codigo": codigo })),
            )
            .await;
            assert_eq!(s, StatusCode::OK, "verify-mfa {email}: {sesion}");
            sesion
        }
        otro => panic!("login {email}: estado inesperado {otro:?}: {v}"),
    };
    assert_eq!(sesion["estado"], "OK", "{sesion}");
    sesion
}

/// La conexión del proxy inverso propio, desde una red interna: con ella (y
/// `proxy_confiable`) cuenta `X-Forwarded-For`.
pub fn desde_proxy() -> axum::extract::ConnectInfo<std::net::SocketAddr> {
    axum::extract::ConnectInfo("10.0.1.20:51000".parse().unwrap())
}

/// El código que pide el primer factor, como lo daría el correo: lo envía el
/// buzón simulado (MODO_DEMO), que lo devuelve. `token`: el de inscripción, o el
/// de una sesión con su ventana abierta.
pub async fn prueba_de_correo(app: &axum::Router, token: &str) -> serde_json::Value {
    let (s, v) = llamar_json(app, "POST", "/api/v1/auth/mfa/email-code", Some(token), None).await;
    assert_eq!((s, v["required"].as_bool()), (axum::http::StatusCode::OK, Some(true)), "{v}");
    serde_json::json!({ "email_token": v["email_token"], "email_code": v["demo_code"] })
}

/// Segundo factor activo por el flujo real (secreto cifrado y primer código),
/// sin HTTP: para pruebas que emiten sus tokens directamente. Devuelve el secreto.
pub async fn activar_mfa(estado: &synthetic_capital::AppState, cliente_id: Uuid) -> Vec<u8> {
    use synthetic_capital::auth::{
        mfa,
        primer_factor::{self, PruebaCorreo},
        sesiones::Origen,
        IdentidadMfa,
    };
    // El código llega por el buzón simulado, también con MODO_DEMO apagado.
    let estado =
        &synthetic_capital::AppState { correo: synthetic_capital::auth::correo::Correo::simulado(), ..estado.clone() };
    // Con el token de inscripción, sin sesión.
    let id = IdentidadMfa { cliente_id, rol: RolUsuario::Operador, sesion: None };
    let enviado = primer_factor::enviar_codigo(estado, &id).await.unwrap();
    let prueba = enviado
        .email_token
        .map(|email_token| PruebaCorreo { email_token, email_code: enviado.demo_code.expect("el buzón simulado") });
    let conf = mfa::configurar(estado, &id, prueba.as_ref(), &Origen::desconocido()).await.unwrap();
    let secreto = secreto_base32(&conf.secreto);
    mfa::activar(estado, cliente_id, &codigo_totp(&secreto, paso_totp_actual()), &Origen::desconocido()).await.unwrap();
    secreto
}

/// Token de acceso de una sesión real (su fila en `kyc.sesiones`, como la
/// abre un inicio de sesión), sin HTTP. `mfa`: la sesión dice haber
/// verificado el segundo factor; la validación lo contrasta con la base.
pub async fn token_de(
    estado: &synthetic_capital::AppState,
    cliente_id: Uuid,
    rol: synthetic_capital::models::kyc::RolUsuario,
    mfa: bool,
) -> String {
    use synthetic_capital::auth::sesiones::{self, Origen};
    sesiones::abrir(estado, cliente_id, rol, mfa, &Origen::desconocido()).await.unwrap().token
}

/// Verificación reforzada por la API (0022) con la contraseña del cliente de
/// prueba (sin segundo factor): abre la ventana de la sesión del token para
/// las acciones sensibles (retiros, transferencias, beneficiarios).
pub async fn verificar_de_nuevo(app: &axum::Router, token: &str) {
    let (s, v) = llamar_json(
        app,
        "POST",
        "/api/v1/auth/step-up",
        Some(token),
        Some(serde_json::json!({ "password": PASSWORD_CLIENTE })),
    )
    .await;
    assert_eq!(s, axum::http::StatusCode::OK, "verificación reforzada: {v}");
}

/// [`token_de`] de un cliente sin segundo factor, con la sesión ya verificada
/// de nuevo por la API ([`verificar_de_nuevo`]).
pub async fn token_verificado(estado: &synthetic_capital::AppState, app: &axum::Router, cliente_id: Uuid) -> String {
    let token = token_de(estado, cliente_id, RolUsuario::Cliente, false).await;
    verificar_de_nuevo(app, &token).await;
    token
}

/// La sesión del token, con su ventana de verificación reforzada abierta, sin
/// pasar por la API: también la del personal, que verifica con su TOTP.
pub async fn abrir_ventana(pool: &PgPool, estado: &synthetic_capital::AppState, token: &str) -> Uuid {
    let sesion = estado.jwt.validar(token).unwrap().sid.unwrap();
    sqlx::query("UPDATE kyc.sesiones SET step_up_valido_hasta = now() WHERE id = $1")
        .bind(sesion)
        .execute(pool)
        .await
        .unwrap();
    sesion
}

/// La cookie (`nombre=valor`) con la que un navegador manda ese token.
pub fn cookie_de(token: &str) -> String {
    format!("sc_sesion_{}={token}", sesion_de(token).replace('-', ""))
}

/// La sesión (`sid`) de un token de acceso, sin verificarlo: lo que un
/// navegador recibe como `sesion_id`.
pub fn sesion_de(token: &str) -> String {
    use base64::Engine;
    let carga = token.split('.').nth(1).expect("un JWT");
    let json = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(carga).expect("base64url");
    let claims: serde_json::Value = serde_json::from_slice(&json).unwrap();
    claims["sid"].as_str().expect("un token de acceso con sesión").to_owned()
}

/// Un operador de arranque que ya cambió su contraseña inicial (riesgo 15): lo
/// que dice la bitácora después de `POST /auth/password/change`.
pub async fn operador_en_servicio(pool: &PgPool, email: &str, password: &str) {
    synthetic_capital::bootstrap::asegurar_operador(pool, email, password).await.unwrap();
    sqlx::query(
        "INSERT INTO kyc.eventos_autenticacion (cliente_id, evento) \
         SELECT id, 'CONTRASENA_CAMBIADA' FROM kyc.clientes WHERE lower(email) = lower($1)",
    )
    .bind(email)
    .execute(pool)
    .await
    .unwrap();
}

/// Un segundo operador aprueba la nota de texto libre que dejó otro (0040): `respuesta`
/// es el 202 de cambiar el caso.
pub async fn aprobar_nota(estado: &synthetic_capital::AppState, app: &axum::Router, respuesta: &serde_json::Value) {
    let email = "segundo@operaciones.mx";
    let buscar = "SELECT id FROM kyc.clientes WHERE email = $1";
    let ya: Option<Uuid> = sqlx::query_scalar(buscar).bind(email).fetch_optional(&estado.pool).await.unwrap();
    let id = match ya {
        Some(id) => id,
        None => {
            operador_en_servicio(&estado.pool, email, "operador-de-pruebas-123").await;
            let id = sqlx::query_scalar(buscar).bind(email).fetch_one(&estado.pool).await.unwrap();
            activar_mfa(estado, id).await;
            id
        }
    };
    let token = token_de(estado, id, RolUsuario::Operador, true).await;
    let nota = &respuesta["nota_por_aprobar"];
    let ruta = format!("/api/v1/operaciones/notas/{}/aprobar", nota["id"].as_str().expect("una nota por aprobar"));
    let cuerpo = serde_json::json!({ "huella": nota["huella"] });
    let (s, v) = llamar_json(app, "POST", &ruta, Some(&token), Some(cuerpo)).await;
    assert_eq!(s, axum::http::StatusCode::NO_CONTENT, "{v}");
}

/// Los correos de un cambio no hacen esperar a la petición (0040): hasta 5 s a que la
/// bandeja de salida quede vacía.
pub async fn correos_enviados(pool: &PgPool) {
    for _ in 0..500 {
        let pendientes: i64 = sqlx::query_scalar("SELECT count(*) FROM kyc.avisos_correo WHERE enviado_en IS NULL")
            .fetch_one(pool)
            .await
            .unwrap();
        if pendientes == 0 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    panic!("quedaron correos sin enviar");
}
