//! Llaves de acceso (passkeys) y códigos de recuperación (migración 0027), por
//! la API y con un autenticador de software (claves de `ring`) que arma lo que
//! entrega un navegador: registro con la verificación reforzada abierta,
//! inicio de sesión sin correo ni contraseña, la llave como verificación
//! reforzada preferida (la contraseña ya no basta), revocación, contadores que
//! delatan una llave clonada, y los códigos de recuperación en el inicio de
//! sesión y en la verificación reforzada.
//! `tests/db/0027_llaves_acceso_recuperacion.sql` cubre lo que garantiza la
//! base de datos por sí sola; `src/auth/webauthn.rs`, la verificación WebAuthn
//! (RS256 incluido) y `src/auth/cbor.rs`, el lector CBOR.

mod comun;
#[path = "comun/fabricante.rs"]
mod fabricante;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use comun::*;
use fabricante::Fabricante;
use http_body_util::BodyExt;
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, Ed25519KeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use synthetic_capital::{models::kyc::RolUsuario, routes, AppState};
use tower::ServiceExt;
use uuid::Uuid;

const MAC: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) \
                   Chrome/126.0.0.0 Safari/537.36";
const IP: &str = "198.51.100.23";
const ORIGEN: &str = "http://localhost:3000";

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn de_b64(texto: &str) -> Vec<u8> {
    URL_SAFE_NO_PAD.decode(texto).unwrap()
}

// -----------------------------------------------------------------------------
// Un autenticador de software
// -----------------------------------------------------------------------------

/// Lo justo de CBOR para un objeto de atestación y una clave COSE.
enum C {
    I(i64),
    B(Vec<u8>),
    T(&'static str),
    A(Vec<C>),
    M(Vec<(C, C)>),
}

impl C {
    fn cbor(&self) -> Vec<u8> {
        fn cabecera(mayor: u8, n: u64, s: &mut Vec<u8>) {
            let m = mayor << 5;
            match n {
                0..=23 => s.push(m | n as u8),
                24..=0xff => s.extend([m | 24, n as u8]),
                _ => {
                    s.push(m | 25);
                    s.extend((n as u16).to_be_bytes());
                }
            }
        }
        let mut s = Vec::new();
        match self {
            C::I(n) if *n >= 0 => cabecera(0, *n as u64, &mut s),
            C::I(n) => cabecera(1, (-1 - *n) as u64, &mut s),
            C::B(b) => {
                cabecera(2, b.len() as u64, &mut s);
                s.extend(b);
            }
            C::T(t) => {
                cabecera(3, t.len() as u64, &mut s);
                s.extend(t.as_bytes());
            }
            C::A(lista) => {
                cabecera(4, lista.len() as u64, &mut s);
                for v in lista {
                    s.extend(v.cbor());
                }
            }
            C::M(pares) => {
                cabecera(5, pares.len() as u64, &mut s);
                for (k, v) in pares {
                    s.extend(k.cbor());
                    s.extend(v.cbor());
                }
            }
        }
        s
    }
}

enum Par {
    Es256(EcdsaKeyPair),
    Ed25519(Ed25519KeyPair),
}

/// Una llave de acceso de software: guarda, como uno real, el `user.id` del
/// registro y lo devuelve al usarse (`userHandle`).
struct Llave {
    credencial: Vec<u8>,
    par: Par,
    contador: u32,
    identificador: Option<Vec<u8>>,
    /// Su modelo: ceros si no lo dice.
    aaguid: [u8; 16],
    rng: SystemRandom,
}

impl Llave {
    fn es256() -> Self {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
        let par = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).unwrap();
        Self {
            credencial: rand::random::<[u8; 32]>().to_vec(),
            par: Par::Es256(par),
            contador: 0,
            identificador: None,
            aaguid: [0; 16],
            rng,
        }
    }

    fn ed25519() -> Self {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let par = Par::Ed25519(Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap());
        Self {
            credencial: rand::random::<[u8; 32]>().to_vec(),
            par,
            contador: 0,
            identificador: None,
            aaguid: [0; 16],
            rng,
        }
    }

    /// La misma credencial con otra clave: lo que tendría quien la falsifica.
    fn impostora(&self) -> Self {
        let mut otra = Self::es256();
        otra.credencial = self.credencial.clone();
        otra.identificador = self.identificador.clone();
        otra.contador = self.contador;
        otra
    }

    fn clave_cose(&self) -> Vec<u8> {
        match &self.par {
            Par::Es256(p) => {
                let punto = p.public_key().as_ref();
                C::M(vec![
                    (C::I(1), C::I(2)),
                    (C::I(3), C::I(-7)),
                    (C::I(-1), C::I(1)),
                    (C::I(-2), C::B(punto[1..33].to_vec())),
                    (C::I(-3), C::B(punto[33..].to_vec())),
                ])
                .cbor()
            }
            Par::Ed25519(p) => C::M(vec![
                (C::I(1), C::I(1)),
                (C::I(3), C::I(-8)),
                (C::I(-1), C::I(6)),
                (C::I(-2), C::B(p.public_key().as_ref().to_vec())),
            ])
            .cbor(),
        }
    }

    fn datos(&self, atestada: bool) -> Vec<u8> {
        let mut d = Sha256::digest(b"localhost").to_vec();
        // Presencia, verificación de la persona, respaldo elegible y respaldada.
        d.push(0x01 | 0x04 | 0x08 | 0x10 | if atestada { 0x40 } else { 0 });
        d.extend(self.contador.to_be_bytes());
        if atestada {
            d.extend(self.aaguid);
            d.extend((self.credencial.len() as u16).to_be_bytes());
            d.extend(&self.credencial);
            d.extend(self.clave_cose());
        }
        d
    }

    /// `navigator.credentials.create` con las opciones del servidor.
    fn crear(&mut self, opciones: &Value, origen: &str) -> Value {
        self.identificador = Some(de_b64(opciones["user"]["id"].as_str().unwrap()));
        let datos_cliente = json!({"type": "webauthn.create", "challenge": opciones["challenge"], "origin": origen,
                                   "crossOrigin": false})
        .to_string();
        let objeto = C::M(vec![
            (C::T("fmt"), C::T("none")),
            (C::T("attStmt"), C::M(vec![])),
            (C::T("authData"), C::B(self.datos(true))),
        ])
        .cbor();
        json!({
            "id": b64(&self.credencial),
            "rawId": b64(&self.credencial),
            "type": "public-key",
            "authenticatorAttachment": "platform",
            "response": {
                "clientDataJSON": b64(datos_cliente.as_bytes()),
                "attestationObject": b64(&objeto),
                "transports": ["internal", "hybrid"],
            },
            "clientExtensionResults": {},
        })
    }

    /// Como [`Self::crear`], con la atestación de su fabricante (`packed` con `x5c`).
    fn crear_atestada(&mut self, opciones: &Value, f: &Fabricante, modelo_en_certificado: [u8; 16]) -> Value {
        let mut v = self.crear(opciones, ORIGEN);
        let lote = fabricante::llave();
        let mut firmado = self.datos(true);
        let datos_cliente = de_b64(v["response"]["clientDataJSON"].as_str().unwrap());
        firmado.extend(Sha256::digest(datos_cliente));
        let certificado = f.atestar(&lote, "Authenticator Attestation", Some(modelo_en_certificado));
        let objeto = C::M(vec![
            (C::T("fmt"), C::T("packed")),
            (
                C::T("attStmt"),
                C::M(vec![
                    (C::T("alg"), C::I(-7)),
                    (C::T("sig"), C::B(fabricante::firmar(&lote, &firmado))),
                    (C::T("x5c"), C::A(vec![C::B(certificado)])),
                ]),
            ),
            (C::T("authData"), C::B(self.datos(true))),
        ])
        .cbor();
        v["response"]["attestationObject"] = json!(b64(&objeto));
        v
    }

    /// `navigator.credentials.get`: el contador avanza (si cuenta) y firma.
    fn obtener(&mut self, opciones: &Value, origen: &str) -> Value {
        if self.contador > 0 {
            self.contador += 1;
        }
        self.firmar(opciones, origen)
    }

    /// Firma sin avanzar el contador (lo que hace una copia de la llave).
    fn firmar(&self, opciones: &Value, origen: &str) -> Value {
        let datos_cliente =
            json!({"type": "webauthn.get", "challenge": opciones["challenge"], "origin": origen, "crossOrigin": false})
                .to_string();
        let datos = self.datos(false);
        let mut mensaje = datos.clone();
        mensaje.extend(Sha256::digest(datos_cliente.as_bytes()));
        let firma = match &self.par {
            Par::Es256(p) => p.sign(&self.rng, &mensaje).unwrap().as_ref().to_vec(),
            Par::Ed25519(p) => p.sign(&mensaje).as_ref().to_vec(),
        };
        json!({
            "id": b64(&self.credencial),
            "rawId": b64(&self.credencial),
            "type": "public-key",
            "authenticatorAttachment": "platform",
            "response": {
                "clientDataJSON": b64(datos_cliente.as_bytes()),
                "authenticatorData": b64(&datos),
                "signature": b64(&firma),
                "userHandle": self.identificador.as_deref().map(b64),
            },
            "clientExtensionResults": {},
        })
    }
}

// -----------------------------------------------------------------------------
// El banco de la prueba
// -----------------------------------------------------------------------------

struct Banco {
    app: Router,
    estado: AppState,
    pool: PgPool,
}

async fn banco(pool: &PgPool) -> Banco {
    let mut cfg = preparar(pool).await;
    cfg.http.proxy_confiable = true;
    let estado = AppState::nuevo(pool.clone(), cfg);
    Banco { app: routes::router(estado.clone()), estado, pool: pool.clone() }
}

impl Banco {
    async fn llamar(
        &self,
        metodo: &str,
        ruta: &str,
        token: Option<&str>,
        cuerpo: Option<Value>,
    ) -> (StatusCode, Value) {
        let (s, _, v) = self.llamar_con_cabeceras(metodo, ruta, token, cuerpo).await;
        (s, v)
    }

    async fn llamar_con_cabeceras(
        &self,
        metodo: &str,
        ruta: &str,
        token: Option<&str>,
        cuerpo: Option<Value>,
    ) -> (StatusCode, axum::http::HeaderMap, Value) {
        let mut req = Request::builder()
            .method(metodo)
            .uri(ruta)
            .header("user-agent", MAC)
            .header("x-forwarded-for", IP)
            .extension(desde_proxy());
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let body = match cuerpo {
            Some(v) => {
                req = req.header("content-type", "application/json");
                Body::from(v.to_string())
            }
            None => Body::empty(),
        };
        let resp = self.app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
        let status = resp.status();
        let cabeceras = resp.headers().clone();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, cabeceras, if bytes.is_empty() { Value::Null } else { serde_json::from_slice(&bytes).unwrap() })
    }

    /// Un cliente con KYC y una sesión sin la ventana abierta.
    async fn cliente(&self, nombre: &str) -> (Uuid, String) {
        let r = cliente(&self.pool, &self.estado.config, nombre).await;
        (r.cliente.id, token_de(&self.estado, r.cliente.id, RolUsuario::Cliente, false).await)
    }

    async fn step_up(&self, token: &str, cuerpo: Value) -> (StatusCode, Value) {
        self.llamar("POST", "/api/v1/auth/step-up", Some(token), Some(cuerpo)).await
    }

    /// Verificación reforzada con una llave: pide las opciones y firma.
    async fn step_up_con_llave(&self, token: &str, llave: &mut Llave) -> (StatusCode, Value) {
        let (s, ceremonia) = self.llamar("POST", "/api/v1/auth/step-up/passkey", Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{ceremonia}");
        let credencial = llave.obtener(&ceremonia["options"], ORIGEN);
        self.step_up(token, json!({"passkey": {"ceremony_id": ceremonia["ceremony_id"], "credential": credencial}}))
            .await
    }

    /// Abre el registro de una llave; la primera, con el código del correo.
    async fn abrir_registro(&self, token: &str) -> (StatusCode, Value) {
        let (_, v) = self.llamar("POST", "/api/v1/auth/mfa/email-code", Some(token), None).await;
        let prueba =
            (v["required"] == true).then(|| json!({ "email_token": v["email_token"], "email_code": v["demo_code"] }));
        self.llamar("POST", "/api/v1/auth/passkeys/register/start", Some(token), prueba).await
    }

    /// Registra `llave` con el nombre dado (la sesión ya tiene su ventana).
    async fn registrar(&self, token: &str, llave: &mut Llave, nombre: &str) -> (StatusCode, Value) {
        let (s, ceremonia) = self.abrir_registro(token).await;
        if s != StatusCode::OK {
            return (s, ceremonia);
        }
        let credencial = llave.crear(&ceremonia["options"], ORIGEN);
        self.llamar(
            "POST",
            "/api/v1/auth/passkeys/register/finish",
            Some(token),
            Some(json!({"ceremony_id": ceremonia["ceremony_id"], "name": nombre, "credential": credencial})),
        )
        .await
    }

    /// Inicio de sesión con `llave` desde `origen`.
    async fn entrar_con(&self, llave: &mut Llave, origen: &str) -> (StatusCode, Value) {
        let (s, ceremonia) = self.llamar("POST", "/api/v1/auth/passkeys/login/start", None, Some(json!({}))).await;
        assert_eq!(s, StatusCode::OK, "{ceremonia}");
        let credencial = llave.obtener(&ceremonia["options"], origen);
        self.llamar(
            "POST",
            "/api/v1/auth/passkeys/login/finish",
            None,
            Some(json!({"ceremony_id": ceremonia["ceremony_id"], "credential": credencial})),
        )
        .await
    }

    async fn metodos(&self, token: &str) -> Value {
        let (s, v) = self.llamar("GET", "/api/v1/auth/step-up", Some(token), None).await;
        assert_eq!(s, StatusCode::OK, "{v}");
        v["metodos"].clone()
    }

    async fn eventos(&self, cliente_id: Uuid) -> Vec<String> {
        sqlx::query_scalar("SELECT evento FROM kyc.eventos_autenticacion WHERE cliente_id = $1 ORDER BY id")
            .bind(cliente_id)
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }

    async fn intentos_fallidos(&self, cliente_id: Uuid) -> i32 {
        sqlx::query_scalar("SELECT intentos_fallidos FROM kyc.credenciales WHERE cliente_id = $1")
            .bind(cliente_id)
            .fetch_one(&self.pool)
            .await
            .unwrap()
    }
}

// -----------------------------------------------------------------------------
// Registro, lista y revocación
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn registra_una_llave_con_la_ventana_abierta_y_la_lista(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let mut llave = Llave::es256();

    // Sin la ventana de verificación reforzada, no.
    let (s, v) = b.registrar(&token, &mut llave, "MacBook").await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::FORBIDDEN, Some("STEP_UP_REQUERIDO")), "{v}");

    verificar_de_nuevo(&b.app, &token).await;
    let (s, ceremonia) = b.abrir_registro(&token).await;
    assert_eq!(s, StatusCode::OK, "{ceremonia}");
    let opciones = &ceremonia["options"];
    assert_eq!(opciones["rp"], json!({"id": "localhost", "name": "Synthetic Capital"}));
    assert_eq!(opciones["user"]["name"], "ana@example.mx");
    assert_eq!(de_b64(opciones["user"]["id"].as_str().unwrap()).len(), 32, "un identificador aleatorio");
    assert_ne!(opciones["user"]["id"], json!(b64(ana.as_bytes())), "nunca el id del cliente");
    assert_eq!(opciones["excludeCredentials"], json!([]));
    assert_eq!(opciones["authenticatorSelection"]["userVerification"], "required");
    assert_eq!(opciones["authenticatorSelection"]["residentKey"], "required");
    assert_eq!(opciones["attestation"], "none");

    let credencial = llave.crear(opciones, ORIGEN);
    let fin = json!({"ceremony_id": ceremonia["ceremony_id"], "name": "  MacBook de Ana ", "credential": credencial});
    let (s, v) = b.llamar("POST", "/api/v1/auth/passkeys/register/finish", Some(&token), Some(fin.clone())).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(v["name"], "MacBook de Ana");
    assert_eq!(v["transports"], json!(["internal", "hybrid"]));
    assert_eq!((v["synced"].as_bool(), v["uses"].as_i64()), (Some(true), Some(0)));
    assert_eq!(v["registered_from"], "Chrome on macOS");
    assert!(v["last_used_at"].is_null());

    // La misma respuesta otra vez: el desafío ya se gastó.
    let (s, v) = b.llamar("POST", "/api/v1/auth/passkeys/register/finish", Some(&token), Some(fin)).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("PASSKEY_DESAFIO_VENCIDO")));

    // La lista, y la llave excluida del siguiente registro.
    let (s, lista) = b.llamar("GET", "/api/v1/auth/passkeys", Some(&token), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(lista["max"], 10);
    assert_eq!(lista["passkeys"].as_array().unwrap().len(), 1, "{lista}");
    let (_, ceremonia) = b.abrir_registro(&token).await;
    assert_eq!(ceremonia["options"]["excludeCredentials"][0]["id"], json!(b64(&llave.credencial)));
    assert_eq!(ceremonia["options"]["user"]["id"], json!(b64(llave.identificador.as_deref().unwrap())), "el mismo");

    // El mismo autenticador no la registra dos veces.
    let (s, v) = b.registrar(&token, &mut llave, "Otra vez").await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::CONFLICT, Some("PASSKEY_YA_REGISTRADA")), "{v}");
    // Un nombre en blanco o larguísimo, no.
    for nombre in ["   ", &"x".repeat(61)] {
        let (s, v) = b.registrar(&token, &mut Llave::ed25519(), nombre).await;
        assert_eq!(s, StatusCode::BAD_REQUEST, "{v}");
    }
    // Una EdDSA, sí.
    let (s, v) = b.registrar(&token, &mut Llave::ed25519(), "YubiKey").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    // Una respuesta desde otro origen, no (y gasta su desafío).
    let (_, ceremonia) = b.abrir_registro(&token).await;
    let ajena = Llave::es256().crear(&ceremonia["options"], "https://evil.example");
    let (s, v) = b
        .llamar(
            "POST",
            "/api/v1/auth/passkeys/register/finish",
            Some(&token),
            Some(json!({"ceremony_id": ceremonia["ceremony_id"], "name": "Phishing", "credential": ajena})),
        )
        .await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("PASSKEY_INVALIDA")));

    let eventos = b.eventos(ana).await;
    assert_eq!(eventos.iter().filter(|e| *e == "PASSKEY_REGISTRADA").count(), 2, "{eventos:?}");
    // La bitácora que ve el cliente las nombra; con la sesión, la IP y el dispositivo.
    let (_, bitacora) = b.llamar("GET", "/api/v1/auth/security/events", Some(&token), None).await;
    let registrada =
        bitacora["eventos"].as_array().unwrap().iter().find(|e| e["evento"] == "PASSKEY_REGISTRADA").unwrap();
    assert_eq!((registrada["ip"].as_str(), registrada["sesion_actual"].as_bool()), (Some(IP), Some(true)));
    assert_eq!(registrada["detalle"], "2");

    // Revocar pide la ventana; ya revocada, 404; ajena, 404.
    let id = lista["passkeys"][0]["passkey_id"].as_str().unwrap().to_owned();
    let (_, token_2) = (ana, token_de(&b.estado, ana, RolUsuario::Cliente, false).await);
    let (s, _) = b.llamar("POST", &format!("/api/v1/auth/passkeys/{id}/revoke"), Some(&token_2), None).await;
    assert_eq!(s, StatusCode::FORBIDDEN);
    let (beto, token_beto) = b.cliente("Beto").await;
    verificar_de_nuevo(&b.app, &token_beto).await;
    let (s, _) = b.llamar("POST", &format!("/api/v1/auth/passkeys/{id}/revoke"), Some(&token_beto), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND, "la llave de Ana no es de Beto");
    let (s, v) = b.llamar("POST", &format!("/api/v1/auth/passkeys/{id}/revoke"), Some(&token), None).await;
    assert_eq!(s, StatusCode::NO_CONTENT, "{v}");
    let (s, _) = b.llamar("POST", &format!("/api/v1/auth/passkeys/{id}/revoke"), Some(&token), None).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    let (_, lista) = b.llamar("GET", "/api/v1/auth/passkeys", Some(&token), None).await;
    assert_eq!(lista["passkeys"].as_array().unwrap().len(), 1, "{lista}");
    assert!(b.eventos(ana).await.contains(&"PASSKEY_REVOCADA".to_owned()));
    assert!(b.eventos(beto).await.iter().all(|e| !e.starts_with("PASSKEY")));
}

/// La primera llave decide quién confirma después cada retiro: pide el código
/// del correo, además de la contraseña (riesgo 3). La segunda ya no.
#[sqlx::test(migrations = "../migrations")]
async fn la_primera_llave_pide_el_codigo_del_correo(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let start = "/api/v1/auth/passkeys/register/start";
    verificar_de_nuevo(&b.app, &token).await;
    let (s, v) = b.llamar("POST", start, Some(&token), None).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::FORBIDDEN, Some("CODIGO_CORREO_REQUERIDO")), "{v}");
    let mala = json!({ "email_token": "x", "email_code": "0000-0000" });
    let (s, v) = b.llamar("POST", start, Some(&token), Some(mala)).await;
    assert_eq!(v["error"]["codigo"], "CODIGO_CORREO_INVALIDO", "{s} {v}");
    assert_eq!(b.registrar(&token, &mut Llave::es256(), "Mac").await.0, StatusCode::CREATED);
    let (s, v) = b.llamar("POST", "/api/v1/auth/mfa/email-code", Some(&token), None).await;
    assert_eq!((s, &v), (StatusCode::OK, &json!({ "required": false })));
    let (s, v) = b.llamar("POST", start, Some(&token), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(b.estado.correo.cuantos_para("ana@example.mx"), 1);
    assert!(b.eventos(ana).await.contains(&"PASSKEY_REGISTRADA".to_owned()));
}

/// Con una llave registrada, la contraseña no abre ningún camino (riesgo 35):
/// ni inscribir un TOTP propio con que verificar después, ni cambiar la
/// contraseña, ni una ventana que otra sesión abrió con ella.
#[sqlx::test(migrations = "../migrations")]
async fn con_una_llave_la_contrasena_no_abre_otro_camino(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let intruso = token_de(&b.estado, ana, RolUsuario::Cliente, false).await;
    verificar_de_nuevo(&b.app, &intruso).await;
    verificar_de_nuevo(&b.app, &token).await;
    let mut llave = Llave::es256();
    assert_eq!(b.registrar(&token, &mut llave, "Mac").await.0, StatusCode::CREATED);

    // La ventana que la otra sesión abrió con la contraseña se cerró; la propia sigue.
    let (_, v) = b.llamar("GET", "/api/v1/auth/step-up", Some(&intruso), None).await;
    assert!(v["valido_hasta"].is_null() && v["metodos"] == json!(["PASSKEY"]), "{v}");
    let (_, v) = b.llamar("GET", "/api/v1/auth/step-up", Some(&token), None).await;
    assert!(!v["valido_hasta"].is_null(), "{v}");
    let cambio = json!({ "password_actual": PASSWORD_CLIENTE, "password_nueva": "otra-contraseña-456" });
    for (ruta, cuerpo) in [
        ("/api/v1/auth/mfa/email-code", None),
        ("/api/v1/auth/mfa/setup", None),
        ("/api/v1/auth/password/change", Some(cambio.clone())),
        ("/api/v1/auth/recovery-codes/generate", None),
        ("/api/v1/auth/passkeys/register/start", None),
    ] {
        let (s, v) = b.llamar("POST", ruta, Some(&intruso), cuerpo).await;
        assert_eq!(
            (s, v["error"]["codigo"].as_str()),
            (StatusCode::FORBIDDEN, Some("STEP_UP_REQUERIDO")),
            "{ruta}: {v}"
        );
    }
    let (s, v) = b.step_up(&intruso, json!({ "password": PASSWORD_CLIENTE })).await;
    assert_eq!(v["error"]["codigo"], "PASSKEY_REQUERIDA", "{s} {v}");
    assert_eq!(b.intentos_fallidos(ana).await, 0);

    // Con la llave, sí: activa el TOTP sin otro código, y cambia la contraseña.
    assert_eq!(b.step_up_con_llave(&intruso, &mut llave).await.0, StatusCode::OK);
    let (s, v) = b.llamar("POST", "/api/v1/auth/password/change", Some(&intruso), Some(cambio)).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let (s, v) = b.llamar("POST", "/api/v1/auth/mfa/setup", Some(&intruso), None).await;
    assert_eq!(s, StatusCode::OK, "{v}");
}

/// Sin correo ni sesión, una respuesta que no dice de quién es la llave no entra.
#[sqlx::test(migrations = "../migrations")]
async fn un_inicio_sin_user_handle_se_rechaza(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    verificar_de_nuevo(&b.app, &token).await;
    let mut llave = Llave::es256();
    assert_eq!(b.registrar(&token, &mut llave, "Mac").await.0, StatusCode::CREATED);
    let identificador = llave.identificador.take();
    let (s, v) = b.entrar_con(&mut llave, ORIGEN).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNAUTHORIZED, Some("PASSKEY_RECHAZADA")), "{v}");
    assert!(b.eventos(ana).await.contains(&"PASSKEY_RECHAZADA".to_owned()));
    llave.identificador = identificador;
    assert_eq!(b.entrar_con(&mut llave, ORIGEN).await.0, StatusCode::OK);
}

#[sqlx::test(migrations = "../migrations")]
async fn el_personal_no_tiene_codigos_ni_llaves_sin_modelos_autorizados(pool: PgPool) {
    let b = banco(&pool).await;
    let (id, _) = auditor(&pool, "Ana").await;
    activar_mfa(&b.estado, id).await;
    let token = token_de(&b.estado, id, RolUsuario::Auditor, true).await;
    // Ninguna llave, y ningún modelo que registrar (0040).
    abrir_ventana(&pool, &b.estado, &token).await;
    for ruta in ["/api/v1/auth/passkeys/register/start", "/api/v1/auth/step-up/passkey"] {
        let (s, v) = b.llamar("POST", ruta, Some(&token), None).await;
        assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "{ruta}: {v}");
    }
    for (metodo, ruta) in [("GET", "/api/v1/auth/recovery-codes"), ("POST", "/api/v1/auth/recovery-codes/generate")] {
        let (s, v) = b.llamar(metodo, ruta, Some(&token), None).await;
        assert_eq!(s, StatusCode::FORBIDDEN, "{ruta}: {v}");
    }
    // Su verificación reforzada sigue siendo el código TOTP.
    assert_eq!(b.metodos(&token).await, json!(["TOTP"]));
}

// -----------------------------------------------------------------------------
// Inicio de sesión
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn inicia_sesion_con_una_llave_sin_correo_ni_contrasena(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    verificar_de_nuevo(&b.app, &token).await;
    let mut llave = Llave::es256();
    llave.contador = 41;
    let (s, v) = b.registrar(&token, &mut llave, "iPhone").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    let (s, ceremonia) = b.llamar("POST", "/api/v1/auth/passkeys/login/start", None, Some(json!({}))).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(ceremonia["options"]["rpId"], "localhost");
    assert_eq!(ceremonia["options"]["allowCredentials"], json!([]), "sin decir de quién");
    assert_eq!(ceremonia["options"]["userVerification"], "required");
    let credencial = llave.obtener(&ceremonia["options"], ORIGEN);
    let fin = json!({"ceremony_id": ceremonia["ceremony_id"], "credential": credencial});
    let (s, sesion) = b.llamar("POST", "/api/v1/auth/passkeys/login/finish", None, Some(fin.clone())).await;
    assert_eq!(s, StatusCode::OK, "{sesion}");
    assert_eq!((sesion["estado"].as_str(), sesion["rol"].as_str()), (Some("OK"), Some("CLIENTE")));
    let token_llave = sesion["token"].as_str().unwrap();
    let (s, yo) = b.llamar("GET", "/api/v1/yo", Some(token_llave), None).await;
    assert_eq!((s, yo["email"].as_str()), (StatusCode::OK, Some("ana@example.mx")));
    // Una sesión normal, con el segundo factor verificado; su evento.
    let mfa: bool = sqlx::query_scalar("SELECT mfa FROM kyc.sesiones WHERE id = $1")
        .bind(Uuid::parse_str(sesion["sesion_id"].as_str().unwrap()).unwrap())
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(mfa);
    assert_eq!(b.eventos(ana).await.last().map(String::as_str), Some("INICIO_SESION_PASSKEY"));
    let (_, lista) = b.llamar("GET", "/api/v1/auth/passkeys", Some(token_llave), None).await;
    assert_eq!(lista["passkeys"][0]["uses"], 1);
    assert!(lista["passkeys"][0]["last_used_at"].is_string());
    let contador: i64 = sqlx::query_scalar("SELECT contador FROM kyc.credenciales_webauthn WHERE cliente_id = $1")
        .bind(ana)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(contador, 42);

    // La misma respuesta otra vez, no.
    let (s, v) = b.llamar("POST", "/api/v1/auth/passkeys/login/finish", None, Some(fin)).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("PASSKEY_DESAFIO_VENCIDO")));

    // Una copia de la llave (su contador no avanza): rechazada y registrada.
    let (s, ceremonia) = b.llamar("POST", "/api/v1/auth/passkeys/login/start", None, Some(json!({}))).await;
    assert_eq!(s, StatusCode::OK);
    let copia = llave.firmar(&ceremonia["options"], ORIGEN);
    let (s, v) = b
        .llamar(
            "POST",
            "/api/v1/auth/passkeys/login/finish",
            None,
            Some(json!({"ceremony_id": ceremonia["ceremony_id"], "credential": copia})),
        )
        .await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNAUTHORIZED, Some("PASSKEY_RECHAZADA")), "{v}");
    assert_eq!(b.eventos(ana).await.last().map(String::as_str), Some("PASSKEY_RECHAZADA"));
    // ...sin contar en el cupo de intentos: una llave no se adivina.
    assert_eq!(b.intentos_fallidos(ana).await, 0);

    // Una firma de otra clave, otro origen o una llave desconocida: lo mismo.
    let mut impostora = llave.impostora();
    let (s, _) = b.entrar_con(&mut impostora, ORIGEN).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, _) = b.entrar_con(&mut llave, "https://evil.example").await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let (s, v) = b.entrar_con(&mut Llave::es256(), ORIGEN).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNAUTHORIZED, Some("PASSKEY_RECHAZADA")));

    // La llave sigue sirviendo (su contador avanzó de verdad).
    let (s, v) = b.entrar_con(&mut llave, ORIGEN).await;
    assert_eq!(s, StatusCode::OK, "{v}");

    // Una cuenta bloqueada por intentos fallidos no entra.
    sqlx::query("UPDATE kyc.credenciales SET bloqueado_hasta = now() + interval '10 minutes' WHERE cliente_id = $1")
        .bind(ana)
        .execute(&pool)
        .await
        .unwrap();
    let (s, v) = b.entrar_con(&mut llave, ORIGEN).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::LOCKED, Some("BLOQUEADO")), "{v}");
    sqlx::query("UPDATE kyc.credenciales SET bloqueado_hasta = NULL WHERE cliente_id = $1")
        .bind(ana)
        .execute(&pool)
        .await
        .unwrap();

    // Revocada, ya no entra; sin llaves, la contraseña vuelve a ser la verificación reforzada.
    let id = lista["passkeys"][0]["passkey_id"].as_str().unwrap();
    verificar_de_nuevo_con_llave(&b, token_llave, &mut llave).await;
    let (s, _) = b.llamar("POST", &format!("/api/v1/auth/passkeys/{id}/revoke"), Some(token_llave), None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    let (s, _) = b.entrar_con(&mut llave, ORIGEN).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert_eq!(b.metodos(token_llave).await, json!(["CONTRASENA"]));

    // En la lista de personas bloqueadas (con su expediente suspendido), ni
    // una llave válida entra.
    let mut segunda = Llave::ed25519();
    verificar_de_nuevo(&b.app, token_llave).await;
    let (s, v) = b.registrar(token_llave, &mut segunda, "Pixel").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    // El espejo KYC de 0006 pide el expediente RECHAZADO junto con el cliente SUSPENDIDO.
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "BEGIN; \
         UPDATE kyc.kyc_perfiles SET estado_kyc = 'RECHAZADO', motivo_rechazo = 'Lista de Personas Bloqueadas' \
          WHERE cliente_id = '{ana}'; \
         UPDATE kyc.clientes SET en_lista_bloqueadas = TRUE, estatus_kyc = 'SUSPENDIDO' WHERE id = '{ana}'; \
         COMMIT;"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let (s, v) = b.entrar_con(&mut segunda, ORIGEN).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::FORBIDDEN, Some("PROHIBIDO")), "{v}");
}

async fn verificar_de_nuevo_con_llave(b: &Banco, token: &str, llave: &mut Llave) {
    let (s, v) = b.step_up_con_llave(token, llave).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!(v["metodo"], "PASSKEY");
}

#[sqlx::test(migrations = "../migrations")]
async fn con_el_segundo_factor_activo_la_llave_tambien_abre_sesion(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, _) = b.cliente("Ana").await;
    let secreto = activar_mfa(&b.estado, ana).await;
    let token = token_de(&b.estado, ana, RolUsuario::Cliente, true).await;
    let codigo = codigo_totp(&secreto, paso_totp_actual() + 1);
    let (s, v) = b.step_up(&token, json!({"codigo": codigo})).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    let mut llave = Llave::ed25519();
    let (s, v) = b.registrar(&token, &mut llave, "Pixel").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    let (s, sesion) = b.entrar_con(&mut llave, ORIGEN).await;
    assert_eq!(s, StatusCode::OK, "{sesion}");
    // La validación de cada petición la acepta: la sesión verificó el segundo factor.
    let (s, _) = b.llamar("GET", "/api/v1/auth/sessions", sesion["token"].as_str(), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(b.metodos(sesion["token"].as_str().unwrap()).await, json!(["PASSKEY", "TOTP"]));
}

// -----------------------------------------------------------------------------
// Verificación reforzada
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn con_una_llave_la_contrasena_ya_no_basta(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    assert_eq!(b.metodos(&token).await, json!(["CONTRASENA"]));
    verificar_de_nuevo(&b.app, &token).await;
    let mut llave = Llave::es256();
    let (s, v) = b.registrar(&token, &mut llave, "iPhone").await;
    assert_eq!(s, StatusCode::CREATED, "{v}");

    // Otra sesión de Ana: la llave es el método, la contraseña no basta.
    let otra = token_de(&b.estado, ana, RolUsuario::Cliente, false).await;
    let (s, estado) = b.llamar("GET", "/api/v1/auth/step-up", Some(&otra), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!((estado["metodo"].as_str(), estado["metodos"].clone()), (Some("PASSKEY"), json!(["PASSKEY"])));
    let (s, v) = b.step_up(&otra, json!({"password": PASSWORD_CLIENTE})).await;
    assert_eq!(
        (s, v["error"]["codigo"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("PASSKEY_REQUERIDA")),
        "{v}"
    );
    assert_eq!(b.intentos_fallidos(ana).await, 0, "elegir otro método no gasta un intento");
    let (s, v) = b.step_up(&otra, json!({})).await;
    assert_eq!(v["error"]["codigo"], "PASSKEY_REQUERIDA", "{s} {v}");

    // Las opciones permiten solo las llaves de Ana.
    let (s, ceremonia) = b.llamar("POST", "/api/v1/auth/step-up/passkey", Some(&otra), None).await;
    assert_eq!(s, StatusCode::OK, "{ceremonia}");
    assert_eq!(ceremonia["options"]["allowCredentials"][0]["id"], json!(b64(&llave.credencial)));
    // Una firma de otra clave: rechazada, sin contar en el cupo.
    let impostora = llave.impostora();
    let credencial = impostora.firmar(&ceremonia["options"], ORIGEN);
    let (s, v) =
        b.step_up(&otra, json!({"passkey": {"ceremony_id": ceremonia["ceremony_id"], "credential": credencial}})).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::UNPROCESSABLE_ENTITY, Some("PASSKEY_RECHAZADA")));
    assert_eq!(b.intentos_fallidos(ana).await, 0);
    // La de Ana en la sesión de Beto, tampoco.
    let (_, token_beto) = b.cliente("Beto").await;
    let (s, _) = b.llamar("POST", "/api/v1/auth/step-up/passkey", Some(&token_beto), None).await;
    assert_eq!(s, StatusCode::UNPROCESSABLE_ENTITY, "Beto no tiene llaves");

    // Con la llave: la ventana se abre.
    let (s, v) = b.step_up_con_llave(&otra, &mut llave).await;
    assert_eq!(s, StatusCode::OK, "{v}");
    assert_eq!((v["metodo"].as_str(), v["segundos"].as_i64()), (Some("PASSKEY"), Some(300)));
    let eventos = b.eventos(ana).await;
    assert_eq!(&eventos[eventos.len() - 2..], ["PASSKEY_RECHAZADA", "STEP_UP_VERIFICADO"], "{eventos:?}");

    // Dos métodos a la vez, no.
    let (s, _) = b.step_up(&otra, json!({"password": PASSWORD_CLIENTE, "codigo_recuperacion": "x"})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Revocada la única llave, vuelve la contraseña (los códigos respaldan un factor fuerte).
    let (s, v) = b.llamar("POST", "/api/v1/auth/recovery-codes/generate", Some(&otra), None).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(b.metodos(&otra).await, json!(["PASSKEY", "CODIGO_RECUPERACION"]));
    let (_, lista) = b.llamar("GET", "/api/v1/auth/passkeys", Some(&otra), None).await;
    let id = lista["passkeys"][0]["passkey_id"].as_str().unwrap();
    let (s, _) = b.llamar("POST", &format!("/api/v1/auth/passkeys/{id}/revoke"), Some(&otra), None).await;
    assert_eq!(s, StatusCode::NO_CONTENT);
    assert_eq!(b.metodos(&otra).await, json!(["CONTRASENA"]));
}

// -----------------------------------------------------------------------------
// Códigos de recuperación
// -----------------------------------------------------------------------------

#[sqlx::test(migrations = "../migrations")]
async fn los_codigos_de_recuperacion_se_muestran_una_vez_y_sirven_una_vez(pool: PgPool) {
    let b = banco(&pool).await;
    let (ana, token) = b.cliente("Ana").await;
    let (s, v) = b.llamar("GET", "/api/v1/auth/recovery-codes", Some(&token), None).await;
    assert_eq!((s, v), (StatusCode::OK, json!({"total": 8, "remaining": 0, "generated_at": null})));
    let (s, v) = b.llamar("POST", "/api/v1/auth/recovery-codes/generate", Some(&token), None).await;
    assert_eq!((s, v["error"]["codigo"].as_str()), (StatusCode::FORBIDDEN, Some("STEP_UP_REQUERIDO")));

    verificar_de_nuevo(&b.app, &token).await;
    assert_eq!(b.registrar(&token, &mut Llave::es256(), "Mac").await.0, StatusCode::CREATED);
    let (s, cabeceras, primeros) =
        b.llamar_con_cabeceras("POST", "/api/v1/auth/recovery-codes/generate", Some(&token), None).await;
    assert_eq!(s, StatusCode::CREATED, "{primeros}");
    assert_eq!(cabeceras.get("cache-control").and_then(|v| v.to_str().ok()), Some("no-store"));
    let codigos: Vec<String> =
        primeros["codes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().to_owned()).collect();
    assert_eq!(codigos.len(), 8);
    let formato = |c: &str| {
        c.len() == 19
            && c.split('-').count() == 4
            && c.split('-').all(|g| g.len() == 4 && g.bytes().all(|x| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&x)))
    };
    assert!(codigos.iter().all(|c| formato(c)), "{codigos:?}");
    assert_eq!(codigos.iter().collect::<std::collections::HashSet<_>>().len(), 8);
    let (_, estado) = b.llamar("GET", "/api/v1/auth/recovery-codes", Some(&token), None).await;
    assert_eq!(
        (estado["remaining"].as_i64(), estado["generated_at"].clone()),
        (Some(8), primeros["generated_at"].clone())
    );
    // La base de datos no los guarda: solo su hash.
    let guardado: bool = sqlx::query_scalar(
        "SELECT bool_or(position(convert_to($2, 'UTF8') IN hash) > 0) FROM kyc.codigos_recuperacion WHERE cliente_id = $1",
    )
    .bind(ana)
    .bind(codigos[0].replace('-', ""))
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!guardado);
    assert!(b.eventos(ana).await.contains(&"CODIGOS_RECUPERACION_GENERADOS".to_owned()));

    // Otra generación: los primeros dejan de valer.
    let (s, segundos) = b.llamar("POST", "/api/v1/auth/recovery-codes/generate", Some(&token), None).await;
    assert_eq!(s, StatusCode::CREATED);
    let nuevos: Vec<String> =
        segundos["codes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().to_owned()).collect();
    assert!(nuevos.iter().all(|c| !codigos.contains(c)));

    // Con el segundo factor activo, sirven en el segundo paso del inicio de sesión.
    let secreto = activar_mfa(&b.estado, ana).await;
    let entrar = || async {
        let (s, v) = b
            .llamar(
                "POST",
                "/api/v1/auth/login",
                None,
                Some(json!({"email": "ana@example.mx", "password": PASSWORD_CLIENTE})),
            )
            .await;
        assert_eq!((s, v["estado"].as_str()), (StatusCode::OK, Some("2FA_REQUIRED")), "{v}");
        v["token_mfa"].as_str().unwrap().to_owned()
    };
    let token_mfa = entrar().await;
    let (s, v) = b
        .llamar(
            "POST",
            "/api/v1/auth/verify-mfa",
            None,
            Some(json!({"token_mfa": token_mfa, "codigo_recuperacion": codigos[0]})),
        )
        .await;
    assert_eq!(
        (s, v["error"]["codigo"].as_str()),
        (StatusCode::UNAUTHORIZED, Some("CODIGO_RECUPERACION_INVALIDO")),
        "reemplazado"
    );
    // La contraseña contó su intento hasta el segundo paso (2FA_REQUIRED); el código, otro.
    assert_eq!(b.intentos_fallidos(ana).await, 2, "cuenta en el cupo");
    assert_eq!(b.eventos(ana).await.last().map(String::as_str), Some("CODIGO_RECUPERACION_RECHAZADO"));

    // Tecleado en minúsculas y sin guiones, sirve.
    let tecleado = nuevos[2].replace('-', " ").to_lowercase();
    let (s, sesion) = b
        .llamar(
            "POST",
            "/api/v1/auth/verify-mfa",
            None,
            Some(json!({"token_mfa": token_mfa, "codigo_recuperacion": tecleado})),
        )
        .await;
    assert_eq!((s, sesion["estado"].as_str()), (StatusCode::OK, Some("OK")), "{sesion}");
    assert_eq!(b.intentos_fallidos(ana).await, 0);
    let token_nuevo = sesion["token"].as_str().unwrap();
    let (_, estado) = b.llamar("GET", "/api/v1/auth/recovery-codes", Some(token_nuevo), None).await;
    assert_eq!(estado["remaining"], 7);
    let eventos = b.eventos(ana).await;
    assert_eq!(&eventos[eventos.len() - 2..], ["INICIO_SESION", "CODIGO_RECUPERACION_USADO"], "{eventos:?}");
    let usado_en_la_sesion: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM kyc.codigos_recuperacion WHERE cliente_id = $1 AND usado_sesion_id = $2)",
    )
    .bind(ana)
    .bind(Uuid::parse_str(sesion["sesion_id"].as_str().unwrap()).unwrap())
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(usado_en_la_sesion);

    // El mismo código no sirve dos veces; los dos campos a la vez, tampoco.
    let token_mfa = entrar().await;
    let (s, _) = b
        .llamar(
            "POST",
            "/api/v1/auth/verify-mfa",
            None,
            Some(json!({"token_mfa": token_mfa, "codigo_recuperacion": nuevos[2]})),
        )
        .await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    let codigo = codigo_totp(&secreto, paso_totp_actual());
    let (s, _) = b
        .llamar(
            "POST",
            "/api/v1/auth/verify-mfa",
            None,
            Some(json!({"token_mfa": token_mfa, "codigo": codigo, "codigo_recuperacion": nuevos[3]})),
        )
        .await;
    assert_eq!(s, StatusCode::BAD_REQUEST);

    // Y en la verificación reforzada, de respaldo del TOTP.
    assert_eq!(b.metodos(token_nuevo).await, json!(["PASSKEY", "TOTP", "CODIGO_RECUPERACION"]));
    let (s, v) = b.step_up(token_nuevo, json!({"codigo_recuperacion": nuevos[3]})).await;
    assert_eq!((s, v["metodo"].as_str()), (StatusCode::OK, Some("CODIGO_RECUPERACION")), "{v}");
    let (s, v) = b.step_up(token_nuevo, json!({"codigo_recuperacion": nuevos[3]})).await;
    assert_eq!(
        (s, v["error"]["codigo"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("CODIGO_RECUPERACION_INVALIDO"))
    );
    assert_eq!(v["error"]["intentos_restantes"], 4, "{v}");
    let (s, v) = b.step_up(token_nuevo, json!({"codigo_recuperacion": "no es un código"})).await;
    assert_eq!(s, StatusCode::BAD_REQUEST, "un formato inválido no gasta un intento: {v}");
    assert_eq!(b.intentos_fallidos(ana).await, 1);
    let (_, estado) = b.llamar("GET", "/api/v1/auth/recovery-codes", Some(token_nuevo), None).await;
    assert_eq!(estado["remaining"], 6);
}

/// Riesgo 48: quien solo tiene la contraseña no guarda hoy unos códigos con que
/// pasar el segundo factor que su dueño active mañana.
#[sqlx::test(migrations = "../migrations")]
async fn sin_un_factor_fuerte_no_hay_codigos_y_los_viejos_se_retiran_al_inscribirlo(pool: PgPool) {
    let b = banco(&pool).await;
    for (nombre, con_llave) in [("Ana", true), ("Beto", false)] {
        let (id, token) = b.cliente(nombre).await;
        verificar_de_nuevo(&b.app, &token).await;
        let (s, v) = b.llamar("POST", "/api/v1/auth/recovery-codes/generate", Some(&token), None).await;
        assert_eq!(
            (s, v["error"]["codigo"].as_str()),
            (StatusCode::UNPROCESSABLE_ENTITY, Some("SIN_FACTOR_FUERTE")),
            "{v}"
        );
        // Los que dejó generar la versión anterior: con la contraseña, en una sesión con su ventana.
        let lote = "WITH l AS (INSERT INTO kyc.lotes_recuperacion (cliente_id, sesion_id, dispositivo) \
                      SELECT cliente_id, id, 'Prueba' FROM kyc.sesiones WHERE cliente_id = $1 AND step_up_valido_hasta > now() \
                      RETURNING id, cliente_id) \
                    INSERT INTO kyc.codigos_recuperacion (lote_id, cliente_id, hash) \
                      SELECT l.id, l.cliente_id, sha256(convert_to(n::text, 'UTF8')) FROM l, generate_series(1, 8) n";
        assert_eq!(sqlx::query(lote).bind(id).execute(&pool).await.unwrap().rows_affected(), 8);
        assert_eq!(b.metodos(&token).await, json!(["CONTRASENA"]), "sin factor fuerte no reemplazan a la contraseña");
        let vigentes = "SELECT count(*) FROM kyc.lotes_recuperacion WHERE cliente_id = $1 AND reemplazado_en IS NULL";
        assert_eq!(sqlx::query_scalar::<_, i64>(vigentes).bind(id).fetch_one(&pool).await.unwrap(), 1);
        if con_llave {
            assert_eq!(b.registrar(&token, &mut Llave::es256(), "Mac").await.0, StatusCode::CREATED);
            assert_eq!(b.metodos(&token).await, json!(["PASSKEY"]));
        } else {
            activar_mfa(&b.estado, id).await;
            let nueva = token_de(&b.estado, id, RolUsuario::Cliente, true).await;
            assert_eq!(b.metodos(&nueva).await, json!(["TOTP"]));
        }
        assert_eq!(sqlx::query_scalar::<_, i64>(vigentes).bind(id).fetch_one(&pool).await.unwrap(), 0);
    }
}

// -----------------------------------------------------------------------------
// El personal (0040, riesgos 2 y 47)
// -----------------------------------------------------------------------------

/// Un operador registra solo una llave atestada de un modelo autorizado; le sirve de segundo
/// paso y de verificación reforzada, nunca para entrar sin contraseña; y retirar el modelo la apaga.
#[sqlx::test(migrations = "../migrations")]
async fn el_personal_usa_solo_llaves_de_modelos_autorizados(pool: PgPool) {
    const MODELO: [u8; 16] = [0x11; 16];
    let (fabricante, otro) = (Fabricante::nuevo(), Fabricante::nuevo());
    let mut cfg = preparar(&pool).await;
    cfg.http.proxy_confiable = true;
    let pem = fabricante.pem() + &otro.pem();
    cfg.webauthn.raices = synthetic_capital::auth::atestacion::leer_raices(pem.as_bytes()).unwrap();
    let estado = AppState::nuevo(pool.clone(), cfg);
    let b = Banco { app: routes::router(estado.clone()), estado, pool: pool.clone() };
    operador_en_servicio(&pool, "olga@operaciones.mx", "operador-de-pruebas-123").await;
    let olga: Uuid = sqlx::query_scalar("SELECT id FROM kyc.clientes WHERE email = 'olga@operaciones.mx'")
        .fetch_one(&pool)
        .await
        .unwrap();
    activar_mfa(&b.estado, olga).await;
    let token = token_de(&b.estado, olga, RolUsuario::Operador, true).await;
    abrir_ventana(&pool, &b.estado, &token).await;
    let codigo = |v: &Value| v["error"]["codigo"].as_str().unwrap_or("").to_owned();

    // Sin modelos autorizados, el personal sigue solo con su TOTP.
    let (_, lista) = b.llamar("GET", "/api/v1/auth/passkeys", Some(&token), None).await;
    assert_eq!((&lista["passkeys"], &lista["approved_models"]), (&json!([]), &json!([])));
    let (s, v) = b.abrir_registro(&token).await;
    assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "PASSKEY_PERSONAL_NO_DISPONIBLE".into()));

    // La lista la escribe el dueño del esquema.
    sqlx::query(
        "INSERT INTO kyc.autenticadores_permitidos (aaguid, nombre, raiz_sha256, autorizado_por) \
         VALUES ($1, 'Modelo de prueba', $2, 'pruebas')",
    )
    .bind(Uuid::from_bytes(MODELO))
    .bind(&fabricante.sha256()[..])
    .execute(&pool)
    .await
    .unwrap();
    let e = como(&pool, synthetic_capital::db::Rol::Auth, "DELETE FROM kyc.autenticadores_permitidos").await;
    assert!(e.unwrap_err().contains("permission denied"));

    let terminar = async |crear: &mut dyn FnMut(&Value) -> Value| {
        let (s, c) = b.abrir_registro(&token).await;
        assert_eq!(s, StatusCode::OK, "{c}");
        assert_eq!(c["options"]["attestation"], json!("direct"));
        let cuerpo =
            json!({ "ceremony_id": c["ceremony_id"], "name": "Llave de Olga", "credential": crear(&c["options"]) });
        b.llamar("POST", "/api/v1/auth/passkeys/register/finish", Some(&token), Some(cuerpo)).await
    };
    // Sin atestación, de otro fabricante conocido, de un modelo que no está o que no es el del certificado.
    let mut llave = Llave::es256();
    for (modelo, f, en_certificado) in [
        ([0; 16], None, MODELO),
        (MODELO, Some(&otro), MODELO),
        ([0x22; 16], Some(&fabricante), [0x22; 16]),
        (MODELO, Some(&fabricante), [0x22; 16]),
    ] {
        llave.aaguid = modelo;
        let (s, v) = terminar(&mut |o| match f {
            Some(f) => llave.crear_atestada(o, f, en_certificado),
            None => llave.crear(o, ORIGEN),
        })
        .await;
        assert_eq!((s, codigo(&v)), (StatusCode::UNPROCESSABLE_ENTITY, "PASSKEY_MODELO_NO_PERMITIDO".into()));
    }
    // La base de datos lo repite: ni con SQL entra una sin atestar.
    let sesion = sesion_de(&token);
    let directo = format!(
        "INSERT INTO kyc.credenciales_webauthn (cliente_id, credencial, clave_publica, algoritmo, nombre, aaguid, \
                respaldo_elegible, respaldada, sesion_id, dispositivo) \
         VALUES ('{olga}', decode(repeat('ab', 32), 'hex'), decode(repeat('cd', 77), 'hex'), -7, 'X', \
                 '{}', false, false, '{sesion}', 'X')",
        Uuid::from_bytes(MODELO)
    );
    let e = como(&pool, synthetic_capital::db::Rol::Auth, &directo).await.unwrap_err();
    assert!(e.contains("SC_PASSKEY_PERSONAL"), "{e}");

    llave.aaguid = MODELO;
    let (s, v) = terminar(&mut |o| llave.crear_atestada(o, &fabricante, MODELO)).await;
    assert_eq!(s, StatusCode::CREATED, "{v}");
    assert_eq!(b.metodos(&token).await, json!(["PASSKEY", "TOTP"]));
    assert_eq!(b.step_up_con_llave(&token, &mut llave).await.0, StatusCode::OK);
    // Sin contraseña no entra: es su segundo paso.
    assert_eq!(b.entrar_con(&mut llave, ORIGEN).await.0, StatusCode::UNAUTHORIZED);
    let entrar = async || {
        let credenciales = json!({ "email": "olga@operaciones.mx", "password": "operador-de-pruebas-123" });
        b.llamar("POST", "/api/v1/auth/login", None, Some(credenciales)).await.1
    };
    let v = entrar().await;
    assert_eq!((&v["estado"], &v["passkey"]), (&json!("2FA_REQUIRED"), &json!(true)), "{v}");
    let token_mfa = v["token_mfa"].clone();
    let (s, c) = b.llamar("POST", "/api/v1/auth/mfa/passkey", None, Some(json!({ "token_mfa": token_mfa }))).await;
    assert_eq!(s, StatusCode::OK, "{c}");
    let presentar = |credencial: Value| json!({ "token_mfa": token_mfa, "passkey": { "ceremony_id": c["ceremony_id"], "credential": credencial } });
    let buena = presentar(llave.obtener(&c["options"], ORIGEN));
    let (s, v) = b.llamar("POST", "/api/v1/auth/verify-mfa", None, Some(buena.clone())).await;
    assert_eq!((s, &v["estado"]), (StatusCode::OK, &json!("OK")), "{v}");
    let nueva = v["token"].as_str().unwrap().to_owned();
    assert_eq!(b.llamar("GET", "/api/v1/operaciones/notas", Some(&nueva), None).await.0, StatusCode::OK);
    // El desafío sirve una vez, y desde un sitio falso no vale.
    assert_ne!(b.llamar("POST", "/api/v1/auth/verify-mfa", None, Some(buena)).await.0, StatusCode::OK);
    let (_, c) = b.llamar("POST", "/api/v1/auth/mfa/passkey", None, Some(json!({ "token_mfa": token_mfa }))).await;
    let falsa = json!({ "token_mfa": token_mfa,
                        "passkey": { "ceremony_id": c["ceremony_id"], "credential": llave.obtener(&c["options"], "https://evil.example") } });
    assert_eq!(b.llamar("POST", "/api/v1/auth/verify-mfa", None, Some(falsa)).await.0, StatusCode::UNAUTHORIZED);

    // Retirar el modelo la apaga en el siguiente uso; el TOTP sigue.
    sqlx::query("UPDATE kyc.autenticadores_permitidos SET retirado_en = now()").execute(&pool).await.unwrap();
    assert_eq!(b.metodos(&token).await, json!(["TOTP"]));
    assert_eq!(entrar().await["passkey"], json!(false));
}
