/**
 * DTOs returned by the Rust backend (backend/src/models, backend/src/routes).
 * Amounts (`Decimal`) are strings with 8 decimals; timestamps are ISO-8601
 * UTC; dates (`IsoDate`) are "YYYY-MM-DD".
 */

import type { LinkedAccount } from "../../types/wealth.ts";
import type { CompanyDocument, RepresentativeChange } from "../../types/representative.ts";

export type Decimal = string;
export type Uuid = string;
export type IsoDateTime = string;
export type IsoDate = string;

export type Rol = "CLIENTE" | "OPERADOR" | "AUDITOR" | "CUMPLIMIENTO";
export type TipoPersona = "FISICA" | "MORAL";
export type EstatusKyc = "PENDIENTE" | "EN_REVISION" | "VERIFICADO" | "RECHAZADO" | "SUSPENDIDO";
export type NivelRiesgo = "BAJO" | "MEDIO" | "ALTO";
/** Client view of an account state. Clients never receive CONGELADO_PREVENTIVO (it arrives as ACTIVA). */
export type EstadoCuenta = "ACTIVA" | "CONGELADA" | "CERRADA";

export interface ApiErrorBody {
  /** `intentos_restantes`: a refused credential, the tries left before the lockout (step-up, 0022). */
  error: { codigo: string; mensaje: string; intentos_restantes?: number };
}

export interface Sesion {
  expira_en: IsoDateTime;
  cliente_id: Uuid;
  rol: Rol;
  /**
   * Its row on the server (migration 0019). Not a secret: the token itself is
   * in an HttpOnly cookie this code cannot read, and each request names the
   * session it belongs to (`X-Sesion-Id`).
   */
  sesion_id: Uuid;
}

/**
 * POST /api/v1/auth/login, and the steps that complete a session
 * (verify-mfa, mfa/enable). Staff never get a session from a password alone.
 */
export type ResultadoLogin =
  | ({ estado: "OK" } & Sesion)
  /** Password accepted; the authenticator code is still missing (POST /auth/verify-mfa). */
  /** `passkey`: a passkey completes it too (POST /auth/mfa/passkey, 0040). */
  | { estado: "2FA_REQUIRED"; token_mfa: string; expira_en: IsoDateTime; passkey: boolean }
  /** Staff without two-step verification: enroll it first (mfa/setup, mfa/enable). */
  | { estado: "MFA_ENROLLMENT_REQUIRED"; token_inscripcion: string; expira_en: IsoDateTime };

/** POST /api/v1/auth/mfa/setup. Shown once: the secret is never sent again. */
export interface ConfiguracionMfa {
  /** Base32, for typing into the app when the QR code cannot be scanned. */
  secreto: string;
  otpauth_url: string;
  /** The QR code of `otpauth_url`, as an SVG data URL. */
  qr_svg: string;
  emisor: string;
  cuenta: string;
  digitos: number;
  periodo_seg: number;
}

/**
 * The client's own view (`ClienteVista`): no risk tier, PEP flag or risk
 * review date. Those are staff-only (see `ClienteAml`).
 */
export interface Cliente {
  id: Uuid;
  tipo_persona: TipoPersona;
  nombre: string;
  apellido_paterno: string | null;
  apellido_materno: string | null;
  email: string;
  rfc: string | null;
  curp: string | null;
  nivel_cuenta: number;
  estatus_kyc: EstatusKyc;
  kyc_verificado_en: IsoDateTime | null;
  creado_en: IsoDateTime;
}

export interface RegistroInput {
  tipo_persona: TipoPersona;
  nombre: string;
  apellido_paterno?: string;
  apellido_materno?: string;
  email: string;
  password: string;
  curp?: string;
  rfc?: string;
}

export interface RegistroRespuesta {
  sesion: Sesion;
  cliente: Cliente;
  cuenta_ifpe: { id: Uuid; clabe: string };
}

export interface CuentaIfpe {
  id: Uuid;
  cliente_id: Uuid;
  tipo_entidad: "IFPE";
  clabe: string;
  moneda: string;
  saldo_disponible: Decimal;
  saldo_bloqueado: Decimal;
  /**
   * Cash committed to pending limit and stop buys (migration 0015): the
   * client's, not spendable. Absent from a backend that predates it.
   */
  saldo_comprometido?: Decimal;
  estado: EstadoCuenta;
  creado_en: IsoDateTime;
  actualizado_en: IsoDateTime;
}

export interface CuentaSofom {
  id: Uuid;
  cliente_id: Uuid;
  tipo_entidad: "SOFOM";
  numero_cuenta: number;
  moneda: string;
  saldo_disponible: Decimal;
  saldo_bloqueado: Decimal;
  estado: EstadoCuenta;
}

export type EstadoMutuo = "VIGENTE" | "VENCIDO" | "LIQUIDADO";

export interface ContratoMutuo {
  id: Uuid;
  folio: number;
  cliente_id: Uuid;
  cuenta_sofom_id: Uuid;
  cuenta_ifpe_origen_id: Uuid;
  tx_aportacion_ifpe_id: Uuid;
  principal: Decimal;
  tasa_anual: Decimal;
  plazo_dias: number;
  fecha_inicio: IsoDate;
  fecha_vencimiento: IsoDate;
  principal_asignado: Decimal;
  interes_pagado: Decimal;
  estado: EstadoMutuo;
  hash_terminos: string;
  creado_en: IsoDateTime;
}

export interface Posicion {
  cuenta: CuentaSofom | null;
  contratos: ContratoMutuo[];
  total_invertido: Decimal;
  /** Gross interest the active contracts pay at maturity. */
  intereses_por_recibir: Decimal;
  /** The ISR the SOFOM will withhold from it when it pays (LISR art. 54; projected, exact to 10^-8). */
  isr_al_vencimiento: Decimal;
  /** `intereses_por_recibir - isr_al_vencimiento`. */
  intereses_netos_por_recibir: Decimal;
  /** Per contract with interest: the ISR withheld (settled) or projected (active). */
  isr_contratos: IsrContrato[];
}

/** The ISR on one contract's interest (migration 0033). */
export interface IsrContrato {
  contrato_id: Uuid;
  interes: Decimal;
  isr: Decimal;
  interes_neto: Decimal;
  /** true: active, a projection fixed at settlement. */
  proyectado: boolean;
  /** false: a year of the term has no published rate yet; the latest one was used. */
  tasa_publicada: boolean;
}

export interface EstadoReservaVista {
  pasivo_clientes: Decimal;
  activo_reserva: Decimal;
  coeficiente_reserva: Decimal;
  reserva_100: boolean;
  custodia: { institucion: string; tipo: string; saldo: Decimal }[];
  ledger: { ultima_secuencia: number; ultimo_hash: string };
  actualizado_en: IsoDateTime;
}

export interface Tablero {
  cliente: Cliente;
  boveda: CuentaIfpe | null;
  inversion: Posicion;
  reserva: EstadoReservaVista;
}

export type TipoTxIfpe =
  | "DEPOSITO"
  | "RETIRO"
  | "TRANSFERENCIA"
  | "TRASPASO_A_SOFOM"
  | "RETORNO_DE_SOFOM"
  | "RETENCION"
  | "LIBERACION_RETENCION"
  // The cash legs of market orders (migration 0013): a buy pays from the vault, a sale pays into it.
  | "COMPRA_MERCADO"
  | "VENTA_MERCADO"
  // A pending limit or stop buy holds its cash, and releases it when it closes (migration 0015):
  // both move money inside the account, from available to held and back.
  | "COMPROMISO_ORDEN"
  | "LIBERACION_ORDEN"
  // A currency conversion (migration 0030): buying dollars pays pesos out of the vault, selling them pays pesos in.
  | "COMPRA_DIVISAS"
  | "VENTA_DIVISAS";

export interface TransaccionIfpe {
  id: Uuid;
  secuencia: number;
  tipo: TipoTxIfpe;
  cuenta_origen_id: Uuid | null;
  cuenta_destino_id: Uuid | null;
  reserva_id: Uuid | null;
  monto: Decimal;
  moneda: string;
  concepto: string | null;
  referencia_externa: string | null;
  clave_idempotencia: string;
  ref_movimiento_espejo: Uuid | null;
  hash_anterior: string;
  tx_hash: string;
  creado_en: IsoDateTime;
}

export interface TransaccionSofom {
  id: Uuid;
  secuencia: number;
  tipo: string;
  monto: Decimal;
  tx_hash: string;
  hash_anterior: string;
  ref_movimiento_espejo: Uuid | null;
  creado_en: IsoDateTime;
}

export interface Movimiento {
  transaccion: TransaccionIfpe;
  idempotente: boolean;
}

export interface PlazoTasa {
  plazo_dias: number;
  tasa_anual: Decimal;
  etiqueta: string;
}

export interface TerminosMutuo {
  version: string;
  principal: string;
  tasa_anual: string;
  plazo_dias: number;
  fecha_inicio: IsoDate;
  fecha_vencimiento: IsoDate;
  convencion: string;
  retiro_anticipado: boolean;
  hash: string;
}

export interface ResultadoMutuo {
  contrato: ContratoMutuo;
  terminos: TerminosMutuo;
  /** Gross interest at maturity (ACT/360). */
  interes_al_vencimiento: Decimal;
  /** The ISR to be withheld from it at settlement (LISR art. 54; projected). */
  isr_al_vencimiento: Decimal;
  interes_neto_al_vencimiento: Decimal;
  /** false: a year of the term has no published rate yet; the projection used the latest one. */
  isr_tasa_publicada: boolean;
  tx_ifpe: TransaccionIfpe;
  tx_sofom: TransaccionSofom;
  idempotente: boolean;
}

export interface ResultadoLiquidacion {
  contrato: ContratoMutuo;
  /** Gross interest. */
  interes: Decimal;
  /** ISR withheld from it (LISR art. 54), exact to 10^-8. */
  isr: Decimal;
  interes_neto: Decimal;
  /** principal + interes_neto: what returns to the vault. */
  total_retornado: Decimal;
  tx_ifpe: TransaccionIfpe;
  idempotente: boolean;
}

/** Root of one asset's tree of positions in a cut (migration 0018). */
export interface ActivoCorte {
  ticker: string;
  merkle_root: string;
  num_hojas: number;
  /** Units of the asset owed to all clients. */
  total_cantidad: Decimal;
}

/** The tree of a currency in a cut (migration 0030): the dollars owed, their custody and the USD ledger anchor. */
export interface DivisaCorte {
  moneda: string;
  merkle_root: string;
  num_hojas: number;
  total_pasivo: Decimal;
  total_reserva: Decimal;
  secuencia_ledger: number;
  hash_ledger: string;
}

/**
 * The gold tree of a cut (0036): the milligrams owed to clients, the reserve
 * held in trust that backs them (the database requires them equal), the bars
 * in custody behind that reserve (their number, fine weight and the hash of
 * their published list) and the anchor of the gold ledger.
 */
export interface OroCorte {
  /** "XAU". */
  metal: string;
  merkle_root: string;
  num_hojas: number;
  total_pasivo_mg: Decimal;
  total_reserva_mg: Decimal;
  num_lingotes: number;
  total_lingotes_mg: Decimal;
  /** SHA-256 of the published list of bars (`SC-POR-v1:lingotes`). */
  hash_inventario: string;
  secuencia_ledger: number;
  hash_ledger: string;
}

export interface CorteReserva {
  id: Uuid;
  merkle_root: string;
  num_hojas: number;
  total_pasivo: Decimal;
  total_reserva: Decimal;
  secuencia_ledger: number;
  hash_ledger: string;
  algoritmo: string;
  creado_en: IsoDateTime;
  /** Market ledger anchor (0018): null on older cuts, absent from a backend before 0018. */
  secuencia_mercado?: number | null;
  hash_mercado?: string | null;
  /** One tree per asset with open positions (0018): empty on older cuts, absent before 0018. */
  activos?: ActivoCorte[];
  /** One tree per currency (0030): empty on older cuts, absent before 0030. */
  divisas?: DivisaCorte[];
  /** The allocated gold's tree (0036): null on older cuts, absent before 0036. */
  oro?: OroCorte | null;
}

export type LadoMerkle = "IZQUIERDA" | "DERECHA";

export interface PasoRuta {
  lado: LadoMerkle;
  hash: string;
  suma: Decimal;
}

/** What the cash leaf's balance was made of at the cut (0018; outside the hash). */
export interface DesgloseSaldo {
  disponible: Decimal;
  /** Funds on hold: shown to the client only with the neutral hold copy (lib/aml.ts). */
  bloqueado: Decimal;
  /** Held by open limit and stop orders. */
  comprometido: Decimal;
}

export interface PruebaPosicion {
  indice: number;
  hoja: { ticker: string; cuenta_id: Uuid; cantidad: Decimal; sal: string; hash: string | null };
  ruta: PasoRuta[];
  valida: boolean;
}

export interface PruebaDivisa {
  indice: number;
  hoja: { moneda: string; cuenta_id: Uuid; saldo: Decimal; sal: string; hash: string | null };
  ruta: PasoRuta[];
  valida: boolean;
}

/** The gold balance's proof in the gold tree of the cut (0036): milligrams, 8 decimals. */
export interface PruebaOro {
  indice: number;
  hoja: { cuenta_id: Uuid; saldo_mg: Decimal; sal: string; hash: string | null };
  ruta: PasoRuta[];
  valida: boolean;
}

export interface PruebaReserva {
  corte: CorteReserva;
  indice: number;
  hoja: { cuenta_id: Uuid; saldo: Decimal; sal: string; hash: string | null };
  /** Null on cuts from before migration 0018 (absent from an older backend). */
  desglose?: DesgloseSaldo | null;
  ruta: PasoRuta[];
  /** One per open position of the account in the cut, each in its asset's tree (absent before 0018). */
  posiciones?: PruebaPosicion[];
  /** One per currency balance of the account in the cut (absent before 0030). */
  divisas?: PruebaDivisa[];
  valida: boolean;
  saldo_actual: Decimal;
  /** The account's dollars now (absent before 0030). */
  saldo_actual_usd?: Decimal;
  /** The account's gold in the gold tree, if it held any at the cut (absent before 0036). */
  oro?: PruebaOro | null;
  /** The account's gold now, in milligrams (absent before 0036). */
  saldo_actual_oro_mg?: Decimal;
}

export interface ResultadoVerificacionPrueba {
  valida: boolean;
  raiz_calculada: string;
  suma_calculada: Decimal;
  raiz_publicada: string;
  total_pasivo_publicado: Decimal;
  total_reserva_publicado: Decimal;
  posiciones: {
    ticker: string;
    valida: boolean;
    raiz_calculada: string;
    suma_calculada: Decimal;
    raiz_publicada: string | null;
    total_publicado: Decimal | null;
  }[];
  /** The gold balance's check, when the request carried one (0036). */
  oro?: {
    valida: boolean;
    raiz_calculada: string;
    /** Milligrams. */
    suma_calculada: Decimal;
    raiz_publicada: string | null;
    total_publicado_mg: Decimal | null;
  } | null;
}

/** A fiduciary's attestation (0036): what the trust held at a date and the SHA-256 of the signed document, kept outside the database. */
export interface ConstanciaFiduciaria {
  fecha_constancia: IsoDate;
  num_lingotes: number;
  peso_fino_total_mg: Decimal;
  /** The inventory hash it attests to, when the fiduciary states one. */
  hash_inventario: string | null;
  documento_sha256: string;
  referencia_documento: string;
  registrada_en: IsoDateTime;
}

/** A custody trust in a cut's inventory (0036). */
export interface FideicomisoCorte {
  institucion_fiduciaria: string;
  folio_fideicomiso: string;
  /** "ADMINISTRACION_Y_CUSTODIA". */
  tipo_contrato: string;
  irrevocable: boolean;
  /** Its bars do not exist (demo mode). */
  es_demostracion: boolean;
  num_lingotes: number;
  lingotes_mg: Decimal;
  /** The hash of its own bars, in the inventory's format. */
  hash_inventario: string;
  /** The fiduciary's latest attestation dated up to the cut, if any. */
  constancia: ConstanciaFiduciaria | null;
  /** The server's comparison with that attestation; null without one. */
  constancia_coincide: boolean | null;
}

/** A bar in custody at a cut, as published: never its place in the vault (0036). */
export interface LingoteCorteVista {
  /** Its place in the canonical order (folio, refiner, serial number, byte by byte), from 0. */
  indice: number;
  institucion_fiduciaria: string;
  folio_fideicomiso: string;
  refinador: string;
  numero_serie: string;
  /** "999.9". */
  ley: Decimal;
  peso_fino_mg: Decimal;
  es_demostracion: boolean;
}

/** `GET /api/v1/reserva/cortes/{id}/lingotes` (public, 0036): the bars that back a cut's gold, by trust. */
export interface InventarioCorte {
  corte_id: Uuid;
  creado_en: IsoDateTime;
  hash_inventario: string;
  num_lingotes: number;
  total_lingotes_mg: Decimal;
  total_pasivo_mg: Decimal;
  total_reserva_mg: Decimal;
  fideicomisos: FideicomisoCorte[];
  lingotes: LingoteCorteVista[];
}

// -----------------------------------------------------------------------------
// Digital onboarding / KYC (backend/src/routes/kyc.rs, backend/src/kyc/*.rs).
// Messages (`mensaje`, `advertencias`, `detalles[].mensaje`, `motivo_rechazo`)
// are Spanish: translate them with `kycMessageInEnglish` (src/lib/kyc.ts).
// -----------------------------------------------------------------------------

/** State of the KYC file (`kyc.kyc_perfiles.estado_kyc`). */
export type EstadoKyc = "PENDIENTE" | "EN_REVISION" | "VERIFICADO" | "RECHAZADO";
/** H: male, M: female, X: non-binary (as in the CURP). */
export type Sexo = "H" | "M" | "X";
/** Automatic verdict on a biometric result. */
export type ResultadoKyc = "APROBADO" | "REVISION" | "RECHAZADO";

/** Address of step 1. `codigo_postal` has 5 digits. */
export interface Domicilio {
  calle: string;
  numero_exterior: string;
  numero_interior?: string | null;
  colonia: string;
  municipio: string;
  estado: string;
  codigo_postal: string;
}

/**
 * Body of POST /kyc/perfil (unknown fields are rejected). Birth date, sex and
 * birth state are derived from the CURP by the backend.
 */
export interface DatosPersonalesInput {
  nombres: string;
  apellido_paterno: string;
  apellido_materno?: string | null;
  curp: string;
  rfc: string;
  domicilio: Domicilio;
}

/** Source of funds: the backend's catalog (migration 0017). */
export type OrigenRecursos =
  | "SALARIO"
  | "NEGOCIO_PROPIO"
  | "HONORARIOS"
  | "INVERSIONES"
  | "PENSION"
  | "HERENCIA_O_DONACION"
  | "VENTA_DE_BIENES"
  | "APOYO_FAMILIAR";

/** The client's AML declarations, sent with the verification (migration 0017). */
export interface Declaraciones {
  /** In their own words, 2 to 120 characters ("Civil engineer"). */
  ocupacion: string;
  origen_recursos: OrigenRecursos;
  /** Is, or was in the last year, a politically exposed person, or their spouse, a relative or a close associate is. */
  declara_pep: boolean;
}

/** The agreements a client accepts with the verification (migration 0017). */
export type DocumentoContrato = "CONTRATO_CUENTA" | "AVISO_PRIVACIDAD" | "DECLARACION_VERACIDAD";

export interface AceptacionContratos {
  /** The version shown: it must be the one in force (`contratos_vigentes`), or the API answers KYC_CONTRATOS_DESACTUALIZADOS. */
  version: string;
  /** All three documents, or the API answers KYC_SIN_ACEPTACION. */
  documentos: DocumentoContrato[];
}

/** One finding of a verification: errors reject it, warnings send it to human review. */
export interface DetalleKyc {
  tipo: "ERROR" | "ADVERTENCIA";
  mensaje: string;
}

/** The KYC file as stored (`Expediente`; no IP or image fingerprints). */
export interface ExpedienteKyc {
  cliente_id: Uuid;
  nombres: string | null;
  apellido_paterno: string | null;
  apellido_materno: string | null;
  apellidos: string | null;
  curp: string | null;
  rfc: string | null;
  fecha_nacimiento: IsoDate | null;
  sexo: Sexo | null;
  /** RENAPO code ("DF", "NE"...). */
  entidad_nacimiento: string | null;
  nacionalidad: string;
  /** `{}` until step 1 is saved. */
  domicilio: Partial<Domicilio>;
  ine_clave_elector: string | null;
  ine_cic: string | null;
  ine_identificador_ciudadano: string | null;
  ine_emision: number | null;
  ine_vigencia: number | null;
  estado_kyc: EstadoKyc;
  /** Submissions so far (each POST /kyc/verificar that reaches the provider counts). */
  intentos: number;
  verificacion_en_curso: Uuid | null;
  enviado_en: IsoDateTime | null;
  metadata_proveedor: Record<string, unknown>;
  /** Spanish; set when the file is RECHAZADO. */
  motivo_rechazo: string | null;
  verificado_en: IsoDateTime | null;
  revisado_por: Uuid | null;
  creado_en: IsoDateTime;
  actualizado_en: IsoDateTime;
  /** The client's declarations of the last submission (null before the first one). */
  ocupacion: string | null;
  origen_recursos: OrigenRecursos | null;
  declara_pep: boolean | null;
  /** The agreements version accepted, and when (set by the database on submission). */
  contratos_version: string | null;
  contratos_aceptados_en: IsoDateTime | null;
}

/** Last biometric result of the file (`kyc.kyc_auditoria_biometrica`). */
export interface ResumenResultado {
  verificacion_id: Uuid;
  proveedor: string;
  /** Decimal string such as "0.9300". */
  score_similitud: Decimal | null;
  prueba_vida_exitosa: boolean;
  documento_valido: boolean;
  coincide_identidad: boolean;
  resultado: ResultadoKyc;
  /** Hidden from clients (null): only compliance sees the threshold and the exact score. */
  umbral_aplicado: Decimal | null;
  timestamp: IsoDateTime;
  detalles_fallo: DetalleKyc[];
}

/** GET /kyc/expediente. */
/** Why a PENDIENTE file cannot be submitted (same rules the database applies on submission). */
export type BloqueoKyc =
  /** All attempts used. */
  | "SIN_INTENTOS"
  /** Too many submissions with an identity registered to another account (30 days). */
  | "CONFLICTOS_IDENTIDAD"
  /** The CURP has rejected verifications in other accounts (30 days). */
  | "IDENTIDAD_BLOQUEADA";

/** The client's answers about occupation, funds and PEP (0017, 0040). */
export type EstadoDeclaraciones = "COMPLETAS" | "FALTANTES" | "COMPLEMENTARIAS" | "SIN_ENVIAR" | "NO_APLICA";

/** The answers a client verified before 0017 gave afterwards, without reopening their file. */
export interface DeclaracionComplementaria extends Declaraciones {
  creada_en: IsoDateTime;
}

export interface VistaExpediente extends ExpedienteKyc {
  tipo_persona: TipoPersona;
  /** The account status (`estatus_kyc` of the client): mirrors the file, except SUSPENDIDO. */
  estatus_cliente: EstatusKyc;
  max_intentos: number;
  /** The agreements version in force: the one a submission must accept. */
  contratos_vigentes: string;
  /** 0 while `bloqueo` is set. */
  intentos_restantes: number;
  bloqueo: BloqueoKyc | null;
  ultimo_resultado: ResumenResultado | null;
  /** FALTANTES: verified before these answers were asked for; the client can give them now (0040). */
  declaraciones: EstadoDeclaraciones;
  declaraciones_complementarias: DeclaracionComplementaria | null;
}

/** Response of POST /kyc/perfil. */
export interface DatosGuardados {
  expediente: ExpedienteKyc;
  /** Non-blocking findings (Spanish) that will send the file to human review. */
  advertencias: string[];
}

/** Credential data and photos (`ine` of POST /kyc/verificar). */
export interface DatosIneInput {
  /** 18 characters: 6 letters, birth date YYMMDD, state, sex and 3 digits. */
  clave_elector: string;
  /** 9 digits. */
  cic: string;
  /** 9 or 13 digits (optional). */
  identificador_ciudadano?: string | null;
  /** Issue year. */
  emision: number;
  /** Expiry year (valid through December 31). */
  vigencia: number;
  /** Data URL (JPEG/PNG/WebP, 1 KB to 3 MB decoded). */
  frente: string;
  reverso: string;
}

export interface SelfieInput {
  /** 3 to 8 distinct camera frames (data URLs). */
  frames: string[];
  /** Liveness challenge shown to the customer (informative). */
  reto?: string | null;
}

/** Body of POST /kyc/verificar (unknown fields are rejected; 12 MB body limit). */
export interface SolicitudVerificacion {
  ine: DatosIneInput;
  selfie: SelfieInput;
  /** Explicit consent to process biometric data; without it the API answers KYC_SIN_CONSENTIMIENTO. */
  consentimiento_biometrico: true;
  declaraciones: Declaraciones;
  contratos: AceptacionContratos;
}

/** Verdict on a verification (POST /kyc/verificar and the provider webhook). */
export interface ResultadoVerificacion {
  cliente_id: Uuid;
  verificacion_id: Uuid;
  /** APROBADO -> VERIFICADO; REVISION -> stays EN_REVISION; RECHAZADO -> PENDIENTE (retry) or RECHAZADO (no attempts left). */
  resultado: ResultadoKyc;
  estado_kyc: EstadoKyc;
  score_similitud: Decimal | null;
  detalles: DetalleKyc[];
  intentos: number;
  intentos_restantes: number;
  /** The same result had already been processed. */
  idempotente: boolean;
}

/**
 * Response of POST /kyc/verificar: 200 with `resultado`, or 202 with
 * `resultado: null` when the provider answers later (poll GET /kyc/expediente).
 */
export interface EnvioVerificacion {
  verificacion_id: Uuid;
  estado_kyc: EstadoKyc;
  intentos: number;
  resultado: ResultadoVerificacion | null;
}

// -----------------------------------------------------------------------------
// Companies (personas morales, migration 0036): the company's record at
// /kyc/empresa (backend/src/kyc/empresa.rs) and its treasury roles at
// /empresa/usuarios (backend/src/routes/empresa.rs). Dates are "YYYY-MM-DD";
// `advertencias` and `motivo_rechazo` are Spanish (src/lib/company.ts).
// -----------------------------------------------------------------------------

/** The KYC desk's verdict on a company's record. */
export type EstadoEmpresa = "EN_REVISION" | "VERIFICADA" | "RECHAZADA";
/** A person's role in a company's treasury. */
export type RolEmpresa = "ADMIN_TESORERIA" | "OPERADOR_PAGOS" | "AUDITOR_EXTERNO";
/** PENDIENTE until the person answers; REVOCADO by the company. */
export type EstadoPapel = "PENDIENTE" | "ACTIVO" | "RECHAZADO" | "REVOCADO";

/** Body of POST /kyc/empresa (unknown fields are rejected). */
export interface DatosEmpresaInput {
  /** 12 characters: 3 letters, incorporation date YYMMDD, homoclave and check digit. */
  rfc: string;
  razon_social: string;
  fecha_constitucion: string;
  acta: {
    numero_escritura: string;
    /** The notary (or commercial notary) who certified the deed. */
    fedatario_nombre: string;
    fedatario_numero: string;
    /** The notary's state. */
    entidad: string;
  };
  /** Electronic commercial folio of the Registro Público de Comercio. */
  folio_mercantil: string;
  representante: {
    /** The email of the representative's own individual account. */
    email: string;
    poder_numero_escritura: string;
    poder_fecha: string;
  };
}

/** The company's record, as filed. */
export interface ExpedienteEmpresa {
  rfc: string;
  razon_social: string;
  fecha_constitucion: string;
  acta: DatosEmpresaInput["acta"];
  folio_mercantil: string;
  representante: {
    email: string;
    /** Their name, once they accepted. */
    nombre: string | null;
    poder_numero_escritura: string;
    poder_fecha: string;
    /** Their answer to the representative's role; null without one. */
    aceptacion: EstadoPapel | null;
  };
  estado: EstadoEmpresa;
  /** Why a RECHAZADA record was not approved (Spanish). */
  motivo_rechazo: string | null;
  enviado_en: IsoDateTime;
  revisado_en: IsoDateTime | null;
}

/** GET and POST /kyc/empresa (201 the first time, 200 after). */
export interface VistaEmpresa {
  cliente_id: Uuid;
  /** The company account's status: PENDIENTE until the KYC desk verifies the record. */
  estatus_cuenta: EstatusKyc;
  /** null until the company files its record. */
  expediente: ExpedienteEmpresa | null;
  /** Non-blocking notes on the record (Spanish), reviewed by the KYC desk. */
  advertencias: string[];
}

/**
 * Body of POST /empresa/usuarios: the person, by the email of their individual
 * account, and for a payments operator (migration 0037) their limits in pesos,
 * per operation and per day (decimal strings). They never change: the company
 * revokes the role and grants another.
 */
export interface SolicitudPapel {
  email: string;
  rol: RolEmpresa;
  limite_operacion?: string;
  limite_diario?: string;
}

export interface EmpresaResumen {
  cliente_id: Uuid;
  razon_social: string;
  rfc: string;
  estado: EstadoEmpresa;
}

/** A role, as the company sees it (with its history). */
export interface PapelEnEmpresa {
  id: Uuid;
  persona: { email: string; nombre: string | null };
  rol: RolEmpresa;
  es_representante: boolean;
  estado: EstadoPapel;
  /** A payments operator's limits in pesos (decimal strings); null for the other roles. */
  limite_operacion: string | null;
  limite_diario: string | null;
  otorgado_en: IsoDateTime;
  respondido_en: IsoDateTime | null;
  revocado_en: IsoDateTime | null;
}

/** A role, as the person who holds it (or was offered it) sees it. */
export interface PapelPropio {
  id: Uuid;
  empresa: EmpresaResumen;
  rol: RolEmpresa;
  es_representante: boolean;
  estado: EstadoPapel;
  limite_operacion: string | null;
  limite_diario: string | null;
  otorgado_en: IsoDateTime;
  respondido_en: IsoDateTime | null;
  revocado_en: IsoDateTime | null;
}

/**
 * GET /empresa/usuarios: a company's session gets its summary and every role
 * (`usuarios`); an individual's session gets its roles in companies,
 * invitations included (`papeles`).
 */
export interface VistaUsuarios {
  empresa: EmpresaResumen | null;
  usuarios: PapelEnEmpresa[];
  papeles: PapelPropio[];
}

// -----------------------------------------------------------------------------
// Migration 0037: acting for a company, beneficial owners, the KYC desk's
// company queue and versioned legal agreements. Spanish JSON, like the rest of
// /kyc/empresa and /empresa; /wealth/contratos is in English.
// -----------------------------------------------------------------------------

/** What someone acting for a company may do (read, operate, administer). */
export interface PermisosEmpresa {
  lectura: boolean;
  operacion: boolean;
  administracion: boolean;
}

/** GET /empresa/actuacion (with X-Empresa-Id): the company, the person's role, its permissions and limits. */
export interface VistaActuacion {
  empresa: EmpresaResumen;
  papel_id: Uuid;
  rol: RolEmpresa;
  permisos: PermisosEmpresa;
  limite_operacion: string | null;
  limite_diario: string | null;
  /** What the person already moved out of the company today (Mexico City day). */
  usado_hoy: string;
  disponible_hoy: string | null;
}

/** GET /empresa/operaciones: what each person did for the company from their own sign-in. */
export interface OperacionDelegada {
  id: number;
  persona_email: string;
  persona_nombre: string;
  rol: RolEmpresa;
  /** E.g. MXN_TRANSFERENCIA, ORO_VENTA_ORO, PAPEL_OTORGADO, BENEFICIARIO_ALTA, CONTRATO_ACEPTADO. */
  accion: string;
  referencia_id: Uuid | null;
  /** What it moved out of the company, valued in pesos; null when it moved nothing out. */
  monto_mxn: string | null;
  creado_en: IsoDateTime;
}

/** Where a company's payment stands (migration 0038). APROBADA only exists inside the transaction that pays it. */
export type EstadoPago = "PENDIENTE" | "APROBADA" | "RECHAZADA" | "CANCELADA" | "VENCIDA" | "EJECUTADA" | "FALLIDA";

interface DestinoSpei {
  clabe: string;
  monto: string;
  concepto: string;
  referencia_numerica: number;
}

/** What is paid: the copy taken when it was submitted, the only thing an approval executes. */
type Pago =
  | {
      tipo: "SPEI_TERCERO";
      carga: DestinoSpei & { beneficiario_nombre: string; beneficiario_rfc_curp: string | null };
    }
  | { tipo: "RETIRO"; carga: DestinoSpei & { cuenta_vinculada_id: Uuid } }
  | {
      tipo: "PAGO_ORO_SPEI";
      carga: DestinoSpei & {
        cuenta_vinculada_id: Uuid | null;
        beneficiario_nombre: string | null;
        beneficiario_rfc_curp: string | null;
        /** The gold seen when it was submitted, and the most it may sell (mg). */
        oro_esperado_mg: string;
        oro_maximo_mg: string;
      };
    }
  | { tipo: "TRANSFERENCIA_MXN"; carga: { clabe: string; monto: string; concepto: string | null } }
  | { tipo: "TRANSFERENCIA_ORO"; carga: { clabe: string; oro_mg: string; concepto: string | null } };

/** The person who submitted or decided it. */
export interface QuienPago {
  email: string;
  nombre: string;
}

/** GET /empresa/aprobaciones: a company's payment that waits, or waited, for a second person. */
export type SolicitudPago = Pago & {
  id: Uuid;
  /** SHA-256 of what is paid: approving sends back the one on screen. */
  huella: string;
  /** What leaves the company, in pesos (gold, valued when it was submitted). */
  monto_mxn: string;
  cuenta_vinculada: LinkedAccount | null;
  estado: EstadoPago;
  creada_por: QuienPago;
  creada_en: IsoDateTime;
  expira_en: IsoDateTime;
  decidida_por: QuienPago | null;
  cerrada_en: IsoDateTime | null;
  /** Why it was rejected. */
  motivo: string | null;
  /** Why it could not be paid once approved: the API's error code. */
  codigo_fallo: string | null;
  spei_outbound_id: Uuid | null;
  transaccion_id: Uuid | null;
  transferencia_oro_id: Uuid | null;
  puede_decidir: boolean;
  puede_cancelar: boolean;
  es_propia: boolean;
};

export type TipoParticipacion = "DIRECTA" | "INDIRECTA";
export type MecanismoControl = "PROPIEDAD" | "DERECHOS_DE_VOTO" | "DESIGNACION_ADMINISTRACION" | "OTRO";
export type DocumentoIdentidad = "INE" | "PASAPORTE" | "CEDULA_PROFESIONAL" | "TARJETA_RESIDENCIA" | "OTRO";

/** Body of POST /kyc/empresa/beneficiarios-controladores. */
export interface SolicitudBeneficiarioControlador {
  nombre_completo: string;
  /** Required for Mexican nationals. */
  curp: string | null;
  rfc: string | null;
  /** ISO 3166-1 alpha-2. */
  nacionalidad: string;
  tipo_participacion: TipoParticipacion;
  /** Decimal string, 0.00 to 100.00. */
  porcentaje_participacion: string;
  mecanismo_control: MecanismoControl;
  descripcion_control: string | null;
  documento_tipo: DocumentoIdentidad;
  documento_numero: string;
}

/** Who registered (or removed) a beneficial owner. */
export interface RegistranteBeneficiario {
  /** EMPRESA (its own sign-in), PERSONA (someone acting for it) or MESA (our KYC desk). */
  tipo: "EMPRESA" | "PERSONA" | "MESA";
  email: string | null;
}

export interface BeneficiarioControlador extends SolicitudBeneficiarioControlador {
  id: Uuid;
  registrado_por: RegistranteBeneficiario;
  registrado_en: IsoDateTime;
  baja: { motivo: string; registrado_por: RegistranteBeneficiario; registrado_en: IsoDateTime } | null;
}

/** GET /kyc/empresa/beneficiarios-controladores. */
export interface VistaBeneficiariosControladores {
  empresa_id: Uuid;
  /** null until the company files its record. */
  estado_empresa: EstadoEmpresa | null;
  /** The ownership the current ones add up to ("100.00" at most). */
  participacion_vigente: string;
  vigentes: BeneficiarioControlador[];
  bajas: BeneficiarioControlador[];
}

/** The KYC desk's queue of company records (GET /operaciones/kyc/empresas/pendientes). */
export interface EmpresaEnRevision {
  cliente_id: Uuid;
  razon_social: string;
  rfc: string;
  enviado_en: IsoDateTime;
  representante_acepto: boolean;
  beneficiarios_vigentes: number;
}

/** One company record for the KYC desk's verdict. */
export interface CasoEmpresa {
  cliente_id: Uuid;
  email: string;
  estatus_cuenta: EstatusKyc;
  expediente: ExpedienteEmpresa;
  representante: {
    cliente_id: Uuid;
    nombre: string;
    email: string;
    rfc: string | null;
    estatus_kyc: EstatusKyc;
    identidad_verificada: boolean;
    aceptacion: EstadoPapel | null;
  };
  revisado_por: Uuid | null;
  usuarios: PapelEnEmpresa[];
  beneficiarios_controladores: VistaBeneficiariosControladores;
  advertencias: string[];
  /** Its documents' metadata and every change of representative (0039). */
  documentos: CompanyDocument[];
  cambios_representante: RepresentativeChange[];
}

/** POST /operaciones/kyc/empresas/{id}: on the submission the operator reviewed. */
export interface DictamenEmpresaInput {
  estado: "VERIFICADA" | "RECHAZADA";
  motivo?: string;
  enviado_en: IsoDateTime;
}

export type CodigoContrato = "IFPE_CUENTA" | "FIDEICOMISO_ORO" | "BROKER_MERCADO" | "SOFOM_MUTUO" | "AVISO_PRIVACIDAD";

/** GET /legal/contratos/pendientes (migration 0039). */
export interface PendingAgreements {
  /** Money and gold do not move until they are accepted (`CONTRATOS_EXIGIR_ACEPTACION`). */
  exigidos: boolean;
  pendientes: { contrato_id: Uuid; codigo: CodigoContrato; version: string; titulo: string }[];
}

/** GET /legal/contratos: the version in force of each agreement, in full. */
export interface ContratoLegal {
  id: Uuid;
  codigo: CodigoContrato;
  version: string;
  titulo: string;
  texto: string;
  /** SHA-256 of the text in UTF-8, hex. */
  hash_contenido: string;
  vigente_desde: IsoDateTime;
  /** A demonstration text with no legal effect (demo mode only). */
  es_demostracion: boolean;
}

/** POST /legal/contratos/{codigo}/aceptar (201 new, 200 already accepted). */
export interface AceptacionContrato {
  id: Uuid;
  contrato_id: Uuid;
  codigo: CodigoContrato;
  version: string;
  hash_contenido: string;
  aceptado_en: IsoDateTime;
  aceptado_por: Uuid;
}

/** GET /wealth/contratos: an accepted agreement. */
export interface SignedAgreement {
  id: Uuid;
  code: CodigoContrato;
  version: string;
  title: string;
  content_sha256: string;
  effective_from: IsoDateTime;
  demo: boolean;
  accepted_at: IsoDateTime;
  accepted_by: { kind: "CLIENT" | "TREASURY_ADMIN"; email: string | null };
}

// -----------------------------------------------------------------------------
// AML/PLD compliance console (backend/src/routes/aml.rs, /api/v1/aml). Staff
// only: CUMPLIMIENTO (full) and AUDITOR (read-only). The JSON bodies are built
// by SQL functions (aml.*_json); these shapes mirror them exactly. Scores and
// points (`puntaje`, `puntos`) are strings with 2 decimals ("100.00").
// -----------------------------------------------------------------------------

export type NivelRiesgoAml = "BAJO" | "MEDIO" | "ALTO" | "CRITICO";
export type EstadoAlertaAml = "PENDIENTE" | "EN_REVISION" | "CONFIRMADO" | "FALSO_POSITIVO";
export type TipoReporteAml = "INUSUAL" | "INTERNA_PREOCUPANTE";
export type OrigenAlertaAml = "EN_LINEA" | "INTENTO_BLOQUEADO" | "LOTE" | "DIFERIDA" | "MANUAL" | "LISTA_BLOQUEADAS" | "LEGADO";
export type DecisionAlertaAml = "REGISTRADA" | "RETENIDA" | "BLOQUEADA";
export type EntidadAml = "IFPE" | "SOFOM";
export type SentidoAlertaAml = "ENTRADA" | "SALIDA" | "NINGUNO";
export type SentidoMovimientoAml = "ENTRADA" | "SALIDA";
export type CanalAml = "SPEI_WEBHOOK" | "SPEI_OPERADOR" | "SPEI_DEMO" | "TRANSFERENCIA_RECIBIDA" | "TRANSFERENCIA_ENVIADA"
  | "SPEI_ENVIADO" | "INVERSION_MUTUO" | "COMPRA_MERCADO" | "COMPRA_DIVISAS" | "DESEMBOLSO_CREDITO" | "COBRO_CREDITO";
export type EstadoCongelamientoAml = "ACTIVO" | "LEVANTADO";
export type OrigenCongelamientoAml = "AUTOMATICO" | "LOTE" | "MANUAL" | "LISTA_BLOQUEADAS";
export type TipoSolicitudAml = "LEVANTAR_Y_LIBERAR" | "LEVANTAR_CONSERVANDO_RETENCIONES" | "LIBERAR_RETENCIONES";
export type EstadoSolicitudAml = "PENDIENTE" | "APROBADA" | "RECHAZADA" | "ANULADA";
export type EstadoRetencionAml = "VIGENTE" | "LIBERADA";
export type ResultadoEvaluacionAml = "PERMITIDA" | "ALERTADA" | "RETENIDA" | "BLOQUEADA" | "PENDIENTE_REEVALUACION" | "REEVALUADA";
export type OrigenEvaluacionAml = "EN_LINEA" | "DIFERIDA" | "REEVALUACION";
export type AccionResolucionAml = "TOMAR" | "LIBERAR" | "ESCALAR" | "CONFIRMAR" | "FALSO_POSITIVO";
export type EstadoCuentaInternaAml = "ACTIVA" | "CONGELADA" | "CONGELADO_PREVENTIVO" | "CERRADA"; // staff view only
export type TipoNotificacionAml = "ALERTA_NUEVA" | "ALERTA_CRITICA" | "CONGELAMIENTO" | "SOLICITUD_LEVANTAMIENTO"
  | "LEVANTAMIENTO_DECIDIDO" | "ESCALAMIENTO" | "SLA_CONGELAMIENTO" | "PLAZO_UIF_PROXIMO" | "PLAZO_UIF_VENCIDO"
  | "COBERTURA" | "EVALUACION_FALLIDA" | "CARGO_EN_CUENTA_CONGELADA" | "PROPUESTA_PENDIENTE";
export type PrioridadAml = "ALTA" | "MEDIA";
export type ActorTipoAml = "SISTEMA" | "CUMPLIMIENTO" | "AUDITOR" | "OPERADOR" | "MIGRACION";
export type NivelClienteReglaAml = "BAJO" | "MEDIO" | "ALTO" | "TODOS";
export type ClaseReglaAml = "RELEVANTE" | "PRIMARIA" | "MODIFICADOR" | "LOTE" | "SISTEMA" | "LEGADO";
export type SentidoReglaAml = "ENTRADA" | "SALIDA" | "AMBOS" | "NINGUNO";
export type TipoPropuestaAml = "REGLA" | "PARAMETROS";
export type EstadoPropuestaAml = "PENDIENTE" | "APROBADA" | "RECHAZADA";

/** A person (client or officer) by id and display name: kyc.clientes nombre || apellidos. */
export interface PersonaRefAml { id: Uuid; nombre_completo: string }

/** Keys of aml.evaluaciones.contraparte. */
export interface ContraparteAml { nombre: string | null; cuenta: string | null; rfc_curp: string | null; cliente_id: Uuid | null }

// ---------- builders (§2.6.6) ----------
/** aml.alerta_json(id): one feed row. No `detalles` (case file only). */
export interface AlertaAml {
  id: Uuid; folio: number;
  estado: EstadoAlertaAml; nivel_riesgo: NivelRiesgoAml; puntaje: Decimal;
  tipo_reporte: TipoReporteAml; origen: OrigenAlertaAml; decision: DecisionAlertaAml;
  regla: { id: Uuid; codigo: string; version: number; nombre: string };
  cliente: { id: Uuid; nombre_completo: string; nivel_riesgo_pld: "BAJO" | "MEDIO" | "ALTO"; es_pep: boolean; es_interno: boolean };
  entidad: EntidadAml; sentido: SentidoAlertaAml; transaccion_id: Uuid | null;
  monto: Decimal | null; monto_acumulado: Decimal | null; ocurrencias: number;
  timestamp: IsoDateTime; ultima_ocurrencia_en: IsoDateTime; actualizado_en: IsoDateTime;
  fecha_limite_reporte: IsoDateTime; urgente: boolean;
  congelamiento: { id: Uuid; folio: number; estado: EstadoCongelamientoAml; confirmado: boolean; sla_vence_en: IsoDateTime } | null;
  asignada_a: PersonaRefAml | null; tomada_en: IsoDateTime | null; escalada: boolean;
  resolucion_propuesta: "FALSO_POSITIVO" | null; propuesta_por: PersonaRefAml | null;
  dictamen: string | null; resuelta_por: PersonaRefAml | null; resuelta_en: IsoDateTime | null; aprobada_por: PersonaRefAml | null;
  folio_uif: string | null; reportada_uif_en: IsoDate | null;
}

/** aml.retencion_json(id) */
export interface RetencionAml {
  id: Uuid; congelamiento_id: Uuid; cuenta_id: Uuid; evaluacion_id: Uuid;
  transaccion_origen_id: Uuid; tx_retencion_id: Uuid; monto: Decimal; estado: EstadoRetencionAml;
  solicitud_id: Uuid | null; tx_liberacion_id: Uuid | null; creado_en: IsoDateTime; liberada_en: IsoDateTime | null;
}

/** aml.solicitud_json(id) */
export interface SolicitudAml {
  id: Uuid; folio: number; congelamiento_id: Uuid; cliente: PersonaRefAml;
  tipo: TipoSolicitudAml; justificacion: string;
  solicitada_por: PersonaRefAml; solicitada_en: IsoDateTime;
  estado: EstadoSolicitudAml; decidida_por: PersonaRefAml | null; decidida_en: IsoDateTime | null; comentario: string | null;
}

/** aml.congelamiento_json(id) */
export interface CongelamientoAml {
  id: Uuid; folio: number; cliente: PersonaRefAml; cuenta_ifpe_id: Uuid | null;
  estado: EstadoCongelamientoAml; origen: OrigenCongelamientoAml;
  alerta_id: Uuid | null; evaluacion_id: Uuid | null; puntaje: Decimal | null; motivo: string; confirmado: boolean;
  congelado_por: PersonaRefAml | null;            // null = system
  congelado_en: IsoDateTime; sla_vence_en: IsoDateTime;
  intentos_bloqueados: number; ultimo_intento_en: IsoDateTime | null;
  levantado_por: PersonaRefAml | null; levantado_en: IsoDateTime | null; solicitud_id: Uuid | null;
  retenido_vigente: Decimal;                      // Σ VIGENTE holds of this freeze, "0.00000000" if none
  retenciones: RetencionAml[];                    // creado_en ascending
  solicitud_pendiente: SolicitudAml | null;
  actualizado_en: IsoDateTime;
}

/** aml.cliente_json(id): KYC identity and risk profile (staff only). */
export interface ClienteAml {
  id: Uuid; tipo_persona: "FISICA" | "MORAL"; nombre_completo: string; email: string;
  curp: string | null; rfc: string | null; fecha_nacimiento: IsoDate | null;
  nacionalidad: string; pais_residencia: string; entidad_nacimiento: string | null;
  domicilio: { estado: string | null; municipio: string | null; codigo_postal: string | null };
  actividad_economica: string | null; ocupacion: string | null; ingreso_mensual_estimado: Decimal | null;
  nivel_riesgo_pld: "BAJO" | "MEDIO" | "ALTO"; riesgo_evaluado_en: IsoDateTime | null;
  es_pep: boolean; en_lista_bloqueadas: boolean;
  estatus_kyc: "PENDIENTE" | "EN_REVISION" | "VERIFICADO" | "RECHAZADO" | "SUSPENDIDO"; kyc_verificado_en: IsoDateTime | null;
  es_interno: boolean;                            // holds a non-CLIENTE credential
  cliente_desde: IsoDateTime;
}

/** aml.cuentas_json(cliente_id): real states (CONGELADO_PREVENTIVO is visible here). */
export interface CuentasAml {
  ifpe: { id: Uuid; clabe: string; estado: EstadoCuentaInternaAml; saldo_disponible: Decimal; saldo_bloqueado: Decimal;
          retenido_aml: Decimal; creado_en: IsoDateTime } | null;
  sofom: { id: Uuid; estado: "ACTIVA" | "CONGELADA" | "CERRADA"; saldo_disponible: Decimal; saldo_bloqueado: Decimal;
           creado_en: IsoDateTime } | null;
}

/** One element of CalculoAml.factores (§2.6.3 step 4/5). */
export interface FactorAml {
  codigo: string; regla_id: Uuid; version: number; tipo: "PRIMARIA" | "MODIFICADOR";
  puntos: Decimal; permite_congelar: boolean; evidencia: Record<string, unknown> | null;
}
/** The aml.calcular output stored in aml.evaluaciones.factores (§2.6.3 step 8). */
export interface CalculoAml {
  version: number; parametros_id: number; ahora: IsoDateTime; nivel_cliente: "BAJO" | "MEDIO" | "ALTO";
  perfil: { nivel_riesgo_pld: "BAJO" | "MEDIO" | "ALTO"; es_pep: boolean; nacionalidad: string | null; pais_residencia: string | null;
            entidad_nacimiento: string | null; estado_domicilio: string | null; ingreso_mensual_estimado: Decimal | null;
            antiguedad_dias: number; es_interno: boolean };
  ventana: { desde: IsoDateTime; hasta: IsoDateTime; horas: number; entradas_n: number; entradas_monto: Decimal;
             salidas_n: number; salidas_monto: Decimal; operaciones_n: number; volumen: Decimal };
  factores: FactorAml[]; primarias: string[]; reglas_aplicadas: Uuid[];
  puntaje_bruto: Decimal; puntaje: Decimal; nivel: NivelRiesgoAml;
  dominante: string | null; dominante_regla_id: Uuid | null; congelar: boolean;
  relevante: boolean; regla_relevante_id: Uuid | null;
  transacciones_patron: Uuid[]; monto_patron: Decimal;
}

/** aml.evaluacion_json(id) */
export interface EvaluacionAml {
  id: Uuid; creado_en: IsoDateTime; cliente_id: Uuid; entidad: EntidadAml; sentido: SentidoMovimientoAml; canal: CanalAml;
  monto: Decimal; transaccion_id: Uuid | null; clave_operacion: string; contraparte: ContraparteAml;
  puntaje: Decimal | null; nivel: NivelRiesgoAml | null; resultado: ResultadoEvaluacionAml;
  motivo_bloqueo: "CONGELADO" | "PUNTAJE_CRITICO" | null; origen: OrigenEvaluacionAml; evaluacion_origen_id: Uuid | null;
  factores: CalculoAml | { error: string } | Record<string, never>;   // {} for blocked-while-frozen and markers
  reglas_aplicadas: Uuid[]; parametros_id: number | null; monto_retener: Decimal;
}

/** One row of aml.movimientos_cliente plus a held flag (staff view). */
export interface MovimientoAml {
  entidad: EntidadAml; transaccion_id: Uuid; sentido: SentidoMovimientoAml; canal: CanalAml; monto: Decimal;
  contraparte: string | null;      // text key of §2.6.2, e.g. "cuenta:012180001234567899"
  creado_en: IsoDateTime;
  retenido: boolean;               // a VIGENTE aml.retenciones row has transaccion_origen_id = transaccion_id
}

/** One aml.bitacora row. */
export interface BitacoraAml {
  id: number; ocurrido_en: IsoDateTime; evento: string; objeto: string; objeto_id: string | null;
  actor: PersonaRefAml | null; actor_tipo: ActorTipoAml;
  estado_anterior: string | null; estado_nuevo: string | null; motivo: string | null; datos: Record<string, unknown>;
}

/** aml.regla_json(id): every column flat, so `cambios` keys map 1:1. */
export interface ReglaAml {
  id: Uuid; codigo: string; nivel_cliente: NivelClienteReglaAml; version: number; nombre: string; descripcion: string;
  clase: ClaseReglaAml; sentido: SentidoReglaAml; tipo_reporte: "RELEVANTE" | TipoReporteAml | null;
  activa: boolean; puntos: Decimal; permite_congelar: boolean;
  umbral_monto: Decimal | null; banda_inferior: Decimal | null; frecuencia_min: number | null; ventana_horas: number | null;
  volumen_max: Decimal | null; operaciones_max: number | null; multiplo_ingreso: Decimal | null; porcentaje_min: Decimal | null;
  contrapartes_min: number | null; dias_antiguedad: number | null;
  paises_alto_riesgo: string[]; entidades_alto_riesgo: string[]; estados_alto_riesgo: string[];
  propuesta_id: Uuid | null; creado_en: IsoDateTime; desactivada_en: IsoDateTime | null;
}

/** aml.parametros_json(): the current version. */
export interface ParametrosAml {
  id: number; umbral_medio: Decimal; umbral_alto: Decimal; umbral_critico: Decimal; modo_observacion: boolean;
  sla_critica_horas: number; sla_congelamiento_horas: number; dias_reporte_inusual: number;
  horas_reporte_urgente: number; dias_aviso_plazo: number; alertar_desde: IsoDateTime;
  propuesta_id: Uuid | null; creado_en: IsoDateTime;
}

/** aml.propuesta_json(id) */
export interface PropuestaAml {
  id: Uuid; folio: number; tipo: TipoPropuestaAml; regla_codigo: string | null; nivel_cliente: NivelClienteReglaAml | null;
  cambios: Record<string, string | number | boolean | string[]>; justificacion: string;
  propuesta_por: PersonaRefAml; propuesta_en: IsoDateTime; estado: EstadoPropuestaAml;
  decidida_por: PersonaRefAml | null; decidida_en: IsoDateTime | null; comentario: string | null; resultado_id: string | null;
}

/** aml.resumen() */
export interface ResumenAml {
  pendientes: number; en_revision: number;
  abiertas_por_nivel: { BAJO: number; MEDIO: number; ALTO: number; CRITICO: number };   // PENDIENTE + EN_REVISION
  criticas_abiertas: number;
  congelamientos_activos: number; solicitudes_pendientes: number; propuestas_pendientes: number;
  sla_congelamiento_vencidos: number;   // ACTIVO, sla_vence_en < now, no PENDIENTE request
  reportes_por_vencer: number;          // open, or CONFIRMADO without folio_uif, with fecha_limite_reporte in [now, now + dias_aviso_plazo]
  reportes_vencidos: number;            // same set, fecha_limite_reporte < now
  notificaciones_sin_entregar: number; modo_observacion: boolean;
  ultimo_ciclo_en: IsoDateTime | null;  // aml.monitoreo_estado
  servidor_en: IsoDateTime;
}

/** aml.consultar_alerta(actor, id) (§2.9). */
export interface DetalleAlertaAml {
  alerta: AlertaAml & { detalles: Record<string, unknown>; dictamen_propuesto: string | null; legado_analista: string | null };
  evaluaciones: EvaluacionAml[];   // evaluacion_id plus aml.alerta_evaluaciones, creado_en ascending, max 50
  movimientos: MovimientoAml[];    // ids in detalles.transacciones resolved through aml.movimientos_cliente over
                                   // [timestamp - 30 days, now]; ids not found are omitted; creado_en ascending, max 50
  cliente: ClienteAml; cuentas: CuentasAml;
  congelamiento: CongelamientoAml | null;   // the client's ACTIVO freeze, else the alert's congelamiento_id, else null
  otras_alertas: AlertaAml[];      // other alerts of the client, folio descending, max 20
  historial: BitacoraAml[];        // rows with alerta_id = id or congelamiento_id = congelamiento.id; id descending, max 100
}

export interface AgregadoAml { entradas_n: number; entradas_monto: Decimal; salidas_n: number; salidas_monto: Decimal }
/** aml.consultar_cliente(actor, id) (§2.9). */
export interface RevisionClienteAml {
  cliente: ClienteAml; cuentas: CuentasAml;
  agregados: { h24: AgregadoAml; d7: AgregadoAml; d30: AgregadoAml };     // from aml.movimientos_cliente
  movimientos: MovimientoAml[];                                           // last 30 days, newest first, max 100
  ordenes_spei_pendientes: { id: Uuid; clave_rastreo: string; monto: Decimal; beneficiario_clabe: string;
    beneficiario_nombre: string; estado: "PENDIENTE" | "ENVIADA"; intentos_envio: number; creado_en: IsoDateTime }[];
  mutuos_vigentes: { id: Uuid; folio: number; principal: Decimal; fecha_vencimiento: IsoDate }[];
  creditos: { id: Uuid; folio: number; principal: Decimal; saldo_insoluto: Decimal;
    estado: "EN_FONDEO" | "VIGENTE" | "VENCIDO" | "LIQUIDADO" | "CASTIGADO"; fecha_vencimiento: IsoDate }[];
  alertas: AlertaAml[];                 // folio descending, max 50
  congelamientos: CongelamientoAml[];   // congelado_en descending
  relevantes_n: number;
}

/** Built in Rust from aml.notificaciones columns (no amounts). */
export interface NotificacionAml {
  id: number; creado_en: IsoDateTime; tipo: TipoNotificacionAml; prioridad: PrioridadAml;
  cliente_id: Uuid | null; alerta_id: Uuid | null; congelamiento_id: Uuid | null; solicitud_id: Uuid | null; propuesta_id: Uuid | null;
  resumen: string; entregada_en: IsoDateTime | null;
}

/** One aml.operaciones_relevantes row. */
export interface RelevanteAml {
  id: Uuid; cliente: PersonaRefAml; entidad: EntidadAml; transaccion_id: Uuid; sentido: SentidoAlertaAml;
  canal: CanalAml | null; monto: Decimal; trimestre: string; creado_en: IsoDateTime;
  reporte_folio: string | null; reportada_en: IsoDate | null;
}

export interface VerificacionBitacoraAml { valido: boolean; filas: number; sellos: number; primer_error: string | null }

// ---------- list wrappers, requests and responses (§4.2 GET/POST) ----------
export interface ListaAlertasAml { alertas: AlertaAml[]; siguiente_antes_de_folio: number | null; servidor_en: IsoDateTime }
export interface AmlAlertsQuery { estado?: string; nivel?: string; regla?: string; cliente_id?: Uuid; asignada?: "yo" | "nadie";
  antes_de_folio?: number; actualizadas_desde?: IsoDateTime; limite?: number }
export interface ListaCongelamientosAml { congelamientos: CongelamientoAml[]; siguiente_antes_de_folio: number | null }
export interface ListaSolicitudesAml { solicitudes: SolicitudAml[] }
export interface ListaNotificacionesAml { notificaciones: NotificacionAml[]; ultimo_id: number | null }
export interface ReglasAml { parametros: ParametrosAml; reglas: ReglaAml[]; propuestas_pendientes: PropuestaAml[] }
export interface ListaPropuestasAml { propuestas: PropuestaAml[] }
export interface ListaRelevantesAml { relevantes: RelevanteAml[]; siguiente_antes_de: IsoDateTime | null }
export interface ResolverAlertaInput { accion: AccionResolucionAml; dictamen?: string | null; tipo_reporte?: TipoReporteAml | null;
  urgente?: boolean; congelar?: boolean; tipo_levantamiento?: "LEVANTAR_Y_LIBERAR" | "LEVANTAR_CONSERVANDO_RETENCIONES" | null;
  clave_idempotencia: string }
export interface ResolucionAlertaAml { alerta: AlertaAml; congelamiento: CongelamientoAml | null; solicitud: SolicitudAml | null; idempotente: boolean }
export interface ReporteUifInput { folio_uif: string; reportada_en: IsoDate; clave_idempotencia: string }
export interface ReporteUifAml { alerta: AlertaAml; idempotente: boolean }
export interface CongelarClienteInput { motivo: string; alerta_id?: Uuid | null; clave_idempotencia: string }
export interface CongelamientoManualAml { congelamiento: CongelamientoAml; alerta: AlertaAml | null; ya_congelado: boolean; idempotente: boolean }
export interface SolicitudLevantamientoInput { tipo: TipoSolicitudAml; justificacion: string; clave_idempotencia: string }
export interface SolicitudCreadaAml { solicitud: SolicitudAml; congelamiento: CongelamientoAml; idempotente: boolean }
export interface DecisionInput { aprobar: boolean; comentario: string; clave_idempotencia: string }
export interface DecisionLevantamientoAml { solicitud: SolicitudAml; congelamiento: CongelamientoAml; alertas_resueltas: AlertaAml[];
  liberaciones: { retencion_id: Uuid; transaccion_id: Uuid; monto: Decimal }[]; idempotente: boolean }
export interface PropuestaInput { tipo: TipoPropuestaAml; regla_codigo?: string | null; nivel_cliente?: NivelClienteReglaAml | null;
  cambios: Record<string, string | number | boolean | string[]>; justificacion: string; clave_idempotencia: string }
export interface PropuestaCreadaAml { propuesta: PropuestaAml; idempotente: boolean }
export interface DecisionPropuestaAml { propuesta: PropuestaAml; regla: ReglaAml | null; parametros: ParametrosAml | null; idempotente: boolean }
