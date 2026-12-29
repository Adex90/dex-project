//! Actuar por una persona moral (migración 0037): una persona física con un
//! papel ACTIVO en la tesorería de una empresa opera la bóveda de la empresa
//! desde su propia sesión, con la cabecera `X-Empresa-Id: <id de la empresa>`.
//!
//! La capa corre en cada ruta de la API antes que cualquier extractor del
//! handler. Sin la cabecera no hace nada. Con ella:
//!
//! 1. la ruta debe estar en [`RUTAS`], con lo que pide ([`Permiso`]): leer
//!    (la bóveda, sus movimientos, el centro fiscal, los documentos, la
//!    reserva), operar (cotizar, convertir, pagar, transferir) o administrar
//!    (los papeles, los beneficiarios controladores, los contratos). Las demás
//!    rutas (la sesión, el KYC y la seguridad de la persona, las cuentas
//!    vinculadas, el mercado, la SOFOM, las consolas) no se usan a nombre de una
//!    empresa: 403 `ROL_EMPRESA_INSUFICIENTE`;
//! 2. la persona se autentica con su sesión (como en cualquier ruta) y debe
//!    tener un papel ACTIVO en esa persona moral, con su KYC en condiciones de
//!    operar, que permita lo que la ruta pide: ADMIN_TESORERIA todo,
//!    OPERADOR_PAGOS leer y operar, AUDITOR_EXTERNO solo leer. Si no, 403
//!    `ROL_EMPRESA_INSUFICIENTE`, sin decir si la empresa existe;
//! 3. el handler recibe un [`Usuario`] cuyo `cliente_id` es la empresa, con la
//!    sesión, el segundo factor y la verificación reforzada de la persona, y
//!    corre dentro del alcance de [`db::ACTUACION`]: cada transacción lleva a
//!    la persona en `sc.actor_empresa` (la base de datos exige con ella su
//!    papel en cada movimiento y en cada escritura de administración, cuenta
//!    los límites de un OPERADOR_PAGOS y lo deja todo en
//!    `kyc.operaciones_empresa`) y, en una ruta de lectura, es READ ONLY.
//!
//! Las claves de idempotencia de quien actúa quedan dentro de las de la
//! empresa, separadas por persona ([`Usuario::clave`]).

use axum::{
    extract::{FromRequestParts, MatchedPath, Request, State},
    http::{HeaderName, Method},
    middleware::Next,
    response::Response,
};
use uuid::Uuid;

use crate::{
    auth::{Actuacion, Usuario},
    db,
    error::AppError,
    kyc::empresa::{self, Permiso},
    state::AppState,
};

/// La cabecera con el id de la persona moral por la que se actúa.
pub const CABECERA: HeaderName = HeaderName::from_static("x-empresa-id");

/// Las rutas que se usan a nombre de una empresa (relativas a `/api/v1`, como
/// las declara el router) y lo que cada una pide.
pub const RUTAS: &[(&str, &str, Permiso)] = &[
    // La bóveda MXN y SPEI.
    ("GET", "/ifpe/cuenta", Permiso::Lectura),
    ("GET", "/ifpe/movimientos", Permiso::Lectura),
    ("POST", "/ifpe/transferencias", Permiso::Operacion),
    ("POST", "/ifpe/retiros", Permiso::Operacion),
    ("POST", "/ifpe/depositos/simulados", Permiso::Operacion),
    ("POST", "/spei/transfer", Permiso::Operacion),
    ("GET", "/spei/transferencias", Permiso::Lectura),
    ("GET", "/spei/recibidos", Permiso::Lectura),
    // El oro. Cotizar escribe una cotización: es operar.
    ("GET", "/ifpe/oro/cuenta", Permiso::Lectura),
    ("GET", "/ifpe/oro/movimientos", Permiso::Lectura),
    ("GET", "/ifpe/oro/cotizacion", Permiso::Operacion),
    ("POST", "/ifpe/oro/convertir", Permiso::Operacion),
    ("POST", "/ifpe/oro/transferencias", Permiso::Operacion),
    // Los dólares.
    ("GET", "/wealth/fx/quote", Permiso::Operacion),
    ("POST", "/wealth/fx/convert", Permiso::Operacion),
    // Pagos y retiros desde la bóveda (a cuentas ya vinculadas).
    ("GET", "/wealth/linked-accounts", Permiso::Lectura),
    ("POST", "/wealth/withdraw", Permiso::Operacion),
    ("GET", "/wealth/gold/pay-spei/preview", Permiso::Operacion),
    ("POST", "/wealth/gold/pay-spei", Permiso::Operacion),
    ("GET", "/wealth/spei/transfers", Permiso::Lectura),
    ("GET", "/wealth/spei/transfers/{id}", Permiso::Lectura),
    ("GET", "/wealth/spei/disputes", Permiso::Lectura),
    ("GET", "/wealth/spei/deposit-claims", Permiso::Lectura),
    ("GET", "/wealth/activity", Permiso::Lectura),
    ("GET", "/wealth/notifications", Permiso::Lectura),
    ("GET", "/vault", Permiso::Lectura),
    // El resumen del tablero (su perfil, su bóveda y la reserva): el de la empresa.
    ("GET", "/tablero", Permiso::Lectura),
    // Documentos y centro fiscal.
    ("GET", "/wealth/documentos", Permiso::Lectura),
    ("GET", "/wealth/documentos/{id}", Permiso::Lectura),
    ("GET", "/wealth/documentos/{id}/pdf", Permiso::Lectura),
    ("GET", "/wealth/impuestos", Permiso::Lectura),
    ("GET", "/wealth/impuestos/export.csv", Permiso::Lectura),
    ("GET", "/wealth/impuestos/constancia", Permiso::Lectura),
    ("GET", "/wealth/impuestos/constancia.pdf", Permiso::Lectura),
    // Proof of Reserve.
    ("GET", "/reserva/estado", Permiso::Lectura),
    ("GET", "/reserva/cortes/ultimo", Permiso::Lectura),
    ("GET", "/reserva/cortes", Permiso::Lectura),
    ("GET", "/reserva/cortes/{id}", Permiso::Lectura),
    ("GET", "/reserva/cortes/{id}/lingotes", Permiso::Lectura),
    ("GET", "/reserva/prueba", Permiso::Lectura),
    ("POST", "/reserva/verificar", Permiso::Lectura),
    // La empresa: su expediente, sus papeles, sus beneficiarios y su bitácora.
    ("GET", "/kyc/empresa", Permiso::Lectura),
    ("GET", "/kyc/empresa/beneficiarios-controladores", Permiso::Lectura),
    ("POST", "/kyc/empresa/beneficiarios-controladores", Permiso::Administracion),
    ("POST", "/kyc/empresa/beneficiarios-controladores/{id}/baja", Permiso::Administracion),
    // Sus documentos y el cambio de su representante legal (0039).
    ("GET", "/kyc/empresa/documentos", Permiso::Lectura),
    ("POST", "/kyc/empresa/documentos", Permiso::Administracion),
    ("GET", "/kyc/empresa/representante", Permiso::Lectura),
    ("POST", "/kyc/empresa/representante", Permiso::Administracion),
    ("POST", "/kyc/empresa/representante/{id}/cancelar", Permiso::Administracion),
    ("GET", "/empresa/usuarios", Permiso::Lectura),
    ("POST", "/empresa/usuarios", Permiso::Administracion),
    ("POST", "/empresa/usuarios/{id}/revocar", Permiso::Administracion),
    ("GET", "/empresa/actuacion", Permiso::Lectura),
    ("GET", "/empresa/operaciones", Permiso::Lectura),
    // Los pagos que esperan a una segunda persona (0038).
    ("GET", "/empresa/aprobaciones", Permiso::Lectura),
    ("GET", "/empresa/aprobaciones/{id}", Permiso::Lectura),
    ("POST", "/empresa/aprobaciones/{id}/aprobar", Permiso::Administracion),
    ("POST", "/empresa/aprobaciones/{id}/rechazar", Permiso::Administracion),
    ("POST", "/empresa/aprobaciones/{id}/cancelar", Permiso::Operacion),
    // Los contratos de la empresa.
    ("GET", "/legal/contratos", Permiso::Lectura),
    ("GET", "/legal/contratos/pendientes", Permiso::Lectura),
    ("POST", "/legal/contratos/{codigo}/aceptar", Permiso::Administracion),
    ("GET", "/wealth/contratos", Permiso::Lectura),
    ("GET", "/wealth/contratos/{id}", Permiso::Lectura),
    ("GET", "/wealth/contratos/{id}/pdf", Permiso::Lectura),
];

/// Lo que pide la ruta `ruta` (el patrón del router, con o sin `/api/v1`) con
/// el método `metodo`, si se usa a nombre de una empresa.
pub fn permiso(metodo: &Method, ruta: &str) -> Option<Permiso> {
    let ruta = ruta.strip_prefix("/api/v1").unwrap_or(ruta);
    let metodo = if metodo == Method::HEAD { "GET" } else { metodo.as_str() };
    RUTAS.iter().find(|(m, r, _)| *m == metodo && *r == ruta).map(|(_, _, p)| *p)
}

fn empresa_de(req: &Request) -> Result<Option<Uuid>, AppError> {
    match req.headers().get(&CABECERA) {
        None => Ok(None),
        Some(v) => v
            .to_str()
            .ok()
            .and_then(|s| Uuid::parse_str(s.trim()).ok())
            .map(Some)
            .ok_or_else(|| AppError::validacion("X-Empresa-Id: el id (UUID) de la empresa por la que actúas")),
    }
}

/// La capa de las rutas de la API (ver el módulo).
pub async fn capa(State(e): State<AppState>, req: Request, next: Next) -> Result<Response, AppError> {
    let Some(empresa_id) = empresa_de(&req)? else {
        return Ok(next.run(req).await);
    };
    let ruta = req.extensions().get::<MatchedPath>().map(|m| m.as_str().to_owned()).unwrap_or_default();
    let pedido = permiso(req.method(), &ruta).ok_or(AppError::RolEmpresaInsuficiente)?;
    let (mut partes, cuerpo) = req.into_parts();
    let persona = Usuario::from_request_parts(&mut partes, &e).await?;
    persona.exigir_cliente()?;
    if persona.cliente_id == empresa_id {
        // La propia sesión de la empresa con su propio id: como sin la cabecera.
        partes.extensions.insert(persona);
        return Ok(next.run(Request::from_parts(partes, cuerpo)).await);
    }
    let papel = empresa::papel_para_actuar(&e.pool, empresa_id, persona.cliente_id)
        .await?
        .filter(|p| p.rol.permite(pedido))
        .ok_or(AppError::RolEmpresaInsuficiente)?;
    let usuario = Usuario {
        cliente_id: empresa_id,
        actuando: Some(Actuacion { persona_id: persona.cliente_id, rol: papel.rol }),
        ..persona
    };
    partes.extensions.insert(usuario);
    let alcance = db::Actuacion { persona_id: persona.cliente_id, solo_lectura: pedido == Permiso::Lectura };
    Ok(db::ACTUACION.scope(alcance, next.run(Request::from_parts(partes, cuerpo))).await)
}

#[cfg(test)]
mod pruebas {
    use super::*;

    #[test]
    fn cada_ruta_pide_lo_suyo() {
        assert_eq!(permiso(&Method::GET, "/api/v1/ifpe/cuenta"), Some(Permiso::Lectura));
        assert_eq!(permiso(&Method::HEAD, "/api/v1/ifpe/cuenta"), Some(Permiso::Lectura));
        assert_eq!(permiso(&Method::POST, "/api/v1/spei/transfer"), Some(Permiso::Operacion));
        assert_eq!(permiso(&Method::GET, "/ifpe/oro/cotizacion"), Some(Permiso::Operacion));
        assert_eq!(permiso(&Method::POST, "/api/v1/empresa/usuarios"), Some(Permiso::Administracion));
        let aprobar = "/api/v1/empresa/aprobaciones/{id}/aprobar";
        assert_eq!(permiso(&Method::POST, aprobar), Some(Permiso::Administracion));
        // Lo de la persona, las cuentas vinculadas, el mercado y las consolas: nunca a nombre de la empresa.
        for (m, r) in [
            (Method::POST, "/api/v1/auth/step-up"),
            (Method::GET, "/api/v1/kyc/expediente"),
            (Method::POST, "/api/v1/kyc/empresa"),
            (Method::POST, "/api/v1/empresa/usuarios/{id}/aceptar"),
            (Method::POST, "/api/v1/wealth/linked-accounts/link"),
            (Method::POST, "/api/v1/wealth/linked-accounts/{id}/retire"),
            (Method::POST, "/api/v1/wealth/notifications/read"),
            (Method::POST, "/api/v1/wealth/impuestos/w8ben"),
            (Method::GET, "/api/v1/vault/ws"),
            (Method::GET, "/api/v1/aml/resumen"),
            (Method::GET, "/api/v1/operaciones/kyc/empresas/pendientes"),
            (Method::POST, "/api/v1/reserva/cortes"),
            (Method::GET, "/api/v1/ifpe/cuenta/otra"),
        ] {
            assert_eq!(permiso(&m, r), None, "{m} {r}");
        }
    }

    #[test]
    fn cada_papel_permite_lo_suyo() {
        use crate::kyc::empresa::RolEmpresa::*;
        for (rol, lectura, operacion, administracion) in [
            (AdminTesoreria, true, true, true),
            (OperadorPagos, true, true, false),
            (AuditorExterno, true, false, false),
        ] {
            assert_eq!(
                (rol.permite(Permiso::Lectura), rol.permite(Permiso::Operacion), rol.permite(Permiso::Administracion)),
                (lectura, operacion, administracion),
                "{rol:?}"
            );
        }
        // Cada ruta de la lista existe una sola vez.
        let mut vistas = std::collections::HashSet::new();
        for (m, r, _) in RUTAS {
            assert!(vistas.insert((m, r)), "{m} {r} dos veces");
        }
    }
}
