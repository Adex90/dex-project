import { passwordChangeBody } from "@/lib/security";
import { stepUpBody } from "@/lib/step-up";
import type { EmailProof } from "@/lib/first-factor";
import type { OrderRequest, PlanAction, PriceAlertRequest } from "@/types/market";
import type { DesignationRequest } from "@/types/beneficiaries";
import type { AssertionJSON, RegistrationJSON } from "@/types/passkeys";
import type { InactivityMinutes, PasswordChange } from "@/types/security";
import type { StepUpCredential } from "@/types/step-up";
import type { W8benCertification } from "@/types/taxes";
import type { CalendarScope } from "@/types/calendar";
import type { FxConvertRequest } from "@/types/fx";
import type { GoldConvertRequest, GoldPaymentRequest } from "@/types/gold";
import type {
  AttestationInput,
  BarBatchInput,
  CustodyConsole,
  CustodyRequest,
  CustodyRequestInput,
  CustodyReview,
  CustodyTrustDetail,
  WithdrawalInput,
} from "@/types/gold-custody";
import type {
  CompanyDocument,
  CompanyDocumentInput,
  RepresentativeChange,
  RepresentativeChangeInput,
} from "@/types/representative";
import { ACTIVITY_PAGE } from "@/lib/activity";
import { NOTIFICATIONS_PAGE } from "@/lib/notifications";
import type { ActivityFilter } from "@/types/activity";
import type { InvestorProfileAnswers } from "@/types/investor-profile";
import type { MarkReadRequest, NotificationCategory } from "@/types/notifications";
import type { DepositClaimRequest } from "@/types/deposit-claims";
import type {
  AclaracionEnCola,
  CambioAclaracionInput,
  CambioPorAprobar,
  CambioReclamoInput,
  CasoAclaracion,
  CasoKyc,
  CasoReclamo,
  DictamenKycInput,
  ExpedienteEnRevision,
  NotaPorAprobar,
  PlantillaNota,
  ReclamoDeposito,
  RetiroFactor,
  RetiroFactorInput,
} from "@/types/operations";
import type { SpeiClarificationRequest } from "@/types/transfers";
import type { LinkAccountRequest, WithdrawalRequest } from "@/types/wealth";

import { request, requestFile, requestText } from "./client";
import type {
  AmlAlertsQuery,
  Cliente,
  ConfiguracionMfa,
  CongelamientoManualAml,
  CongelarClienteInput,
  CorteReserva,
  DatosEmpresaInput,
  DatosGuardados,
  DatosPersonalesInput,
  DecisionInput,
  DecisionLevantamientoAml,
  DecisionPropuestaAml,
  Declaraciones,
  DetalleAlertaAml,
  EnvioVerificacion,
  EstadoReservaVista,
  InventarioCorte,
  IsoDateTime,
  ListaAlertasAml,
  ListaCongelamientosAml,
  ListaNotificacionesAml,
  ListaPropuestasAml,
  ListaRelevantesAml,
  ListaSolicitudesAml,
  Movimiento,
  AceptacionContrato,
  BeneficiarioControlador,
  CasoEmpresa,
  CodigoContrato,
  ContratoLegal,
  PendingAgreements,
  DictamenEmpresaInput,
  EmpresaEnRevision,
  OperacionDelegada,
  PapelEnEmpresa,
  PapelPropio,
  SignedAgreement,
  SolicitudBeneficiarioControlador,
  VistaActuacion,
  VistaBeneficiariosControladores,
  PlazoTasa,
  PropuestaCreadaAml,
  PropuestaInput,
  PruebaReserva,
  ReglasAml,
  RegistroInput,
  RegistroRespuesta,
  ReporteUifAml,
  ReporteUifInput,
  ResolucionAlertaAml,
  ResolverAlertaInput,
  ResultadoLogin,
  ResultadoLiquidacion,
  ResultadoMutuo,
  ResultadoVerificacionPrueba,
  ResumenAml,
  RevisionClienteAml,
  SolicitudCreadaAml,
  SolicitudLevantamientoInput,
  SolicitudPago,
  SolicitudPapel,
  SolicitudVerificacion,
  Tablero,
  TransaccionIfpe,
  Uuid,
  VerificacionBitacoraAml,
  VistaEmpresa,
  VistaExpediente,
  VistaUsuarios,
} from "./types";

const AML = "/api/v1/aml";
const OPS = "/api/v1/operaciones";
/** Orders per page of the order history (the backend allows 1 to 100). */
export const ORDER_HISTORY_PAGE = 25;

/** What completes a sign-in after the password. */
export type SecondStep = { code: string } | { recoveryCode: string } | { ceremonyId: string; credential: AssertionJSON };

/** One function per backend route used by the client app (see backend/src/routes). */
export const api = {
  register: (input: RegistroInput) =>
    request<RegistroRespuesta>("/api/v1/auth/registro", { method: "POST", body: input }),

  login: (email: string, password: string) =>
    request<ResultadoLogin>("/api/v1/auth/login", { method: "POST", body: { email, password } }),

  /** The sign-in's second step: the authenticator code, a recovery code (migration 0027) or a passkey (0040). */
  verifyMfa: (tokenMfa: string, second: SecondStep) =>
    request<ResultadoLogin>("/api/v1/auth/verify-mfa", {
      method: "POST",
      body: {
        token_mfa: tokenMfa,
        ...("code" in second
          ? { codigo: second.code }
          : "recoveryCode" in second
            ? { codigo_recuperacion: second.recoveryCode }
            : { passkey: { ceremony_id: second.ceremonyId, credential: second.credential } }),
      },
    }),

  /** Opens the second step with a passkey; validate with `parseCeremony`. */
  mfaPasskeyStart: (tokenMfa: string) =>
    request<unknown>("/api/v1/auth/mfa/passkey", { method: "POST", body: { token_mfa: tokenMfa } }),

  /** The removal of lost sign-in factors support is processing, or null (migration 0040). */
  factorRecovery: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/auth/factor-recovery", { token, signal }),

  /** The account's owner stops it: their factors stay as they are (204). */
  cancelFactorRecovery: (token: string, id: string) =>
    request<null>(`/api/v1/auth/factor-recovery/${encodeURIComponent(id)}/cancel`, { method: "POST", token }),

  // Passkeys and recovery codes (migration 0027). Each ceremony is validated
  // with `parseCeremony` before its options reach `navigator.credentials`.

  /** Opens a passkey sign-in (no email: the device offers the passkeys it holds for this site). */
  passkeySignInStart: () => request<unknown>("/api/v1/auth/passkeys/login/start", { method: "POST", body: {} }),

  /** Signs in with the passkey's signature: a session, like `login`. */
  passkeySignInFinish: (ceremonyId: string, credential: AssertionJSON) =>
    request<ResultadoLogin>("/api/v1/auth/passkeys/login/finish", {
      method: "POST",
      body: { ceremony_id: ceremonyId, credential },
    }),

  /** The client's active passkeys; validate with `parsePasskeyList`. */
  passkeys: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/auth/passkeys", { token, signal }),

  /**
   * Opens adding a passkey (needs a fresh step-up: 403 STEP_UP_REQUERIDO
   * otherwise). The account's first one also needs `proof`, the emailed code.
   */
  passkeyRegisterStart: (token: string, proof?: EmailProof) =>
    request<unknown>("/api/v1/auth/passkeys/register/start", { method: "POST", token, body: proof }),

  /** Saves the new passkey under `name`; validate with `parseNewPasskey`. */
  passkeyRegisterFinish: (token: string, ceremonyId: string, name: string, credential: RegistrationJSON) =>
    request<unknown>("/api/v1/auth/passkeys/register/finish", {
      method: "POST",
      token,
      body: { ceremony_id: ceremonyId, name, credential },
    }),

  /** Removes a passkey (204; needs a fresh step-up); 404 when it was already gone. */
  revokePasskey: (token: string, passkeyId: string) =>
    request<null>(`/api/v1/auth/passkeys/${encodeURIComponent(passkeyId)}/revoke`, { method: "POST", token }),

  /** Opens a step-up with a passkey: only this client's passkeys may answer. */
  stepUpPasskeyStart: (token: string) => request<unknown>("/api/v1/auth/step-up/passkey", { method: "POST", token }),

  /** How many recovery codes are left; validate with `parseRecoveryStatus`. */
  recoveryCodes: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/auth/recovery-codes", { token, signal }),

  /** Eight new codes, shown once (needs a fresh step-up); validate with `parseRecoveryCodes`. */
  generateRecoveryCodes: (token: string) =>
    request<unknown>("/api/v1/auth/recovery-codes/generate", { method: "POST", token }),

  /**
   * Emails the code that adds an account's first passkey or authenticator app;
   * validate with `parseEmailCodeSent`. From a session it needs a fresh step-up.
   */
  sendEmailCode: (as: { token: string } | { challenge: string }) =>
    request<unknown>("/api/v1/auth/mfa/email-code", { method: "POST", ...as }),

  /**
   * `token`: the enrollment token from sign-in, or a session's own token (with
   * a fresh step-up). `proof`: the emailed code, when it is the first factor.
   */
  mfaSetup: (as: { token: string } | { challenge: string }, proof?: EmailProof) =>
    request<ConfiguracionMfa>("/api/v1/auth/mfa/setup", { method: "POST", ...as, body: proof }),

  mfaEnable: (as: { token: string } | { challenge: string }, codigo: string) =>
    request<ResultadoLogin>("/api/v1/auth/mfa/enable", { method: "POST", ...as, body: { codigo } }),

  /** Always answers the same, whether or not the email has an account. */
  forgotPassword: (email: string) =>
    request<{ estado: string; mensaje: string }>("/api/v1/auth/password/forgot", { method: "POST", body: { email } }),

  resetPassword: (token: string, password: string) =>
    request<{ estado: "OK" }>("/api/v1/auth/password/reset", { method: "POST", body: { token, password } }),

  // Security Center (migration 0019): every session is a row on the server.

  /** Ends this session on the server (204): its token stops working at once. */
  logout: (token: string) =>
    request<null>("/api/v1/auth/logout", { method: "POST", token, keepalive: true }),

  /** The signed-in devices; validate with `parseDeviceSessions`. */
  sessions: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/auth/sessions", { token, signal }),

  /** Signs one device out (204); 404 when it had already ended. */
  revokeSession: (token: string, sessionId: string) =>
    request<null>(`/api/v1/auth/sessions/${encodeURIComponent(sessionId)}/revoke`, { method: "POST", token }),

  /** Signs every other device out; validate with `parseRevokedCount`. */
  revokeOtherSessions: (token: string) =>
    request<unknown>("/api/v1/auth/sessions/revoke-others", { method: "POST", token }),

  /** Current password (and authenticator code, with two-step verification on); signs other devices out. */
  changePassword: (token: string, change: PasswordChange) =>
    request<unknown>("/api/v1/auth/password/change", { method: "POST", token, body: passwordChangeBody(change) }),

  /** Whether this operator must replace their initial password before changing anything. */
  passwordStatus: (token: string, signal?: AbortSignal) =>
    request<{ cambio_requerido: boolean }>("/api/v1/auth/password/status", { token, signal }),

  /** How this session confirms a sensitive action, and its open window; validate with `parseStepUpStatus`. */
  stepUpStatus: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/auth/step-up", { token, signal }),

  /**
   * Confirms the passkey, the authenticator code, a recovery code or the
   * password (the method `stepUpStatus` names) and opens a 5-minute window on
   * this session; validate with `parseStepUpWindow`. A wrong code or password
   * counts toward the sign-in lockout.
   */
  stepUp: (token: string, credential: StepUpCredential) =>
    request<unknown>("/api/v1/auth/step-up", { method: "POST", token, body: stepUpBody(credential) }),

  /** The security log, newest first; validate with `parseSecurityEvents`. */
  securityEvents: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/auth/security/events", { token, signal }),

  /** Inactivity timeout and two-step status; validate with `parseSecurityPreferences`. */
  securityPreferences: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/auth/security/preferences", { token, signal }),

  saveSecurityPreferences: (token: string, inactivityMinutes: InactivityMinutes) =>
    request<unknown>("/api/v1/auth/security/preferences", {
      method: "POST",
      token,
      body: { inactividad_minutos: inactivityMinutes },
    }),

  dashboard: (token: string, signal?: AbortSignal) => request<Tablero>("/api/v1/tablero", { token, signal }),

  /**
   * The Sovereign Vault snapshot (src/types/vault.ts). Untyped on purpose:
   * `useVaultStore.load` validates the body before anything renders it.
   */
  vault: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/vault", { token, signal }),

  /**
   * The market catalog: every asset that can be quoted and traded now.
   * Untyped on purpose: `parseMarketCatalog` validates it before it is stored.
   */
  marketAssets: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/market/assets", { token, signal }),

  /**
   * A market quote: the asset and its price history (src/types/market.ts).
   * Untyped on purpose: `parseMarketQuote` validates the body before it renders.
   */
  marketQuote: (token: string, ticker: string, signal?: AbortSignal) =>
    request<unknown>(`/api/v1/market/quote/${encodeURIComponent(ticker)}`, { token, signal }),

  /**
   * Places an order. A market order is sent without `order_type` (what the
   * endpoint reads as market) and answers an `OrderReceipt`, filled at the
   * current price; a limit or stop order carries its type and price and
   * answers a `PendingOrder`, waiting with its cash or units held (or filled
   * at once, when a limit is already reachable); a savings plan carries its
   * frequency and answers the `SavingsPlan`, its first purchase made (or
   * skipped). 201 for a new order, 200 when the idempotency key repeats the
   * same one. Untyped on purpose: `parseOrderReceipt`, `parsePendingOrder`
   * and `parseSavingsPlan` validate the answer.
   */
  placeOrder: (token: string, order: OrderRequest) =>
    request<unknown>("/api/v1/market/order", { method: "POST", token, body: orderBody(order) }),

  /**
   * The client's limit and stop orders still waiting for their price, newest
   * first. Untyped on purpose: `parsePendingOrders` validates the list.
   */
  pendingOrders: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/market/orders/pending", { token, signal }),

  /**
   * Cancels a pending limit or stop order: its cash or units are released.
   * Repeating it answers the same cancelled order; one that already filled or
   * was rejected is 409 `ORDEN_NO_PENDIENTE`. Untyped on purpose:
   * `parsePendingOrder` validates the answer.
   */
  cancelOrder: (token: string, orderId: string) =>
    request<unknown>(`/api/v1/market/orders/${encodeURIComponent(orderId)}/cancel`, { method: "POST", token }),

  /**
   * The client's active and paused savings plans, newest first, with their
   * next dates and what they bought. Untyped on purpose: `parseSavingsPlans`
   * validates the list.
   */
  savingsPlans: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/market/savings-plans", { token, signal }),

  /**
   * Pauses, resumes or cancels a savings plan and answers it as it stands.
   * Repeating an action answers the same plan; a cancelled plan is 409
   * `PLAN_CANCELADO` to pause or resume. Untyped on purpose:
   * `parseSavingsPlan` validates the answer.
   */
  changeSavingsPlan: (token: string, planId: string, action: PlanAction) =>
    request<unknown>(`/api/v1/market/savings-plans/${encodeURIComponent(planId)}/${action}`, {
      method: "POST",
      token,
    }),

  /**
   * One page of the client's order history, newest first: every filled order
   * (market, limit, stop and savings plan purchases) and every limit or stop
   * order cancelled or rejected. `cursor` is the previous page's
   * `next_cursor`. Untyped on purpose: `parseOrderHistory` validates it.
   */
  orderHistory: (token: string, cursor: string | null, signal?: AbortSignal) => {
    const query = new URLSearchParams({ limit: String(ORDER_HISTORY_PAGE) });
    if (cursor !== null) query.set("cursor", cursor);
    return request<unknown>(`/api/v1/market/orders/history?${query}`, { token, signal });
  },

  /**
   * The assets the client follows, newest first, each with its catalog
   * listing. Untyped on purpose: `parseWatchlist` validates the list.
   */
  watchlist: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/market/watchlist", { token, signal }),

  /**
   * Follows or unfollows an asset. The body asks for the state, so repeating
   * it changes nothing (a retry is safe). Untyped on purpose:
   * `parseWatchState` validates the answer.
   */
  setWatched: (token: string, ticker: string, watched: boolean) =>
    request<unknown>(`/api/v1/market/watchlist/${encodeURIComponent(ticker)}/toggle`, {
      method: "POST",
      token,
      body: { watched },
    }),

  /**
   * The client's price alerts: the active ones and those reached in the last
   * 30 days. Untyped on purpose: `parsePriceAlerts` validates the list.
   */
  priceAlerts: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/market/alerts", { token, signal }),

  /**
   * Sets a price target. 201 for a new one, 200 when the idempotency key
   * repeats the same one; a target the price is already at is 422
   * `AVISO_YA_ALCANZADO`. Untyped on purpose: `parsePriceAlert` validates it.
   */
  createPriceAlert: (token: string, body: PriceAlertRequest) =>
    request<unknown>("/api/v1/market/alerts", { method: "POST", token, body }),

  /**
   * Cancels an active price alert. Repeating it answers the same one; one
   * already reached is 409 `AVISO_DISPARADO`.
   */
  cancelPriceAlert: (token: string, alertId: string) =>
    request<unknown>(`/api/v1/market/alerts/${encodeURIComponent(alertId)}/cancel`, { method: "POST", token }),

  /**
   * The client's bank accounts linked for withdrawals, all in their own name,
   * the verifications of new ones (in flight or from the last 7 days), the
   * limits and whether linking is open. In demo mode the first call links one
   * (BBVA México, ending in 1234). Untyped on purpose: `parseLinkedAccounts`
   * validates the answer.
   */
  linkedAccounts: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/linked-accounts", { token, signal }),

  /**
   * Links a bank account in the client's name (migration 0034): 1 cent goes
   * to the CLABE by SPEI and the account links once the receiving bank
   * confirms the holder is the client. Needs a fresh "Confirm it's you"
   * (403 `STEP_UP_REQUERIDO` otherwise, nothing sent). 201 with a new
   * verification; 200 with the same one when that CLABE is already being
   * verified. Untyped on purpose: `parseLinkReceipt` validates the answer.
   */
  linkAccount: (token: string, body: LinkAccountRequest) =>
    request<unknown>("/api/v1/wealth/linked-accounts/link", { method: "POST", token, body }),

  /**
   * Unlinks a bank account for good (Step-Up as above): withdrawals already
   * on their way still arrive; linking it again takes a new verification.
   * Repeating it answers the same. Untyped on purpose: `parseRetiredAccount`
   * validates the answer.
   */
  retireLinkedAccount: (token: string, accountId: string) =>
    request<unknown>(`/api/v1/wealth/linked-accounts/${encodeURIComponent(accountId)}/retire`, {
      method: "POST",
      token,
    }),

  /**
   * Withdraws available cash (never cash held by open orders) to a linked
   * account by SPEI: it leaves the available cash at once and stays
   * "processing" until the network settles it. 201 for a new withdrawal, 200
   * when the idempotency key repeats one. Untyped on purpose:
   * `parseWithdrawalReceipt` validates the answer.
   */
  withdraw: (token: string, body: WithdrawalRequest) =>
    request<unknown>("/api/v1/wealth/withdraw", { method: "POST", token, body }),

  /**
   * The client's USD/MXN quote (migration 0030): mid, bid, ask, the spread
   * per side and until when it holds. The same unused quote comes back while
   * it has time left. Untyped on purpose: `parseFxQuote` validates it.
   */
  fxQuote: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/wealth/fx/quote", { token, signal }),

  /**
   * Converts at a quote, instantly: 201 with the receipt, 200 when the
   * idempotency key repeats the same conversion. It runs only if the backend's
   * credit is exactly `expected_credit`. Untyped on purpose: `parseFxReceipt`
   * validates the receipt.
   */
  fxConvert: (token: string, body: FxConvertRequest) =>
    request<unknown>("/api/v1/wealth/fx/convert", { method: "POST", token, body }),

  /**
   * Allocated gold (migration 0036): the client's gold, its value, its price
   * and the custody fee in force. Untyped on purpose: `parseGoldAccount`
   * validates it.
   */
  goldAccount: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/ifpe/oro/cuenta", { token, signal }),

  /** A gold price held for the client for a short while. `parseGoldQuote` validates it. */
  goldQuote: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/ifpe/oro/cotizacion", { token, signal }),

  /**
   * Buys or sells gold at a quote: 201 with the receipt, 200 when the
   * idempotency key repeats the same trade. It runs only if the backend's
   * credit is exactly `expected_credit`. `parseGoldReceipt` validates it.
   */
  goldConvert: (token: string, body: GoldConvertRequest) =>
    request<unknown>("/api/v1/ifpe/oro/convertir", { method: "POST", token, body }),

  /**
   * What paying `amount` pesos by SPEI with gold would do at this quote: the
   * gold sold and the disposition it would record for the SAT.
   * `parseGoldPaymentPreview` validates it.
   */
  goldPaymentPreview: (token: string, quoteId: string, amount: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/gold/pay-spei/preview", {
      token,
      signal,
      query: { quote_id: quoteId, amount },
    }),

  /**
   * Pays pesos by SPEI with gold, in one transaction: sells exactly the gold
   * the preview showed, records its disposition and sends the transfer.
   * Asks to confirm it's you first (step-up). `parseGoldPaymentReceipt`
   * validates the receipt.
   */
  goldPay: (token: string, body: GoldPaymentRequest) =>
    request<unknown>("/api/v1/wealth/gold/pay-spei", { method: "POST", token, body }),

  /**
   * The corporate events calendar (migration 0031): the market's dividends,
   * quarterly reports, maturities and coupons, and the client's own
   * fixed-term maturities. Untyped on purpose: `parseCalendar` validates it.
   */
  corporateEvents: (token: string, scope: CalendarScope, signal?: AbortSignal) =>
    request<unknown>("/api/v1/market/corporate-events", { token, signal, query: { scope } }),

  /**
   * The client's SPEI transfers, in and out, newest first, a page at a time
   * (`cursor` from the previous page; null for the first). Untyped on
   * purpose: `parseSpeiTransfers` validates each page.
   */
  speiTransfers: (token: string, cursor: string | null, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/spei/transfers", {
      token,
      signal,
      query: { limit: SPEI_TRANSFERS_PAGE, cursor: cursor ?? undefined },
    }),

  /**
   * One SPEI transfer, by its id or by the id of a ledger movement it made
   * (an order's charge or refund, a deposit's credit); 404 when it is not the
   * client's. Validate with `parseTrackedTransfer`.
   */
  speiTransfer: (token: string, id: string, signal?: AbortSignal) =>
    request<unknown>(`/api/v1/wealth/spei/transfers/${encodeURIComponent(id)}`, { token, signal }),

  /**
   * The client's notifications, newest first, a page at a time (`cursor`
   * from the previous page; null for the first), filtered by category.
   * Untyped on purpose: `parseNotifications` validates each page.
   */
  notifications: (token: string, category: NotificationCategory, cursor: string | null, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/notifications", {
      token,
      signal,
      query: { category, limit: NOTIFICATIONS_PAGE, cursor: cursor ?? undefined },
    }),

  /**
   * Marks one notification as read (`id`), or every one the client can see
   * (no `id`). Answers with how many it marked and the counts already
   * updated; `parseMarkReadResult` validates it.
   */
  markNotificationsRead: (token: string, id?: string) =>
    request<unknown>("/api/v1/wealth/notifications/read", {
      method: "POST",
      token,
      body: id === undefined ? {} : ({ id } satisfies MarkReadRequest),
    }),

  /**
   * The client's investor profile: the current version, the history, the
   * chain as the server re-computed it and the guidance by asset class.
   * Untyped on purpose: `parseInvestorProfile` validates it.
   */
  investorProfile: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/kyc/investor-profile", { token, signal }),

  /**
   * Answers the questionnaire (verified clients): 201 with a new version, 200
   * when they are the answers already on record. The database computes the
   * score and the tier; the answer is the whole profile again.
   */
  submitInvestorProfile: (token: string, answers: InvestorProfileAnswers) =>
    request<unknown>("/api/v1/kyc/investor-profile", { method: "POST", token, body: answers }),

  /**
   * The client's financial activity, newest first, a page at a time
   * (`cursor` from the previous page; null for the first), filtered by
   * category, with the totals of the same snapshot. Untyped on purpose:
   * `parseActivity` validates each page.
   */
  activity: (token: string, filter: ActivityFilter, cursor: string | null, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/activity", {
      token,
      signal,
      query: { category: filter, limit: ACTIVITY_PAGE, cursor: cursor ?? undefined },
    }),

  /** The client's SPEI clarifications, newest first, with their history. Validate with `parseSpeiClarifications`. */
  speiClarifications: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/spei/disputes", { token, signal }),

  /**
   * Opens a clarification on one of the client's SPEI transfers: 201 for a
   * new one, 200 when the idempotency key repeats it. 409
   * `ACLARACION_ACTIVA` when the transfer already has one open, 422
   * `ACLARACION_VENCIDA` past 90 days and `LIMITE_ACLARACIONES` with 10 open.
   * Untyped on purpose: `parseClarification` validates the answer.
   */
  openSpeiClarification: (token: string, body: SpeiClarificationRequest) =>
    request<unknown>("/api/v1/wealth/spei/disputes", { method: "POST", token, body }),

  /** The client's claims for deposits that never arrived, newest first. Validate with `parseDepositClaims`. */
  depositClaims: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/spei/deposit-claims", { token, signal }),

  /**
   * Looks for the deposit in the client's account and, if it is not there,
   * opens a claim (201; 200 when found or when the key repeats one). 409
   * `RECLAMO_ACTIVO` when that deposit already has one. Validate with
   * `parseDepositClaimResult`.
   */
  openDepositClaim: (token: string, body: DepositClaimRequest) =>
    request<unknown>("/api/v1/wealth/spei/deposit-claims", { method: "POST", token, body }),

  /**
   * The Document Inbox: monthly account statements and a trade confirmation
   * for every executed order, derived from the hash-chained ledgers, newest
   * first. Untyped on purpose: `parseDocumentList` validates the answer.
   */
  documents: (token: string, signal?: AbortSignal) => request<unknown>("/api/v1/wealth/documentos", { token, signal }),

  /** One document ("co_<order id>" or "ec_<YYYY-MM>"); 404 when it is not the client's. Validate with `parseDocument`. */
  document: (token: string, id: string, signal?: AbortSignal) =>
    request<unknown>(`/api/v1/wealth/documentos/${encodeURIComponent(id)}`, { token, signal }),

  /**
   * The same document as a PDF written by the server: exact figures, the
   * SHA-256 of its JSON (also in `X-Document-Digest`) and the Proof-of-Reserve
   * seal. Check it with `readPdf` before saving.
   */
  documentPdf: (token: string, id: string, signal?: AbortSignal) =>
    requestFile(`/api/v1/wealth/documentos/${encodeURIComponent(id)}/pdf`, {
      token,
      signal,
      accept: "application/pdf",
    }),

  /**
   * The Tax Center for a fiscal year (the current one by default): the fiscal
   * profile, the W-8BEN and the year's summary. Validate with `parseTaxCenter`.
   */
  taxCenter: (token: string, year?: number, signal?: AbortSignal) =>
    request<unknown>("/api/v1/wealth/impuestos", { token, signal, query: { year } }),

  /** Certifies or renews the W-8BEN (201); validate the answer with `parseW8benState`. */
  certifyW8ben: (token: string, body: W8benCertification) =>
    request<unknown>("/api/v1/wealth/impuestos/w8ben", { method: "POST", token, body }),

  /** The year's accounting export (RFC 4180 CSV); reconcile it with `verifyExport` before saving. */
  taxExport: (token: string, year: number, signal?: AbortSignal) =>
    requestText("/api/v1/wealth/impuestos/export.csv", { token, signal, query: { year } }),

  /**
   * The year's Constancia de Retenciones as a PDF written by the server (the
   * ISR withheld on each fixed-term contract paid in the year). Check it with
   * `readPdf` before saving.
   */
  taxCertificatePdf: (token: string, year: number, signal?: AbortSignal) =>
    requestFile("/api/v1/wealth/impuestos/constancia.pdf", {
      token,
      signal,
      query: { year },
      accept: "application/pdf",
    }),

  movements: (token: string, params: { limit?: number; before?: number } = {}, signal?: AbortSignal) =>
    request<TransaccionIfpe[]>("/api/v1/ifpe/movimientos", {
      token,
      signal,
      query: { limite: params.limit, antes_de: params.before },
    }),

  simulatedDeposit: (token: string, monto: string, clave_idempotencia: string) =>
    request<Movimiento>("/api/v1/ifpe/depositos/simulados", {
      method: "POST",
      token,
      body: { monto, clave_idempotencia },
    }),

  rates: () => request<PlazoTasa[]>("/api/v1/sofom/tasas"),

  /** IFPE -> SOFOM bridge: locks vault funds into a fixed-term mutuum contract. */
  invest: (token: string, body: { monto: string; plazo_dias: number; clave_idempotencia: string }) =>
    request<ResultadoMutuo>("/api/v1/sofom/mutuos", { method: "POST", token, body }),

  settle: (token: string, contractId: string) =>
    request<ResultadoLiquidacion>(`/api/v1/sofom/mutuos/${encodeURIComponent(contractId)}/liquidar`, {
      method: "POST",
      token,
    }),

  reserveStatus: (signal?: AbortSignal) => request<EstadoReservaVista>("/api/v1/reserva/estado", { signal }),

  reserveProof: (token: string) => request<PruebaReserva>("/api/v1/reserva/prueba", { token }),

  /** Public copy of a published cut, fetched without credentials. */
  publicCut: (id: string) => request<CorteReserva>(`/api/v1/reserva/cortes/${encodeURIComponent(id)}`),

  /** The bars in custody that back a cut's gold, by trust, fetched without credentials (0036). */
  cutBars: (id: string, signal?: AbortSignal) =>
    request<InventarioCorte>(`/api/v1/reserva/cortes/${encodeURIComponent(id)}/lingotes`, { signal }),

  /** The latest published cut (public): its roots, totals and anchors. */
  latestCut: (signal?: AbortSignal) => request<CorteReserva>("/api/v1/reserva/cortes/ultimo", { signal }),

  verifyProof: (proof: PruebaReserva) =>
    request<ResultadoVerificacionPrueba>("/api/v1/reserva/verificar", {
      method: "POST",
      body: {
        corte_id: proof.corte.id,
        hoja: proof.hoja,
        ruta: proof.ruta,
        // Only with positions: a backend from before migration 0018 refuses unknown fields.
        ...(proof.posiciones?.length
          ? { posiciones: proof.posiciones.map((p) => ({ hoja: p.hoja, ruta: p.ruta })) }
          : {}),
        // Likewise the dollars (migration 0030).
        ...(proof.divisas?.length ? { divisas: proof.divisas.map((d) => ({ hoja: d.hoja, ruta: d.ruta })) } : {}),
        // And the gold (migration 0036).
        ...(proof.oro ? { oro: { hoja: proof.oro.hoja, ruta: proof.oro.ruta } } : {}),
      },
    }),

  /** The signed-in client (its `estatus_kyc` tells a SUSPENDIDO client from a rejected one). */
  me: (token: string, signal?: AbortSignal) => request<Cliente>("/api/v1/yo", { token, signal }),

  /** The customer's KYC file: state, attempts left and the last biometric result. */
  kycFile: (token: string, signal?: AbortSignal) =>
    request<VistaExpediente>("/api/v1/kyc/expediente", { token, signal }),

  /** Step 1: personal data and address (only while the file is PENDIENTE). */
  /** The answers missing from a file verified before 0017 (201); 409 when none is missing. */
  kycDeclare: (token: string, body: Declaraciones) =>
    request<VistaExpediente>("/api/v1/kyc/declaraciones", { method: "POST", token, body }),

  kycSaveProfile: (token: string, body: DatosPersonalesInput) =>
    request<DatosGuardados>("/api/v1/kyc/perfil", { method: "POST", token, body }),

  /**
   * Steps 2-3: credential + selfie frames. Resolves on 200 (`resultado` set)
   * and on 202 (`resultado: null`: the provider answers later, poll kycFile).
   */
  kycVerify: (token: string, body: SolicitudVerificacion, signal?: AbortSignal) =>
    request<EnvioVerificacion>("/api/v1/kyc/verificar", { method: "POST", token, body, signal }),

  /** A company's record (persona moral, migration 0036): its state and its legal representative's answer. */
  companyFile: (token: string, signal?: AbortSignal) =>
    request<VistaEmpresa>("/api/v1/kyc/empresa", { token, signal }),

  /** Files (201) or corrects (200) the company's record: either way it goes (back) to the KYC desk. */
  companySave: (token: string, body: DatosEmpresaInput) =>
    request<VistaEmpresa>("/api/v1/kyc/empresa", { method: "POST", token, body }),

  /** A company's treasury roles (its own session), or an individual's roles in companies, invitations included. */
  treasuryRoles: (token: string, signal?: AbortSignal) =>
    request<VistaUsuarios>("/api/v1/empresa/usuarios", { token, signal }),

  /**
   * A verified company offers a role to a registered individual, who accepts it from their own session
   * (201; 200 with the same role if they already had it). Needs a fresh check (step-up).
   */
  grantTreasuryRole: (token: string, body: SolicitudPapel) =>
    request<PapelEnEmpresa>("/api/v1/empresa/usuarios", { method: "POST", token, body }),

  /** The company revokes a pending or accepted role (not its legal representative's). Needs a fresh check. */
  revokeTreasuryRole: (token: string, id: Uuid) =>
    request<PapelEnEmpresa>(`/api/v1/empresa/usuarios/${encodeURIComponent(id)}/revocar`, { method: "POST", token }),

  /** The individual accepts (needs their verified identity) or declines a pending role. */
  answerTreasuryRole: (token: string, id: Uuid, accept: boolean) =>
    request<PapelPropio>(
      `/api/v1/empresa/usuarios/${encodeURIComponent(id)}/${accept ? "aceptar" : "rechazar"}`,
      { method: "POST", token },
    ),

  /** Acting for a company (X-Empresa-Id, lib/acting-for.ts): the company, the person's role and limits. */
  companyActing: (token: string, signal?: AbortSignal) =>
    request<VistaActuacion>("/api/v1/empresa/actuacion", { token, signal }),

  /** What each person did for the company from their own sign-in, newest first. */
  companyOperations: (token: string, signal?: AbortSignal) =>
    request<OperacionDelegada[]>("/api/v1/empresa/operaciones", { token, signal, query: { limite: 100 } }),

  /** A company's payments that wait for a second person (migration 0038), then the decided ones. */
  paymentApprovals: (token: string, signal?: AbortSignal) =>
    request<SolicitudPago[]>("/api/v1/empresa/aprobaciones", { token, signal }),

  /**
   * Another treasury admin approves it, which pays it at once. `huella` is the digest of what is on screen.
   * Needs a fresh check (step-up). A refused payment (no balance, over a limit) closes the request as failed.
   */
  approvePayment: (token: string, id: Uuid, huella: string) =>
    request<SolicitudPago>(`/api/v1/empresa/aprobaciones/${encodeURIComponent(id)}/aprobar`, {
      method: "POST",
      token,
      body: { huella },
    }),

  rejectPayment: (token: string, id: Uuid, motivo: string) =>
    request<SolicitudPago>(`/api/v1/empresa/aprobaciones/${encodeURIComponent(id)}/rechazar`, {
      method: "POST",
      token,
      body: { motivo },
    }),

  /** Only whoever submitted it, while it waits. */
  cancelPayment: (token: string, id: Uuid) =>
    request<SolicitudPago>(`/api/v1/empresa/aprobaciones/${encodeURIComponent(id)}/cancelar`, { method: "POST", token }),

  /** A company's beneficial owners (migration 0037), current and removed. */
  beneficialOwners: (token: string, signal?: AbortSignal) =>
    request<VistaBeneficiariosControladores>("/api/v1/kyc/empresa/beneficiarios-controladores", { token, signal }),

  /** Registers one (201). The company's sign-in or its treasury admin's; needs a fresh check (step-up). */
  addBeneficialOwner: (token: string, body: SolicitudBeneficiarioControlador) =>
    request<BeneficiarioControlador>("/api/v1/kyc/empresa/beneficiarios-controladores", { method: "POST", token, body }),

  /** Removes one, with the reason (nothing is deleted: the removal is recorded). Needs a fresh check. */
  removeBeneficialOwner: (token: string, id: Uuid, motivo: string) =>
    request<BeneficiarioControlador>(
      `/api/v1/kyc/empresa/beneficiarios-controladores/${encodeURIComponent(id)}/baja`,
      { method: "POST", token, body: { motivo } },
    ),

  /** The version in force of each legal agreement, in full (public). */
  legalContracts: (signal?: AbortSignal) => request<ContratoLegal[]>("/api/v1/legal/contratos", { signal }),

  /** Accepts the version in force, echoing its version and SHA-256 (409 if the text changed). Needs a fresh check. */
  acceptContract: (token: string, codigo: CodigoContrato, version: string, hash: string) =>
    request<AceptacionContrato>(`/api/v1/legal/contratos/${encodeURIComponent(codigo)}/aceptar`, {
      method: "POST",
      token,
      body: { version, hash_contenido: hash },
    }),

  /** What the client has still to accept, and whether operating depends on it (migration 0039). */
  pendingAgreements: (token: string, signal?: AbortSignal) =>
    request<PendingAgreements>("/api/v1/legal/contratos/pendientes", { token, signal }),

  // A company's documents and legal representative (migration 0039).

  /** The company's registered documents: their metadata, never the files. */
  companyDocuments: (token: string, signal?: AbortSignal) =>
    request<CompanyDocument[]>("/api/v1/kyc/empresa/documentos", { token, signal }),

  /** Registers a file's name, format, size and SHA-256. Needs a fresh check. */
  registerCompanyDocument: (token: string, body: CompanyDocumentInput) =>
    request<CompanyDocument>("/api/v1/kyc/empresa/documentos", { method: "POST", token, body }),

  representativeChanges: (token: string, signal?: AbortSignal) =>
    request<RepresentativeChange[]>("/api/v1/kyc/empresa/representante", { token, signal }),

  /** Needs a fresh check. */
  requestRepresentative: (token: string, body: RepresentativeChangeInput) =>
    request<RepresentativeChange>("/api/v1/kyc/empresa/representante", { method: "POST", token, body }),

  /** Needs a fresh check. */
  cancelRepresentative: (token: string, id: Uuid) =>
    request<RepresentativeChange>(`/api/v1/kyc/empresa/representante/${encodeURIComponent(id)}/cancelar`, { method: "POST", token }),

  /** The changes that name the signed-in person as a company's representative. */
  representations: (token: string, signal?: AbortSignal) =>
    request<RepresentativeChange[]>("/api/v1/empresa/representaciones", { token, signal }),

  /** Accepting needs a verified identity and a fresh check. */
  answerRepresentation: (token: string, id: Uuid, accept: boolean) =>
    request<RepresentativeChange>(
      `/api/v1/empresa/representaciones/${encodeURIComponent(id)}/${accept ? "aceptar" : "declinar"}`,
      { method: "POST", token },
    ),

  /** The agreements the client accepted, newest first. */
  signedAgreements: (token: string, signal?: AbortSignal) =>
    request<SignedAgreement[]>("/api/v1/wealth/contratos", { token, signal }),

  /** A signed agreement as a PDF, sealed with the SHA-256 of its JSON (X-Document-Digest). */
  signedAgreementPdf: (token: string, id: Uuid, signal?: AbortSignal) =>
    requestFile(`/api/v1/wealth/contratos/${encodeURIComponent(id)}/pdf`, {
      token,
      signal,
      accept: "application/pdf",
    }),

  /** Legal beneficiaries: the current designation and its history. Validate with `parseBeneficiaries`. */
  beneficiaries: (token: string, signal?: AbortSignal) =>
    request<unknown>("/api/v1/kyc/beneficiarios", { token, signal }),

  /**
   * Saves the whole designation as a new version on top of `version_base`
   * (201); an empty list withdraws it. 409 DESIGNACION_DESACTUALIZADA when
   * another session saved first. Validate the answer with `parseBeneficiaries`.
   */
  saveBeneficiaries: (token: string, body: DesignationRequest) =>
    request<unknown>("/api/v1/kyc/beneficiarios", { method: "POST", token, body }),

  // ---------------------------------------------------------------------------
  // Compliance console (/admin/aml): CUMPLIMIENTO and AUDITOR only; every POST
  // is CUMPLIMIENTO only. The API enforces the role on every route.
  // ---------------------------------------------------------------------------

  /** Counters for the summary bar. */
  amlSummary: (token: string, signal?: AbortSignal) => request<ResumenAml>(`${AML}/resumen`, { token, signal }),

  /** Alert feed: page mode (folio cursor) or, with `actualizadas_desde`, poll mode. */
  amlAlerts: (token: string, q: AmlAlertsQuery, signal?: AbortSignal) =>
    request<ListaAlertasAml>(`${AML}/alertas`, {
      token,
      signal,
      query: {
        estado: q.estado,
        nivel: q.nivel,
        regla: q.regla,
        cliente_id: q.cliente_id,
        asignada: q.asignada,
        antes_de_folio: q.antes_de_folio,
        actualizadas_desde: q.actualizadas_desde,
        limite: q.limite,
      },
    }),

  /** Case file of an alert. Each read is logged in the audit trail (CONSULTA_EXPEDIENTE). */
  amlAlert: (token: string, id: Uuid, signal?: AbortSignal) =>
    request<DetalleAlertaAml>(`${AML}/alertas/${encodeURIComponent(id)}`, { token, signal }),

  /** TOMAR, LIBERAR, ESCALAR, CONFIRMAR (suspicious-activity report) or FALSO_POSITIVO. */
  amlResolve: (token: string, id: Uuid, body: ResolverAlertaInput) =>
    request<ResolucionAlertaAml>(`${AML}/alertas/${encodeURIComponent(id)}/resolver`, { method: "POST", token, body }),

  /** Records the UIF (SITI) folio of a CONFIRMADO alert, once. */
  amlRecordUifReport: (token: string, id: Uuid, body: ReporteUifInput) =>
    request<ReporteUifAml>(`${AML}/alertas/${encodeURIComponent(id)}/reporte-uif`, { method: "POST", token, body }),

  /** Client review (KYC, accounts, aggregates, orders, alerts, freezes). Logged like the case file. */
  amlClient: (token: string, id: Uuid, signal?: AbortSignal) =>
    request<RevisionClienteAml>(`${AML}/clientes/${encodeURIComponent(id)}`, { token, signal }),

  /** Manual freeze: one officer may tighten. An existing ACTIVO freeze comes back with `ya_congelado`. */
  amlFreezeClient: (token: string, clientId: Uuid, body: CongelarClienteInput) =>
    request<CongelamientoManualAml>(`${AML}/clientes/${encodeURIComponent(clientId)}/congelar`, {
      method: "POST",
      token,
      body,
    }),

  /** Freezes, ACTIVO by default (`estado` = ACTIVO | LEVANTADO | TODOS). */
  amlFreezes: (
    token: string,
    q: { estado?: string; cliente_id?: Uuid; antes_de_folio?: number; limite?: number },
    signal?: AbortSignal,
  ) =>
    request<ListaCongelamientosAml>(`${AML}/congelamientos`, {
      token,
      signal,
      query: { estado: q.estado, cliente_id: q.cliente_id, antes_de_folio: q.antes_de_folio, limite: q.limite },
    }),

  /** Four-eyes request: lift the freeze (releasing or keeping the holds) or release kept holds. */
  amlRequestUnfreeze: (token: string, freezeId: Uuid, body: SolicitudLevantamientoInput) =>
    request<SolicitudCreadaAml>(`${AML}/congelamientos/${encodeURIComponent(freezeId)}/solicitudes`, {
      method: "POST",
      token,
      body,
    }),

  /** Four-eyes queue, PENDIENTE by default. */
  amlRequests: (token: string, q: { estado?: string; limite?: number }, signal?: AbortSignal) =>
    request<ListaSolicitudesAml>(`${AML}/solicitudes`, {
      token,
      signal,
      query: { estado: q.estado, limite: q.limite },
    }),

  /** Second officer's decision on an unfreeze or release request. */
  amlDecideRequest: (token: string, requestId: Uuid, body: DecisionInput) =>
    request<DecisionLevantamientoAml>(`${AML}/solicitudes/${encodeURIComponent(requestId)}/decision`, {
      method: "POST",
      token,
      body,
    }),

  /** Outbox feed after an id (exclusive). */
  amlNotifications: (token: string, q: { despues_de?: number; limite?: number }, signal?: AbortSignal) =>
    request<ListaNotificacionesAml>(`${AML}/notificaciones`, {
      token,
      signal,
      query: { despues_de: q.despues_de, limite: q.limite },
    }),

  /** Current parameters (thresholds, observation mode), rules and pending proposals. */
  amlRules: (token: string, q: { incluir_inactivas?: boolean }, signal?: AbortSignal) =>
    request<ReglasAml>(`${AML}/reglas`, {
      token,
      signal,
      query: { incluir_inactivas: q.incluir_inactivas === undefined ? undefined : String(q.incluir_inactivas) },
    }),

  /** Rule and parameter change proposals, PENDIENTE by default. */
  amlProposals: (token: string, q: { estado?: string; limite?: number }, signal?: AbortSignal) =>
    request<ListaPropuestasAml>(`${AML}/propuestas`, { token, signal, query: { estado: q.estado, limite: q.limite } }),

  amlPropose: (token: string, body: PropuestaInput) =>
    request<PropuestaCreadaAml>(`${AML}/propuestas`, { method: "POST", token, body }),

  amlDecideProposal: (token: string, id: Uuid, body: DecisionInput) =>
    request<DecisionPropuestaAml>(`${AML}/propuestas/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      token,
      body,
    }),

  /** Quarterly register of relevant operations. */
  amlRelevant: (
    token: string,
    q: { trimestre?: string; antes_de?: IsoDateTime; limite?: number },
    signal?: AbortSignal,
  ) =>
    request<ListaRelevantesAml>(`${AML}/relevantes`, {
      token,
      signal,
      query: { trimestre: q.trimestre, antes_de: q.antes_de, limite: q.limite },
    }),

  /** Recomputes the audit-log hashes and seals. */
  amlVerifyAuditLog: (token: string, signal?: AbortSignal) =>
    request<VerificacionBitacoraAml>(`${AML}/bitacora/verificacion`, { token, signal }),

  // ---------------------------------------------------------------------------
  // Operations console (/admin/operaciones): OPERADOR only, with two-step
  // verification. The API enforces the role on every route; none of them
  // carries the compliance determination (types/operations.ts).
  // ---------------------------------------------------------------------------

  /** KYC files in review, oldest submission first. */
  opsKycQueue: (token: string, signal?: AbortSignal) =>
    request<ExpedienteEnRevision[]>(`${OPS}/kyc/pendientes`, { token, signal, query: { limite: OPS_KYC_QUEUE_LIMIT } }),

  /** One file for the decision: identity, declarations, provider results and history. */
  opsKycCase: (token: string, clienteId: Uuid, signal?: AbortSignal) =>
    request<CasoKyc>(`${OPS}/kyc/${encodeURIComponent(clienteId)}`, { token, signal }),

  /** Approves (with the onboarding risk tier) or rejects (with a reason the client reads) a file. */
  opsKycDecide: (token: string, clienteId: Uuid, body: DictamenKycInput) =>
    request<unknown>(`${OPS}/kyc/${encodeURIComponent(clienteId)}`, { method: "POST", token, body }),

  /** Company records in review (personas morales, migration 0036), oldest submission first. */
  opsCompanyQueue: (token: string, signal?: AbortSignal) =>
    request<EmpresaEnRevision[]>(`${OPS}/kyc/empresas/pendientes`, { token, signal }),

  /** One company record: deed, representative, roles and beneficial owners. */
  opsCompanyCase: (token: string, clienteId: Uuid, signal?: AbortSignal) =>
    request<CasoEmpresa>(`${OPS}/kyc/empresas/${encodeURIComponent(clienteId)}`, { token, signal }),

  /** Verifies or rejects (with a reason the company reads) the submission the operator reviewed. */
  opsCompanyDecide: (token: string, clienteId: Uuid, body: DictamenEmpresaInput) =>
    request<CasoEmpresa>(`${OPS}/kyc/empresas/${encodeURIComponent(clienteId)}`, { method: "POST", token, body }),

  /** Active SPEI clarifications, oldest first. */
  opsClarifications: (token: string, signal?: AbortSignal) =>
    request<AclaracionEnCola[]>(`${OPS}/spei/aclaraciones`, { token, signal }),

  /** One clarification, open or closed, with its transfer and the staff trail. */
  opsClarification: (token: string, id: Uuid, signal?: AbortSignal) =>
    request<CasoAclaracion>(`${OPS}/spei/aclaraciones/${encodeURIComponent(id)}`, { token, signal }),

  /**
   * Moves a clarification to EN_REVISION, RESUELTA or RECHAZADA (closing takes a
   * note for the client). With free text nothing moves yet: 202 and the note
   * another operator has to approve.
   */
  opsChangeClarification: (token: string, id: Uuid, body: CambioAclaracionInput) =>
    request<unknown | CambioPorAprobar>(`${OPS}/spei/aclaraciones/${encodeURIComponent(id)}`, { method: "POST", token, body }),

  /** The claims for deposits that never arrived (migration 0040), oldest first. */
  opsDepositClaims: (token: string, signal?: AbortSignal) =>
    request<ReclamoDeposito[]>(`${OPS}/spei/reclamos-deposito`, { token, signal }),

  opsDepositClaim: (token: string, id: Uuid, signal?: AbortSignal) =>
    request<CasoReclamo>(`${OPS}/spei/reclamos-deposito/${encodeURIComponent(id)}`, { token, signal }),

  /** Like `opsChangeClarification`: 202 when the note waits for another operator. */
  opsChangeDepositClaim: (token: string, id: Uuid, body: CambioReclamoInput) =>
    request<unknown>(`${OPS}/spei/reclamos-deposito/${encodeURIComponent(id)}`, { method: "POST", token, body }),

  /** Free-text notes waiting for a second operator, oldest first. */
  opsPendingNotes: (token: string, signal?: AbortSignal) => request<NotaPorAprobar[]>(`${OPS}/notas`, { token, signal }),

  /** The texts compliance approved for clients. */
  opsNoteTemplates: (token: string, signal?: AbortSignal) =>
    request<PlantillaNota[]>(`${OPS}/notas/plantillas`, { token, signal }),

  /** Approves another operator's note as it is on screen: the case moves and the client reads it. */
  opsApproveNote: (token: string, id: Uuid, huella: string) =>
    request<null>(`${OPS}/notas/${encodeURIComponent(id)}/aprobar`, { method: "POST", token, body: { huella } }),

  /** Rejects another operator's note, or withdraws one's own. */
  opsRejectNote: (token: string, id: Uuid) =>
    request<null>(`${OPS}/notas/${encodeURIComponent(id)}/rechazar`, { method: "POST", token }),

  /** Removals of lost sign-in factors (migration 0040), the open ones first. */
  opsFactorRemovals: (token: string, signal?: AbortSignal) => request<RetiroFactor[]>(`${OPS}/factores`, { token, signal }),

  /** Asks for one; needs a fresh check. Another operator decides. */
  opsRequestFactorRemoval: (token: string, body: RetiroFactorInput) =>
    request<RetiroFactor>(`${OPS}/factores`, { method: "POST", token, body }),

  opsDecideFactorRemoval: (token: string, id: Uuid, aprobar: boolean, huella: string) =>
    request<RetiroFactor>(`${OPS}/factores/${encodeURIComponent(id)}/decidir`, { method: "POST", token, body: { aprobar, huella } }),

  opsCancelFactorRemoval: (token: string, id: Uuid) =>
    request<RetiroFactor>(`${OPS}/factores/${encodeURIComponent(id)}/cancelar`, { method: "POST", token }),

  /** The texts for clients, on the compliance side: an officer approves and withdraws them. */
  amlNoteTemplates: (token: string, signal?: AbortSignal) =>
    request<PlantillaNota[]>("/api/v1/aml/notas/plantillas", { token, signal }),

  amlApproveNoteTemplate: (token: string, body: { codigo: string; texto: string }) =>
    request<PlantillaNota[]>("/api/v1/aml/notas/plantillas", { method: "POST", token, body }),

  amlWithdrawNoteTemplate: (token: string, codigo: string) =>
    request<PlantillaNota[]>(`/api/v1/aml/notas/plantillas/${encodeURIComponent(codigo)}/retirar`, { method: "POST", token }),

  /** The gold trusts, the live bar inventory and the custody fee (read-only). */
  opsGoldCustody: (token: string, signal?: AbortSignal) =>
    request<CustodyConsole>(`${OPS}/oro/fideicomisos`, { token, signal }),

  /** One trust with every bar (its vault location too) and attestation. */
  opsGoldTrust: (token: string, id: Uuid, signal?: AbortSignal) =>
    request<CustodyTrustDetail>(`${OPS}/oro/fideicomisos/${encodeURIComponent(id)}`, { token, signal }),

  /** Checks a batch of bars against the inventory. Registers nothing. */
  opsGoldCheckBars: (token: string, id: Uuid, body: BarBatchInput) =>
    request<CustodyReview>(`${OPS}/oro/fideicomisos/${encodeURIComponent(id)}/lingotes/revision`, { method: "POST", token, body }),

  /** Checks taking bars out: the rest must back all the clients' gold. Registers nothing. */
  opsGoldCheckWithdrawal: (token: string, id: Uuid, body: WithdrawalInput) =>
    request<CustodyReview>(`${OPS}/oro/fideicomisos/${encodeURIComponent(id)}/retiros/revision`, { method: "POST", token, body }),

  /** Checks an attestation against the bars in custody. Registers nothing. */
  opsGoldCheckAttestation: (token: string, id: Uuid, body: AttestationInput) =>
    request<CustodyReview>(`${OPS}/oro/fideicomisos/${encodeURIComponent(id)}/constancias/revision`, { method: "POST", token, body }),

  /** The changes requested (migration 0039), newest first. */
  opsGoldRequests: (token: string, signal?: AbortSignal) => request<CustodyRequest[]>(`${OPS}/oro/solicitudes`, { token, signal }),

  /** Requests a checked change: another operator approves it. */
  opsGoldRequest: (token: string, trustId: Uuid, body: CustodyRequestInput) =>
    request<CustodyRequest>(`${OPS}/oro/fideicomisos/${encodeURIComponent(trustId)}/solicitudes`, { method: "POST", token, body }),

  /** Approves and registers what is on screen (its digest). Not by whoever requested it; needs a fresh check. */
  opsGoldApprove: (token: string, id: Uuid, huella: string) =>
    request<CustodyRequest>(`${OPS}/oro/solicitudes/${encodeURIComponent(id)}/aprobar`, { method: "POST", token, body: { huella } }),

  opsGoldReject: (token: string, id: Uuid, motivo: string) =>
    request<CustodyRequest>(`${OPS}/oro/solicitudes/${encodeURIComponent(id)}/rechazar`, { method: "POST", token, body: { motivo } }),

  opsGoldCancel: (token: string, id: Uuid) =>
    request<CustodyRequest>(`${OPS}/oro/solicitudes/${encodeURIComponent(id)}/cancelar`, { method: "POST", token }),

  /** The changes of legal representative their person accepted, oldest first (0039). */
  opsRepresentatives: (token: string, signal?: AbortSignal) =>
    request<RepresentativeChange[]>(`${OPS}/kyc/representantes`, { token, signal }),

  /** First pair of eyes, then a different operator's. Both need a fresh check. */
  opsRepresentativeDecide: (token: string, id: Uuid, step: "revisar" | "aprobar", huella: string) =>
    request<RepresentativeChange>(`${OPS}/kyc/representantes/${encodeURIComponent(id)}/${step}`, { method: "POST", token, body: { huella } }),

  opsRepresentativeReject: (token: string, id: Uuid, motivo: string) =>
    request<RepresentativeChange>(`${OPS}/kyc/representantes/${encodeURIComponent(id)}/rechazar`, { method: "POST", token, body: { motivo } }),
};

/** KYC files the review queue loads (the API allows up to 500). */
export const OPS_KYC_QUEUE_LIMIT = 200;

/** SPEI transfers per page on the Transfers page (the backend allows up to 100). */
export const SPEI_TRANSFERS_PAGE = 25;

/** A fresh idempotency key: one per logical operation, reused on retries. */
export function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // randomUUID only exists in secure contexts; getRandomValues works everywhere.
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** The body of `POST /api/v1/market/order`: exactly the fields the backend reads for each type. */
export function orderBody(order: OrderRequest): Record<string, string> {
  const base = { ticker: order.ticker, side: order.side, amount: order.amount, idempotency_key: order.idempotency_key };
  switch (order.order_type) {
    case "market":
      return base;
    case "limit":
      return { ...base, order_type: "limit", limit_price: order.limit_price };
    case "stop":
      return { ...base, order_type: "stop", stop_price: order.stop_price };
    case "savings_plan":
      return { ...base, order_type: "savings_plan", frequency: order.frequency };
  }
}
